// Run agent eval cases through Claude Code and score them. See README.md.
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import type { EvalCase } from "./lib/case.ts";
import { CACHE, layStack, runOnce } from "./lib/run.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    effort: { default: "high", type: "string" },
    jobs: { default: "8", short: "j", type: "string" },
    label: { type: "string" },
    model: { default: "claude-opus-5-6", type: "string" },
    repeat: { default: "3", short: "n", type: "string" },
    stack: { default: "worktree", type: "string" }
  }
});

interface Row {
  case: string;
  cost: number;
  error?: string;
  failed: string[];
  passed: string[];
  seconds: number;
  stack: string;
}

const HERE = import.meta.dirname;

const names = (await readdir(path.join(HERE, "cases")))
  .filter((name) => name.endsWith(".ts"))
  .map((name) => name.slice(0, -3))
  .filter((name) => positionals.length === 0 || positionals.some((part) => name.startsWith(part)));

const tests = await Promise.all(
  names.map(async (name) => {
    const module = (await import(path.join(HERE, "cases", `${name}.ts`))) as { default: EvalCase };

    return { name, test: module.default };
  })
);

const stacks = values.stack.split(",");
const runId = `${new Date().toISOString().slice(5, 19).replaceAll(/[:T]/g, "-")}${values.label ? `-${values.label}` : ""}`;
const out = path.join(CACHE, "results", runId);

await mkdir(out, { recursive: true });

const laid = new Map(
  await Promise.all(
    stacks.map(async (stack) => {
      const folder = path.join(out, "stacks", stack.replaceAll("/", "-"));
      await layStack(stack, folder);

      return [stack, folder] as const;
    })
  )
);

/** Each run holds about 400 MB, so leave the machine room for the user's own work. */
const roomy = async () => {
  const free = /MemAvailable:\s+(\d+)/.exec(await readFile("/proc/meminfo", "utf-8"));

  return Number(free?.[1]) > 7_000_000;
};

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

const jobs = Array.from({ length: Number(values.repeat) }, (_, index) => index + 1).flatMap((n) =>
  tests.flatMap((one) => stacks.map((stack) => ({ ...one, n, stack })))
);

const rows: Row[] = [];

const work = async () => {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    while (!(await roomy())) {
      await wait(2000);
    }

    const { n, name, stack, test } = job;
    const folder = path.join(out, stack.replaceAll("/", "-"), name, String(n));
    const start = Date.now();
    const row: Row = { case: name, cost: 0, failed: [], passed: [], seconds: 0, stack };

    try {
      let trace = await runOnce({
        effort: values.effort,
        model: values.model,
        out: folder,
        stack: laid.get(stack) ?? "",
        test
      });

      // A gateway error says nothing about the stack, so try once more before counting it.
      if (trace.apiError && !/^(?:timed out|ran out of turns)$/.test(trace.apiError)) {
        trace = await runOnce({
          effort: values.effort,
          model: values.model,
          out: folder,
          stack: laid.get(stack) ?? "",
          test
        });
      }

      row.cost = trace.cost;

      if (trace.apiError) {
        row.error = trace.apiError;
      } else {
        for (const check of test.checks) {
          const verdict = await check.run(trace);

          if (verdict === true) {
            row.passed.push(check.name);
          } else {
            row.failed.push(verdict === false ? check.name : `${check.name}: ${verdict}`);
          }
        }
      }
    } catch (cause) {
      row.error = (cause as Error).message;
    }

    row.seconds = Math.round((Date.now() - start) / 1000);
    rows.push(row);
    await writeFile(path.join(folder, "score.json"), JSON.stringify(row, null, 1));
    const mark = row.error ? "ERROR" : row.failed.length === 0 ? "pass" : "FAIL";
    console.log(
      `${mark.padEnd(5)} ${stack.padEnd(9)} ${name} #${n} ${row.seconds}s ${row.error ?? row.failed.join(" | ").slice(0, 260)}`
    );
  }
};

await Promise.all(Array.from({ length: Number(values.jobs) }, work));

await writeFile(path.join(out, "rows.json"), JSON.stringify(rows, null, 1));

const rate = (list: Row[]) => {
  const valid = list.filter((row) => !row.error);

  return `${valid.filter((row) => row.failed.length === 0).length}/${valid.length}`;
};

const groups = [
  [
    "Failures from real work",
    tests.filter(({ name, test }) => !test.guard && !name.startsWith("held-out-"))
  ],
  [
    "Held out (never used to write guidance)",
    tests.filter(({ name }) => name.startsWith("held-out-"))
  ],
  ["Guards (already right, must stay right)", tests.filter(({ test }) => test.guard)]
] as const;

const line = (label: string, pick: (row: Row) => boolean) => {
  console.log(
    label.padEnd(44) +
      stacks
        .map((stack) => rate(rows.filter((row) => row.stack === stack && pick(row))).padStart(13))
        .join("")
  );
};

for (const [title, group] of groups) {
  if (group.length === 0) {
    continue;
  }

  console.log(`\n${title.padEnd(44)}${stacks.map((stack) => stack.padStart(13)).join("")}`);

  for (const { name } of group) {
    line(`  ${name}`, (row) => row.case === name);
  }

  line("  TOTAL", (row) => group.some(({ name }) => name === row.case));
}

console.log(
  `\nerrors: ${rows.filter((row) => row.error).length} of ${rows.length} runs; output: ${out}`
);
