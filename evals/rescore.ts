// Apply the cases' current checks to recorded runs. Wording checks ask the judge again:
// node rescore.ts <results folder> [case ...]
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import type { EvalCase, Json } from "./lib/case.ts";
import { Trace } from "./lib/trace.ts";

const [folder = ".", ...wanted] = process.argv.slice(2);
const read = async (file: string) => await readFile(file, "utf-8").catch(() => "");
const totals = new Map<string, { passed: number; runs: number }>();

const scoreRun = async (stack: string, name: string, run: string) => {
  const at = path.join(folder, stack, name, run);
  const score = JSON.parse((await read(path.join(at, "score.json"))) || "{}") as { error?: string };

  // An interrupted run has no score.
  if (score.error || !("passed" in score)) {
    return;
  }

  const trace = new Trace();

  for (const line of (await read(path.join(at, "stream.jsonl"))).split("\n")) {
    if (line) {
      trace.add(JSON.parse(line) as Json);
    }
  }

  trace.cli = JSON.parse((await read(path.join(at, "cli.json"))) || "[]") as Trace["cli"];
  trace.after = await read(path.join(at, "after.txt"));
  const file = path.join(import.meta.dirname, "cases", `${name}.ts`);
  const module = (await import(file)) as { default: EvalCase };

  const verdicts = await Promise.all(
    module.default.checks.map(async (check) => await check.run(trace))
  );

  const failed = verdicts.filter((verdict) => verdict !== true);
  const key = `${name.padEnd(42)} ${stack}`;
  const total = totals.get(key) ?? { passed: 0, runs: 0 };
  totals.set(key, { passed: total.passed + (failed.length === 0 ? 1 : 0), runs: total.runs + 1 });

  if (failed.length > 0) {
    console.log(`FAIL ${stack} ${name} #${run}: ${failed.join(" | ").slice(0, 300)}`);
  }
};

for (const stack of (await readdir(folder)).filter(
  (name) => !name.endsWith(".json") && name !== "stacks"
)) {
  const names = (await readdir(path.join(folder, stack))).filter(
    (name) => wanted.length === 0 || wanted.some((part) => name.startsWith(part))
  );

  for (const name of names) {
    const runs = await readdir(path.join(folder, stack, name));

    await Promise.all(
      runs.map(async (run) => {
        await scoreRun(stack, name, run);
      })
    );
  }
}

for (const [key, { passed, runs }] of [...totals].toSorted(([a], [b]) => a.localeCompare(b))) {
  console.log(`${key.padEnd(56)} ${passed}/${runs}`);
}
