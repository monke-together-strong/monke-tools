import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { env } from "node:process";

import type { plan } from "./collections.ts";
import { runSuite } from "./responses.ts";
import { EvalError, git, secureDir } from "./sources.ts";

type Plan = ReturnType<typeof plan>;

function prepare(root: string, available: Set<string>, suite: Plan["suites"][number]) {
  const files = new Map<string, string>();

  const selected = [...available].filter((file) =>
    suite.watch.some((pattern) => path.matchesGlob(file, pattern))
  );

  const required = new Set(suite.inputs);

  if (suite.read) {
    required.add(suite.read);
  }

  for (const name of new Set([...required, ...selected])) {
    const file = path.join(root, name);
    const stat = lstatSync(file, { throwIfNoEntry: false });

    if (!stat && !required.has(name)) {
      continue;
    }

    // Restored guidance is deliberately Git-ignored and must be explicitly named.
    const guide = /^skills\/(?:references\/)?imported\/.+\.md$/u.test(name);

    if (
      !stat?.isFile() ||
      realpathSync(file) !== file ||
      (!available.has(name) && !guide) ||
      /(?:^|\/)(?:\.git(?:\/|$)|\.env(?:\.|$))|\.(?:key|pem)$/iu.test(name)
    ) {
      throw new EvalError("An eval input is missing or unsafe.");
    }

    files.set(name, readFileSync(file, "utf-8"));
  }

  if (suite.read && !files.get(suite.read)?.trim()) {
    throw new EvalError("Missing required skill input.");
  }

  return { ...suite, files };
}

export async function execute(root: string, selection: Plan) {
  const { provider, suites, summary } = selection;

  if (!suites.length) {
    return { passed: 0, status: 0 };
  }

  const apiKey = env.MONKE_EVALS_API_KEY;

  if (!provider || !apiKey) {
    throw new EvalError("Approve a provider with mts-evals provider and set MONKE_EVALS_API_KEY.");
  }

  const available = new Set(
    git(root, "ls-files", "-co", "--exclude-standard", "-z").split("\0").filter(Boolean)
  );

  const ready = suites.map((suite) => prepare(root, available, suite));

  const state = secureDir(
    path.join(env.XDG_STATE_HOME || path.join(homedir(), ".local/state"), "monke-evals")
  );

  const file = path.join(state, `${randomUUID()}.json`);
  const results = [];
  let passed = 0;

  for (const suite of ready) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- limit model calls to one suite at a time
      const count = await runSuite(suite, { ...provider, apiKey });
      passed += count;
      results.push({ cases: suite.cases.length, passed: count, suite: suite.name });
    } catch (cause) {
      results.push({
        error: cause instanceof Error ? cause.message : "Runner unavailable",
        suite: suite.name
      });
      writeFileSync(file, JSON.stringify({ results, runner: "responses" }), {
        flag: "wx",
        mode: 0o600
      });
      throw new EvalError(
        "Evaluation unavailable. Check the private results under the monke-evals state directory.",
        { cause }
      );
    }
  }

  writeFileSync(file, JSON.stringify({ results, runner: "responses" }), {
    flag: "wx",
    mode: 0o600
  });

  return { passed, status: Number(passed !== summary.cases) };
}
