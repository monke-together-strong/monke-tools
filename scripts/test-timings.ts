import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import * as z from "zod";

/** Repository-relative path of the per-file test durations that balance CI shards. */
export const TEST_TIMINGS_FILE = "scripts/test-timings.json";

/** Repository-relative directory where each test run writes its shard report. */
export const SHARD_REPORT_DIRECTORY = "tmp/test-timings";

const TestTimingsSchema = z.record(z.string(), z.number().nonnegative());

const ShardReportSchema = z.object({
  /** Every test file Vitest discovered for the selected projects, before sharding. */
  discovered: z.array(z.string()),
  /** Milliseconds each file this run executed kept a worker busy. */
  durations: TestTimingsSchema,
  /** `index/count` for a sharded run, or `null` for an unsharded run. */
  shard: z.string().nullable()
});

/** Recorded test file durations in milliseconds, keyed by repository-relative POSIX path. */
export type TestTimings = Readonly<z.infer<typeof TestTimingsSchema>>;

/** What one Vitest run discovered and how long each file it ran took. */
export type ShardReport = Readonly<z.infer<typeof ShardReportSchema>>;

function compareCodePoint(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortedRecord(entries: Iterable<readonly [string, number]>): TestTimings {
  return Object.fromEntries(
    [...entries].toSorted(([left], [right]) => compareCodePoint(left, right))
  );
}

export function toRecordPath(root: string, filePath: string) {
  return path.relative(root, filePath).split(path.sep).join("/");
}

export function readTestTimings(root: string): TestTimings {
  const filePath = path.join(root, TEST_TIMINGS_FILE);

  if (!existsSync(filePath)) {
    return {};
  }

  return TestTimingsSchema.parse(JSON.parse(readFileSync(filePath, "utf-8")));
}

/**
 * Moves each recorded duration halfway toward its new measurement, so one noisy run cannot swing
 * the shard plan. New files take their measurement. Files that no longer exist are dropped.
 */
export function mergeTimings(
  record: TestTimings,
  reports: readonly ShardReport[],
  fileExists: (recordPath: string) => boolean
): TestTimings {
  const merged = new Map(Object.entries(record));

  for (const report of reports) {
    for (const [file, measured] of Object.entries(report.durations)) {
      const previous = merged.get(file);
      merged.set(file, Math.round(previous === undefined ? measured : (previous + measured) / 2));
    }
  }

  return sortedRecord([...merged].filter(([file]) => fileExists(file)));
}

function readReports(files: readonly string[]): ShardReport[] {
  return files.map((file) => ShardReportSchema.parse(JSON.parse(readFileSync(file, "utf-8"))));
}

const USAGE = `Usage: bun scripts/test-timings.ts update <shard-report.json>...

Move ${TEST_TIMINGS_FILE} halfway toward the durations in the shard reports. Download the reports
of a green PR run with: gh run download <run-id> --pattern 'test-timings-*' --dir tmp/shard-reports`;

function main(argv: readonly string[]) {
  const { positionals } = parseArgs({ allowPositionals: true, args: [...argv] });
  const [command, ...files] = positionals;

  if (command !== "update" || files.length === 0) {
    process.stderr.write(`${USAGE}\n`);

    return 2;
  }

  const root = path.resolve(import.meta.dirname, "..");

  const merged = mergeTimings(readTestTimings(root), readReports(files), (file) =>
    existsSync(path.join(root, file))
  );

  writeFileSync(path.join(root, TEST_TIMINGS_FILE), `${JSON.stringify(merged, null, 2)}\n`);
  process.stdout.write(
    `Updated ${String(Object.keys(merged).length)} entries in ${TEST_TIMINGS_FILE}.\n`
  );

  return 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
