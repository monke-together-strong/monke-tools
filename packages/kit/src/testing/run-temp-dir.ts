import path from "node:path";

import { readInheritedRunDir, startRun } from "./run.ts";
import type { DiscoveredProcess } from "./run.ts";

export { MONKE_TEST_RUN_DIR_ENV } from "./run.ts";

export type { DiscoveredProcess } from "./run.ts";

// The `mts-test-run` entry sits beside this module's directory in both the source tree and the build.
const REAP_ENTRY = path.resolve(
  import.meta.dirname,
  `../cli/test-run${path.extname(import.meta.filename)}`
);

export interface ProvisionRunTempDirOptions {
  /** Parent directory for the run directory. Setting it always creates a new run, even inside one. */
  readonly baseDir?: string;
  /**
   * Milliseconds to wait after `SIGTERM` before escalating leftover processes to `SIGKILL`.
   * Defaults to `2000`.
   */
  readonly gracefulTimeoutMs?: number;
}

export interface RunTempDirCleanupResult {
  /** Processes that were still tied to the run and had to be stopped. */
  readonly leakedProcesses: readonly DiscoveredProcess[];
  /** Whether the run directory was removed. */
  readonly removed: boolean;
}

export interface RunTempDir extends AsyncDisposable {
  /** Stop leftover processes and remove the run directory. Does nothing unless `owned`. */
  readonly cleanup: () => Promise<RunTempDirCleanupResult>;
  readonly dir: string;
  /** Whether this handle created and owns the run directory. */
  readonly owned: boolean;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
}

interface PreviousEnv {
  readonly runDir: string | undefined;
  readonly tmpdir: string | undefined;
}

function applyRunDir(dir: string): PreviousEnv {
  // oxlint-disable-next-line node/no-process-env -- Point this process and its children at the run directory.
  const { env } = process;
  const previous = { runDir: env.MONKE_TEST_RUN_DIR, tmpdir: env.TMPDIR };
  env.MONKE_TEST_RUN_DIR = dir;
  env.TMPDIR = dir;

  return previous;
}

function restoreEnv(previous: PreviousEnv): void {
  // oxlint-disable-next-line node/no-process-env -- Restore the caller's environment once the run directory is gone.
  const { env } = process;

  if (previous.runDir === undefined) {
    delete env.MONKE_TEST_RUN_DIR;
  } else {
    env.MONKE_TEST_RUN_DIR = previous.runDir;
  }

  if (previous.tmpdir === undefined) {
    delete env.TMPDIR;
  } else {
    env.TMPDIR = previous.tmpdir;
  }
}

/**
 * Point `TMPDIR` and `MONKE_TEST_RUN_DIR` at a per-run temporary directory.
 *
 * Unless `baseDir` is set, calling this inside a run provisioned by an outer runner such as
 * `mts-test-run` adopts that run's directory and owns nothing. Otherwise it creates a run directory
 * this process owns. An owned run is cleaned up by `cleanup()`, by `await using`, or when this
 * process exits for any reason, including `SIGKILL`. Cleanup stops leftover processes whose
 * environment points at the directory and removes the directory.
 */
export function provisionRunTempDir(options: ProvisionRunTempDirOptions = {}): RunTempDir {
  const inheritedDir = options.baseDir === undefined ? readInheritedRunDir() : undefined;

  if (inheritedDir !== undefined) {
    applyRunDir(inheritedDir);

    const nothingRemoved: RunTempDirCleanupResult = { leakedProcesses: [], removed: false };

    return {
      cleanup: () => Promise.resolve(nothingRemoved),
      dir: inheritedDir,
      owned: false,
      [Symbol.asyncDispose]: () => Promise.resolve()
    };
  }

  // Start the run before changing the environment, so its reaper does not look like part of the run.
  const run = startRun({ ...options, reapEntry: REAP_ENTRY });
  const previousEnv = applyRunDir(run.dir);
  let cleaned: Promise<RunTempDirCleanupResult> | undefined;

  const cleanup = (): Promise<RunTempDirCleanupResult> => {
    cleaned ??= (async (): Promise<RunTempDirCleanupResult> => {
      try {
        return { leakedProcesses: await run.finish(), removed: true };
      } finally {
        restoreEnv(previousEnv);
      }
    })();

    return cleaned;
  };

  return {
    cleanup,
    dir: run.dir,
    owned: true,
    [Symbol.asyncDispose]: async () => {
      await cleanup();
    }
  };
}
