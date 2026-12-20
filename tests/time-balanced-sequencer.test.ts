import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import type { TestSpecification } from "vite-plus/test/node";

import { createTempDirSync } from "../packages/kit/src/temp.ts";
import { TEST_TIMINGS_FILE } from "../scripts/test-timings.ts";
import {
  estimateDurations,
  planShards,
  TimeBalancedSequencer
} from "../scripts/time-balanced-sequencer.ts";

function createSpecs(root: string, sizes: Record<string, number>): TestSpecification[] {
  mkdirSync(path.join(root, "tests"), { recursive: true });

  return Object.entries(sizes).map(([name, size]) => {
    const filePath = path.join(root, "tests", name);
    writeFileSync(filePath, "x".repeat(size));

    // SAFETY: the sequencer reads only `moduleId` and the project fields BaseSequencer sorts by.
    return {
      moduleId: filePath,
      project: { config: { isolate: true, sequence: { groupOrder: 0 } }, name: "main" }
    } as TestSpecification;
  });
}

function createSequencer(root: string, shard: { count: number; index: number } | undefined) {
  // SAFETY: the sequencer only accesses `this.ctx.config.root` and `this.ctx.config.shard`.
  return new TimeBalancedSequencer({
    config: { root, shard }
  } as ConstructorParameters<typeof TimeBalancedSequencer>[0]);
}

function writeRecord(root: string, record: Record<string, number>) {
  mkdirSync(path.join(root, path.dirname(TEST_TIMINGS_FILE)), { recursive: true });
  writeFileSync(path.join(root, TEST_TIMINGS_FILE), JSON.stringify(record));
}

function names(specs: readonly TestSpecification[]) {
  return specs.map((spec) => path.basename(spec.moduleId));
}

describe(planShards, () => {
  it("assigns the longest files first to the least loaded shard", () => {
    const plan = planShards(
      new Map([
        ["a", 50],
        ["b", 30],
        ["c", 30],
        ["d", 20],
        ["e", 10],
        ["f", 10]
      ]),
      2
    );

    // a → 0 (50), b → 1 (30), c → 1 (60), d → 0 (70), e → 1 (70), f → 0 (80).
    expect(Object.fromEntries(plan)).toStrictEqual({ a: 0, b: 1, c: 1, d: 0, e: 1, f: 0 });
  });

  it.each([1, 2, 3, 4, 7])("gives every file exactly one of %i shards", (count) => {
    const durations = new Map(
      Array.from(
        { length: 23 },
        (_, index) => [`file-${String(index)}`, (index * 37) % 11] as const
      )
    );

    const plan = planShards(durations, count);

    expect([...plan.keys()].toSorted()).toStrictEqual([...durations.keys()].toSorted());
    expect([...plan.values()].every((shard) => shard >= 0 && shard < count)).toBe(true);
  });
});

describe(estimateDurations, () => {
  it("scales unrecorded files by the recorded milliseconds per byte", () => {
    const durations = estimateDurations(
      [
        { path: "tests/known.test.ts", size: 100 },
        { path: "tests/new.test.ts", size: 300 }
      ],
      { "tests/known.test.ts": 2000, "tests/removed.test.ts": 9000 }
    );

    expect(Object.fromEntries(durations)).toStrictEqual({
      "tests/known.test.ts": 2000,
      "tests/new.test.ts": 6000
    });
  });
});

describe(TimeBalancedSequencer, () => {
  it("balances real test files by recorded time so each file runs once", async () => {
    using dir = createTempDirSync("sequencer-");

    const specs = createSpecs(dir.path, {
      "big-fast.test.ts": 1000,
      "mid.test.ts": 600,
      "small-slow.test.ts": 10,
      "unrecorded.test.ts": 50
    });

    writeRecord(dir.path, {
      "tests/big-fast.test.ts": 1000,
      "tests/mid.test.ts": 2000,
      "tests/small-slow.test.ts": 6000
    });

    const shards = await Promise.all(
      [1, 2].map((index) => createSequencer(dir.path, { count: 2, index }).shard(specs))
    );

    // The recorded files average 9 000 ms over 1 610 bytes, so the 50-byte unrecorded file weighs
    // about 280 ms. Longest first leaves the 6 000 ms file alone on one shard. Snake order by size
    // would pair it with the largest file instead.
    expect(shards.map((shard) => names(shard))).toStrictEqual([
      ["small-slow.test.ts"],
      ["big-fast.test.ts", "mid.test.ts", "unrecorded.test.ts"]
    ]);
  });

  it("starts the longest recorded files first", async () => {
    using dir = createTempDirSync("sequencer-sort-");

    const specs = createSpecs(dir.path, {
      "fast-large.test.ts": 900,
      "medium.test.ts": 500,
      "slow-small.test.ts": 10
    });

    writeRecord(dir.path, {
      "tests/fast-large.test.ts": 1000,
      "tests/medium.test.ts": 5000,
      "tests/slow-small.test.ts": 9000
    });

    await expect(
      // oxlint-disable-next-line unicorn/no-array-sort -- TestSequencer#sort orders specifications; it is not Array#sort.
      createSequencer(dir.path, undefined).sort(specs).then(names)
    ).resolves.toStrictEqual(["slow-small.test.ts", "medium.test.ts", "fast-large.test.ts"]);
  });

  it("returns files unchanged when sharding is not configured", async () => {
    using dir = createTempDirSync("sequencer-unsharded-");
    const specs = createSpecs(dir.path, { "alpha.test.ts": 10, "beta.test.ts": 200 });

    await expect(createSequencer(dir.path, undefined).shard(specs)).resolves.toStrictEqual(specs);
  });
});
