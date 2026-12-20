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
export class SizeBalancedSequencer extends BaseSequencer {
  override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shard } = this.ctx.config;

    if (!shard) {
      return Promise.resolve(files);
    }

    const ranked = files
      .map((spec) => ({ size: statSync(spec.moduleId).size, spec }))
      .toSorted(
        (left, right) =>
          right.size - left.size || compareCodePoint(left.spec.moduleId, right.spec.moduleId)
      );

    const targetShard = shard.index - 1;
    const selected: TestSpecification[] = [];

    for (const [position, entry] of ranked.entries()) {
      const block = Math.floor(position / shard.count);
      const offset = position % shard.count;
      const assignedShard = block % 2 === 0 ? offset : shard.count - 1 - offset;

      if (assignedShard === targetShard) {
        selected.push(entry.spec);
      }
    }

    return Promise.resolve(selected);
  }
}
