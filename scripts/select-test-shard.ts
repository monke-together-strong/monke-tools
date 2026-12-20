#!/usr/bin/env bun

import { statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const TEST_GLOB = "tests/**/*.test.ts";

function parseShardSpec(spec: string) {
  const match = /^(?<index>[1-9]\d*)\/(?<total>[1-9]\d*)$/u.exec(spec);

  if (!match?.groups) {
    throw new Error(`Invalid --shard value "${spec}". Expected <index>/<total> such as 1/4.`);
  }

  const index = Number(match.groups.index);
  const total = Number(match.groups.total);

  if (index > total) {
    throw new Error(`Shard index ${String(index)} exceeds total ${String(total)}.`);
  }

  return { index, total };
}

export function selectTestShard(options: {
  exclude?: readonly string[];
  repoRoot?: string;
  shardIndex: number;
  shardTotal: number;
}): string[] {
  const repoRoot = options.repoRoot ?? process.cwd();
  const excluded = new Set(options.exclude);

  const discovered = [...new Bun.Glob(TEST_GLOB).scanSync({ cwd: repoRoot })]
    .map((file) => file.split(path.sep).join("/"))
    .toSorted();

  const discoveredSet = new Set(discovered);

  for (const excludedFile of excluded) {
    if (!discoveredSet.has(excludedFile)) {
      throw new Error(`Excluded test file does not exist: ${excludedFile}`);
    }
  }

  const eligible = discovered
    .filter((file) => !excluded.has(file))
    .map((file) => ({ file, size: statSync(path.join(repoRoot, file)).size }))
    .toSorted((left, right) => right.size - left.size || left.file.localeCompare(right.file));

  const targetShard = options.shardIndex - 1;
  const selected: string[] = [];

  for (const [position, entry] of eligible.entries()) {
    const block = Math.floor(position / options.shardTotal);
    const offset = position % options.shardTotal;
    const assignedShard = block % 2 === 0 ? offset : options.shardTotal - 1 - offset;

    if (assignedShard === targetShard) {
      selected.push(entry.file);
    }
  }

  if (selected.length === 0) {
    throw new Error(
      `Shard ${String(options.shardIndex)}/${String(options.shardTotal)} selected no test files.`
    );
  }

  return selected.toSorted();
}

function runCli() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      exclude: { multiple: true, type: "string" },
      "repo-root": { default: process.cwd(), type: "string" },
      shard: { type: "string" }
    }
  });

  if (!values.shard) {
    throw new Error("Missing required option: --shard <index>/<total>");
  }

  const { index, total } = parseShardSpec(values.shard);

  const files = selectTestShard({
    exclude: values.exclude,
    repoRoot: values["repo-root"],
    shardIndex: index,
    shardTotal: total
  });

  process.stdout.write(`${files.join("\n")}\n`);
}

if (import.meta.main) {
  try {
    runCli();
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
