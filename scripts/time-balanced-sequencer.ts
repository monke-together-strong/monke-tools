import { statSync } from "node:fs";

import { BaseSequencer } from "vite-plus/test/node";
import type { TestSpecification } from "vite-plus/test/node";

import { readTestTimings, toRecordPath } from "./test-timings.ts";
import type { TestTimings } from "./test-timings.ts";

interface WeighedFile {
  readonly path: string;
  readonly size: number;
}

function compareCodePoint(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Estimates each file's duration in milliseconds. Recorded files use their recorded time. Files
 * without a record scale their byte size by the recorded files' milliseconds per byte.
 */
export function estimateDurations(
  files: readonly WeighedFile[],
  record: TestTimings
): Map<string, number> {
  const recorded = new Map(Object.entries(record));
  let recordedMs = 0;
  let recordedBytes = 0;

  for (const file of files) {
    const duration = recorded.get(file.path);

    if (duration !== undefined) {
      recordedMs += duration;
      recordedBytes += file.size;
    }
  }

  const msPerByte = recordedBytes > 0 ? recordedMs / recordedBytes : 1;

  return new Map(
    files.map((file) => [file.path, recorded.get(file.path) ?? file.size * msPerByte])
  );
}

/**
 * Assigns files longest first to the least loaded shard. Every file gets exactly one zero-based
 * shard index, and equal inputs always produce the same plan.
 */
export function planShards(durations: ReadonlyMap<string, number>, count: number) {
  const loads = Array.from({ length: count }, () => 0);
  const plan = new Map<string, number>();

  const longestFirst = [...durations].toSorted(
    ([leftPath, leftMs], [rightPath, rightMs]) =>
      rightMs - leftMs || compareCodePoint(leftPath, rightPath)
  );

  for (const [file, duration] of longestFirst) {
    let lightest = 0;

    for (const [index, load] of loads.entries()) {
      if (load < (loads[lightest] ?? 0)) {
        lightest = index;
      }
    }

    loads[lightest] = (loads[lightest] ?? 0) + duration;
    plan.set(file, lightest);
  }

  return plan;
}

/**
 * Balances Vitest shards by the per-file durations recorded in `scripts/test-timings.json`, and
 * starts each run's slowest files first. Every shard reads the same committed record, so every
 * shard computes the same plan.
 */
export class TimeBalancedSequencer extends BaseSequencer {
  #durations(files: readonly TestSpecification[]) {
    const { root } = this.ctx.config;

    const weighed = files.map((spec) => ({
      path: toRecordPath(root, spec.moduleId),
      size: statSync(spec.moduleId).size
    }));

    const durations = estimateDurations(weighed, readTestTimings(root));

    return (spec: TestSpecification) => durations.get(toRecordPath(root, spec.moduleId)) ?? 0;
  }

  override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;

    if (!shard) {
      return Promise.resolve(files);
    }

    const durationOf = this.#durations(files);

    const plan = planShards(
      new Map(files.map((spec) => [toRecordPath(root, spec.moduleId), durationOf(spec)])),
      shard.count
    );

    return Promise.resolve(
      files.filter((spec) => plan.get(toRecordPath(root, spec.moduleId)) === shard.index - 1)
    );
  }

  // Keeps BaseSequencer's project grouping, then starts the longest recorded files first.
  override sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const durationOf = this.#durations(files);

    return Promise.resolve(
      files.toSorted(
        (left, right) =>
          left.project.config.sequence.groupOrder - right.project.config.sequence.groupOrder ||
          compareCodePoint(left.project.name, right.project.name) ||
          Number(right.project.config.isolate) - Number(left.project.config.isolate) ||
          durationOf(right) - durationOf(left) ||
          compareCodePoint(left.moduleId, right.moduleId)
      )
    );
  }
}
