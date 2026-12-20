import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Reporter, TestModule, Vitest } from "vite-plus/test/node";

import { SHARD_REPORT_DIRECTORY, toRecordPath } from "./test-timings.ts";
import type { ShardReport } from "./test-timings.ts";

/**
 * Writes a shard report to `tmp/test-timings/`: every test file Vitest discovered, and how long
 * each file this run executed kept a worker busy. The CI gate checks the reports for a file that
 * ran twice or not at all, and `bun scripts/test-timings.ts update` refreshes
 * `scripts/test-timings.json` from them.
 */
export default class TestTimingsReporter implements Reporter {
  #vitest: Vitest | undefined;

  onInit(vitest: Vitest) {
    this.#vitest = vitest;
  }

  async onTestRunEnd(testModules: readonly TestModule[]) {
    const vitest = this.#vitest;

    if (vitest === undefined) {
      return;
    }

    const { root, shard } = vitest.config;
    const discovered = await vitest.globTestSpecifications();

    const durations = testModules.map((testModule) => {
      const diagnostic = testModule.diagnostic();

      const busy =
        diagnostic.environmentSetupDuration +
        diagnostic.prepareDuration +
        diagnostic.collectDuration +
        diagnostic.setupDuration +
        diagnostic.duration;

      return [toRecordPath(root, testModule.moduleId), Math.round(busy)] as const;
    });

    const report: ShardReport = {
      discovered: [...new Set(discovered.map((spec) => toRecordPath(root, spec.moduleId)))],
      durations: Object.fromEntries(durations),
      shard: shard ? `${String(shard.index)}/${String(shard.count)}` : null
    };

    const directory = path.join(root, SHARD_REPORT_DIRECTORY);
    const name = shard ? `shard-${String(shard.index)}-of-${String(shard.count)}` : "unsharded";
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, `${name}.json`), `${JSON.stringify(report, null, 2)}\n`);
  }
}
