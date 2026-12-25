import { existsSync } from "node:fs";

import pLimit from "p-limit";

import type { GitRead } from "./git.ts";
import type { ExecOptions, ExecResult, Runtime } from "./types.ts";

type ReadOutcome = { ok: true; result: ExecResult } | { error: unknown; ok: false };

const MAX_CONCURRENT_GIT_READS = 8;
const limitGitReads = pLimit(MAX_CONCURRENT_GIT_READS);

/** Git subcommands whose reads never run user commands. `status` can run a clean filter. */
const WITHOUT_USER_COMMANDS = new Set([
  "ls-files",
  "merge-base",
  "remote",
  "rev-parse",
  "worktree"
]);

function readKey(command: string, args: string[] | undefined, options: ExecOptions | undefined) {
  return JSON.stringify([command, args, options?.cwd, options?.allowFailure === true]);
}

/** Keep inspection from writing to Git or fetching, and cap its concurrent Git processes. */
export function readOnlyCleanupRuntime(runtime: Runtime): Runtime {
  return {
    ...runtime,
    exec(command, args, options) {
      return runtime.exec(command, readOnlyArgs(command, args), readOnlyOptions(options));
    },
    execAsync(command, args, options) {
      return command === "git"
        ? limitGitReads(() =>
            runtime.execAsync(command, readOnlyArgs(command, args), {
              ...readOnlyOptions(options),
              skipGitLauncher: WITHOUT_USER_COMMANDS.has(args?.[0] ?? "")
            })
          )
        : runtime.execAsync(command, args, options);
    }
  };
}

function readOnlyArgs(command: string, args: string[] | undefined) {
  return command === "git"
    ? [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        "-c",
        "core.fileMode=true",
        ...(args ?? [])
      ]
    : args;
}

function readOnlyOptions(options: ExecOptions | undefined): ExecOptions {
  return {
    ...options,
    env: {
      ...options?.env,
      GIT_NO_LAZY_FETCH: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_OPTIONAL_LOCKS: "0"
    },
    timeoutSeconds: 30
  };
}

/**
 * Take `reads` concurrently, then return a Runtime that answers them from those results. Pass it to
 * one synchronous check and drop it, so no later check sees old answers. Any other command runs
 * normally, so a read missing from the list costs time, not correctness.
 */
export async function prefetchGitReads(runtime: Runtime, reads: GitRead[]): Promise<Runtime> {
  const outcomes = new Map<string, ReadOutcome>();

  const recorder = readOnlyCleanupRuntime({
    ...runtime,
    async execAsync(command, args, options) {
      const key = readKey(command, args, options);

      try {
        const result = await runtime.execAsync(command, args, options);
        outcomes.set(key, { ok: true, result });

        return result;
      } catch (cause) {
        outcomes.set(key, { error: cause, ok: false });
        throw cause;
      }
    }
  });

  await Promise.allSettled(
    reads
      .filter((read) => existsSync(read.cwd))
      .map(async (read) => await recorder.execAsync("git", read.args, { cwd: read.cwd }))
  );

  return {
    ...runtime,
    exec(command, args, options) {
      const outcome = outcomes.get(readKey(command, args, options));

      if (!outcome) {
        return runtime.exec(command, args, options);
      }

      if (!outcome.ok) {
        throw outcome.error;
      }

      return outcome.result;
    }
  };
}

/**
 * Share reads of the Source checkouts' identity and worktree lists among all members of one
 * inspection pass. Every read in a worktree stays live, because its directory can be replaced while
 * a member waits for GitHub. Start a new pass for revalidation.
 */
export function shareStructureReads(runtime: Runtime, sourceRoots: Set<string>): Runtime {
  const shared = new Map<string, Promise<ExecResult>>();

  return {
    ...runtime,
    execAsync(command, args, options) {
      const structural =
        command === "git" &&
        args !== undefined &&
        options?.cwd !== undefined &&
        sourceRoots.has(options.cwd) &&
        (args.includes("--show-toplevel") || (args.includes("worktree") && args.includes("list")));

      if (!structural) {
        return runtime.execAsync(command, args, options);
      }

      const key = readKey(command, args, options);
      let read = shared.get(key);

      if (!read) {
        read = runtime.execAsync(command, args, options);
        shared.set(key, read);
      }

      return read;
    }
  };
}
