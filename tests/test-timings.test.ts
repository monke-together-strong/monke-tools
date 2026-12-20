import { describe, expect, it } from "vite-plus/test";

import { mergeTimings } from "../scripts/test-timings.ts";
import type { ShardReport } from "../scripts/test-timings.ts";

const discovered = ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts"];

function report(shard: string, durations: Record<string, number>): ShardReport {
  return { discovered, durations, shard };
}

describe(mergeTimings, () => {
  it("moves recorded files halfway, adds new files and drops files that no longer exist", () => {
    const merged = mergeTimings(
      { "tests/a.test.ts": 1000, "tests/b.test.ts": 4000, "tests/gone.test.ts": 500 },
      [report("1/2", { "tests/a.test.ts": 3000 }), report("2/2", { "tests/c.test.ts": 700 })],
      (file) => file !== "tests/gone.test.ts"
    );

    expect(merged).toStrictEqual({
      "tests/a.test.ts": 2000,
      "tests/b.test.ts": 4000,
      "tests/c.test.ts": 700
    });
  });
});
