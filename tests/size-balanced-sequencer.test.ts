import { describe, expect, it } from "vite-plus/test";

import { partitionSpecificationsBySize } from "../scripts/size-balanced-sequencer.ts";

describe("SizeBalancedSequencer partitioning", () => {
  it("partitions every specification across shards exactly once, including hidden, nested, case-variant, and overlapping names", () => {
    const specs = [
      { moduleId: "/repo/tests/foo.test.ts", size: 500 },
      { moduleId: "/repo/tests/FOO.test.ts", size: 400 },
      { moduleId: "/repo/tests/sub/tests/foo.test.ts", size: 300 },
      { moduleId: "/repo/tests/.hidden/bar.test.ts", size: 250 },
      { moduleId: "/repo/tests/foo.test.ts.test.ts", size: 200 },
      { moduleId: "/repo/tests/line\nbreak.test.ts", size: 100 }
    ];

    const sizeByPath = new Map(specs.map((entry) => [entry.moduleId, entry.size]));

    const shards = [1, 2, 3].map((index) =>
      partitionSpecificationsBySize(specs, index, 3, (moduleId) => sizeByPath.get(moduleId) ?? 0)
    );

    // Snake order across 3 shards: [500, 100], [400, 200], [300, 250].
    expect(shards.map((shard) => shard.map((spec) => spec.moduleId))).toStrictEqual([
      ["/repo/tests/foo.test.ts", "/repo/tests/line\nbreak.test.ts"],
      ["/repo/tests/FOO.test.ts", "/repo/tests/foo.test.ts.test.ts"],
      ["/repo/tests/sub/tests/foo.test.ts", "/repo/tests/.hidden/bar.test.ts"]
    ]);

    const allAssigned = shards.flatMap((shard) => shard.map((spec) => spec.moduleId));
    expect(new Set(allAssigned).size).toBe(specs.length);
  });

  it("throws when a shard receives no files or invalid shard bounds", () => {
    const specs = [{ moduleId: "/repo/tests/only.test.ts" }];

    expect(() => partitionSpecificationsBySize(specs, 2, 2, () => 10)).toThrow(
      /selected no test files/u
    );
    expect(() => partitionSpecificationsBySize(specs, 0, 2, () => 10)).toThrow(/Invalid shard/u);
    expect(() => partitionSpecificationsBySize(specs, 3, 2, () => 10)).toThrow(/Invalid shard/u);
  });
});
