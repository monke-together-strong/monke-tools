import { statSync } from "node:fs";

import { BaseSequencer } from "vite-plus/test/node";
import type { TestSpecification } from "vite-plus/test/node";

function compareCodePoint(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Distributes Vitest-discovered test specifications across shards in snake order by file size
 * descending, so the largest files spread across shards instead of clustering alphabetically.
 */
export function partitionSpecificationsBySize<T extends { readonly moduleId: string }>(
  files: readonly T[],
  shardIndex: number,
  shardCount: number,
  readSize: (moduleId: string) => number = (moduleId) => statSync(moduleId).size
): T[] {
  if (
    !Number.isInteger(shardIndex) ||
    !Number.isInteger(shardCount) ||
    shardIndex < 1 ||
    shardIndex > shardCount
  ) {
    throw new RangeError(`Invalid shard ${String(shardIndex)}/${String(shardCount)}.`);
  }

  const ranked = files
    .map((spec) => ({ size: readSize(spec.moduleId), spec }))
    .toSorted(
      (left, right) =>
        right.size - left.size || compareCodePoint(left.spec.moduleId, right.spec.moduleId)
    );

  const targetShard = shardIndex - 1;
  const selected: T[] = [];

  for (const [position, entry] of ranked.entries()) {
    const block = Math.floor(position / shardCount);
    const offset = position % shardCount;
    const assignedShard = block % 2 === 0 ? offset : shardCount - 1 - offset;

    if (assignedShard === targetShard) {
      selected.push(entry.spec);
    }
  }

  if (files.length > 0 && selected.length === 0) {
    throw new Error(`Shard ${String(shardIndex)}/${String(shardCount)} selected no test files.`);
  }

  return selected;
}

export class SizeBalancedSequencer extends BaseSequencer {
  override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shard } = this.ctx.config;

    if (!shard) {
      return Promise.resolve(files);
    }

    return Promise.resolve(partitionSpecificationsBySize(files, shard.index, shard.count));
  }
}
