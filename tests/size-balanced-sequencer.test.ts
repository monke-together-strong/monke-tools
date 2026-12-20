import { writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import type { TestSpecification } from "vite-plus/test/node";

import { createTempDirSync } from "../packages/kit/src/temp.ts";
import { SizeBalancedSequencer } from "../scripts/size-balanced-sequencer.ts";

function createSpecs(directory: string, sizes: Record<string, number>): TestSpecification[] {
  return Object.entries(sizes).map(([name, size]) => {
    const filePath = path.join(directory, name);
    writeFileSync(filePath, "x".repeat(size));

    // SAFETY: `SizeBalancedSequencer.shard()` only reads `spec.moduleId` from each TestSpecification.
    return { moduleId: filePath } as TestSpecification;
  });
}

function createSequencer(shard: { count: number; index: number } | undefined) {
  // SAFETY: `SizeBalancedSequencer.shard()` only accesses `this.ctx.config.shard`.
  return new SizeBalancedSequencer({
    config: { shard }
  } as ConstructorParameters<typeof SizeBalancedSequencer>[0]);
}

describe(SizeBalancedSequencer, () => {
  it("distributes real test files across shards in snake order by size so each file runs once", async () => {
    using dir = createTempDirSync("sequencer-");

    const specs = createSpecs(dir.path, {
      "a.test.ts": 100,
      "b.test.ts": 500,
      "c.test.ts": 300,
      "d.test.ts": 250,
      "e.test.ts": 400,
      "f.test.ts": 200
    });

    const shards = await Promise.all(
      [1, 2, 3].map((index) => createSequencer({ count: 3, index }).shard(specs))
    );

    // Snake order across 3 shards: [500, 100], [400, 200], [300, 250].
    expect(shards.map((shard) => shard.map((spec) => path.basename(spec.moduleId)))).toStrictEqual([
      ["b.test.ts", "a.test.ts"],
      ["e.test.ts", "f.test.ts"],
      ["c.test.ts", "d.test.ts"]
    ]);

    const allAssigned = shards.flatMap((shard) => shard.map((spec) => spec.moduleId));
    expect(new Set(allAssigned).size).toBe(specs.length);
  });

  it("returns files unchanged when sharding is not configured", async () => {
    using dir = createTempDirSync("sequencer-unsharded-");
    const specs = createSpecs(dir.path, { "alpha.test.ts": 10, "beta.test.ts": 200 });

    await expect(createSequencer(undefined).shard(specs)).resolves.toStrictEqual(specs);
  });
});
