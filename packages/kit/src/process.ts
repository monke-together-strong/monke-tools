import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess, IOType, SpawnOptions, StdioOptions } from "node:child_process";
import { createReadStream, fstatSync } from "node:fs";
import { Socket } from "node:net";
import type { Readable, Writable } from "node:stream";

import { getErrnoCode, sleepAsync, sleepSync, waitUntil } from "./internal.ts";

const DEFAULT_GRACEFUL_TIMEOUT_MS = 3000;
const DEFAULT_OWNER_EXIT_TIMEOUT_MS = 2000;
const DEFAULT_POLL_INTERVAL_MS = 25;
const SYNC_GRACEFUL_TIMEOUT_MS = 100;
const SYNC_KILL_WAIT_MS = 50;
const KILL_WAIT_MS = 500;
const OWNER_PIPE_FD = 3;

const activeProcessGroups = new Set<number>();
const activeWindowsPids = new Set<number>();
let exitFallbackRegistered = false;

export interface ManagedProcessExit {
  readonly code: number | null;
  readonly error?: Error;
  readonly signal: NodeJS.Signals | null;
}

export interface ManagedProcess extends AsyncDisposable, Disposable {
  readonly child: ChildProcess;
  readonly exited: Promise<ManagedProcessExit>;
  readonly pid: number | undefined;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
  readonly [Symbol.dispose]: () => void;
  readonly stop: (timeoutMs?: number) => Promise<void>;
  readonly stopSync: () => void;
}

export interface SpawnManagedProcessOptions extends Omit<SpawnOptions, "detached"> {
  /**
   * Milliseconds to wait after sending `killSignal` before escalating to `SIGKILL`. Defaults to
   * `3000`.
   */
  readonly gracefulTimeoutMs?: number;
  /** Graceful POSIX termination signal sent to the child process group. Defaults to `"SIGTERM"`. */
  readonly killSignal?: NodeJS.Signals;
  /**
   * Allocate FD 3 as an owner-death pipe. Child processes that call `watchOwnerPipe()` exit
   * immediately when the pipe closes, even if the parent dies via `SIGKILL`. Defaults to `false`.
   */
  readonly ownerPipe?: boolean;
}

export interface WatchOwnerPipeOptions {
  /** Exit code used when the child is not a process group leader. Defaults to `1`. */
  readonly exitCode?: number;
  /** File descriptor number to watch. Defaults to `3`. */
  readonly fd?: number;
  /** Optional cleanup hook run before termination when the owner pipe closes. */
  readonly onOwnerExit?: () => Promise<void> | void;
  /** Maximum milliseconds to wait for `onOwnerExit` before forcing termination. Defaults to `2000`. */
  readonly timeoutMs?: number;
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);

    return true;
  } catch (cause) {
    const code = getErrnoCode(cause);

    // On macOS, probing a process group that contains only unreaped zombies returns EPERM.
    return code !== "ESRCH" && code !== "EPERM";
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (cause) {
    return getErrnoCode(cause) !== "ESRCH";
  }
}

function signalProcessGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);

    return true;
  } catch (cause) {
    const code = getErrnoCode(cause);

    if (code === "ESRCH" || code === "EPERM") {
      return false;
    }

    throw cause;
  }
}

function killWindowsTreeSync(pid: number): void {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      timeout: 5000
    });
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already exited.
    }
  }
}

function cleanupActiveProcessesOnExit(): void {
  if (process.platform === "win32") {
    for (const pid of activeWindowsPids) {
      if (isPidAlive(pid)) {
        killWindowsTreeSync(pid);
      }
    }

    activeWindowsPids.clear();

    return;
  }

  for (const pgid of activeProcessGroups) {
    if (isProcessGroupAlive(pgid)) {
      try {
        signalProcessGroup(pgid, "SIGKILL");
      } catch {
        // Best-effort process group cleanup during exit.
      }
    }
  }

  activeProcessGroups.clear();
}

function registerActiveProcess(pid: number): void {
  if (process.platform === "win32") {
    activeWindowsPids.add(pid);
  } else {
    activeProcessGroups.add(pid);
  }

  if (!exitFallbackRegistered) {
    exitFallbackRegistered = true;
    process.once("exit", cleanupActiveProcessesOnExit);
  }
}

function untrackIfDead(pid: number): void {
  if (process.platform === "win32") {
    if (!isPidAlive(pid)) {
      activeWindowsPids.delete(pid);
    }

    return;
  }

  if (!isProcessGroupAlive(pid)) {
    activeProcessGroups.delete(pid);
  }
}

function buildStdioWithOwnerPipe(stdio: StdioOptions | undefined): StdioOptions {
  if (stdio === undefined) {
    return ["pipe", "pipe", "pipe", "pipe"];
  }

  if (!Array.isArray(stdio)) {
    const channel: IOType = stdio;

    return [channel, channel, channel, "pipe"];
  }

  const normalized = [...stdio];

  while (normalized.length < OWNER_PIPE_FD) {
    normalized.push("pipe");
  }

  const existingFd3 = normalized[OWNER_PIPE_FD];

  if (existingFd3 !== undefined && existingFd3 !== "pipe") {
    throw new RangeError(
      `spawnManagedProcess with ownerPipe: true requires stdio[${String(OWNER_PIPE_FD)}] to be unset or "pipe".`
    );
  }

  normalized[OWNER_PIPE_FD] = "pipe";

  return normalized;
}

function attachOwnerPipe(stream: Readable | Writable | null | undefined): () => void {
  if (!stream) {
    return () => {
      // No owner pipe stream attached.
    };
  }

  stream.on("error", () => {
    // Ignore EPIPE when the child exits before the parent closes the owner pipe.
  });

  if (stream instanceof Socket) {
    stream.unref();
  }

  return () => {
    stream.destroy();
  };
}

function readProcessEnv(): NodeJS.ProcessEnv {
  // oxlint-disable-next-line node/no-process-env -- Forward the active process environment when callers omit options.env.
  return process.env;
}

function getProcessGroupId(pid: number): number | undefined {
  if (process.platform === "win32") {
    return undefined;
  }

  try {
    const output = execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], {
      encoding: "utf-8",
      env: { PATH: "/bin:/usr/bin" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000
    }).trim();

    if (output.length === 0) {
      return undefined;
    }

    const parsed = Math.trunc(Number(output));

    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Spawn a child process with process-group isolation on POSIX and deterministic teardown. Bind the
 * returned handle with `await using` or `using` so child trees are terminated even on errors.
 */
export function spawnManagedProcess(
  command: string,
  args: readonly string[] = [],
  options: SpawnManagedProcessOptions = {}
): ManagedProcess {
  const {
    env,
    gracefulTimeoutMs = DEFAULT_GRACEFUL_TIMEOUT_MS,
    killSignal = "SIGTERM",
    ownerPipe = false,
    stdio,
    ...restOptions
  } = options;

  const isPosix = process.platform !== "win32";
  const resolvedStdio = ownerPipe ? buildStdioWithOwnerPipe(stdio) : stdio;

  const child = spawn(command, [...args], {
    ...restOptions,
    detached: isPosix,
    env: env ?? readProcessEnv(),
    stdio: resolvedStdio
  });

  const closeOwnerStream = ownerPipe
    ? attachOwnerPipe(child.stdio[OWNER_PIPE_FD])
    : () => {
        // Owner pipe disabled.
      };

  const { pid } = child;

  if (pid !== undefined) {
    registerActiveProcess(pid);
  }

  let settled = false;
  let stopPromise: Promise<void> | undefined;

  const exited = new Promise<ManagedProcessExit>((resolve) => {
    const finish = (result: ManagedProcessExit): void => {
      if (settled) {
        return;
      }

      settled = true;
      closeOwnerStream();

      if (pid !== undefined) {
        untrackIfDead(pid);
      }

      resolve(result);
    };

    child.once("error", (error) => {
      finish({ code: null, error, signal: null });
    });

    child.once("exit", (code, exitSignal) => {
      finish({ code, signal: exitSignal });
    });
  });

  const isGroupOrChildAlive = (): boolean => {
    if (pid === undefined) {
      return false;
    }

    if (isPosix) {
      return isProcessGroupAlive(pid);
    }

    return !settled && isPidAlive(pid);
  };

  const stop = (timeoutMs = gracefulTimeoutMs): Promise<void> => {
    stopPromise ??= (async (): Promise<void> => {
      closeOwnerStream();

      if (pid === undefined) {
        return;
      }

      if (!isPosix) {
        if (isGroupOrChildAlive()) {
          killWindowsTreeSync(pid);
        }

        await Promise.race([exited, sleepAsync(KILL_WAIT_MS)]);
        untrackIfDead(pid);

        return;
      }

      if (!isProcessGroupAlive(pid)) {
        activeProcessGroups.delete(pid);

        return;
      }

      signalProcessGroup(pid, killSignal);

      const exitedGracefully = await waitUntil(
        () => settled && !isProcessGroupAlive(pid),
        Date.now() + Math.max(0, timeoutMs),
        DEFAULT_POLL_INTERVAL_MS
      );

      if (exitedGracefully) {
        activeProcessGroups.delete(pid);

        return;
      }

      if (isProcessGroupAlive(pid)) {
        signalProcessGroup(pid, "SIGKILL");
        await waitUntil(
          () => !isProcessGroupAlive(pid),
          Date.now() + KILL_WAIT_MS,
          DEFAULT_POLL_INTERVAL_MS
        );
      }

      await Promise.race([exited, sleepAsync(DEFAULT_POLL_INTERVAL_MS)]);
      untrackIfDead(pid);
    })();

    return stopPromise;
  };

  const stopSync = (): void => {
    closeOwnerStream();

    if (pid === undefined) {
      return;
    }

    if (!isPosix) {
      if (isGroupOrChildAlive()) {
        killWindowsTreeSync(pid);
      }

      untrackIfDead(pid);

      return;
    }

    if (!isProcessGroupAlive(pid)) {
      activeProcessGroups.delete(pid);

      return;
    }

    signalProcessGroup(pid, killSignal);

    const gracefulDeadline = Date.now() + SYNC_GRACEFUL_TIMEOUT_MS;

    while (Date.now() < gracefulDeadline && isProcessGroupAlive(pid)) {
      sleepSync(10);
    }

    if (isProcessGroupAlive(pid)) {
      signalProcessGroup(pid, "SIGKILL");

      const killDeadline = Date.now() + SYNC_KILL_WAIT_MS;

      while (Date.now() < killDeadline && isProcessGroupAlive(pid)) {
        sleepSync(10);
      }
    }

    untrackIfDead(pid);
  };

  return {
    child,
    exited,
    pid,
    stop,
    stopSync,
    [Symbol.asyncDispose]: () => stop(),
    [Symbol.dispose]: stopSync
  };
}

/**
 * Watch an inherited owner pipe (FD 3 by default) and terminate this process when the pipe closes.
 * Safe to call unconditionally: when the FD is absent or not a pipe/socket, returns a no-op stop
 * function.
 */
export function watchOwnerPipe(options: WatchOwnerPipeOptions = {}): () => void {
  const {
    exitCode = 1,
    fd = OWNER_PIPE_FD,
    onOwnerExit,
    timeoutMs = DEFAULT_OWNER_EXIT_TIMEOUT_MS
  } = options;

  let stats;

  try {
    stats = fstatSync(fd);
  } catch {
    return () => {
      // No owner pipe attached (for example during manual execution).
    };
  }

  if (!stats.isFIFO() && !stats.isSocket()) {
    return () => {
      // FD is not an owner pipe or socketpair.
    };
  }

  const stream = createReadStream("", { autoClose: true, fd });
  let stopped = false;
  let triggered = false;

  const terminateNow = (): void => {
    if (process.platform !== "win32") {
      const pgid = getProcessGroupId(process.pid);

      if (pgid === process.pid) {
        try {
          process.kill(-process.pid, "SIGKILL");

          return;
        } catch {
          // Fall back to direct exit below.
        }
      }
    }

    process.exit(exitCode);
  };

  const handleOwnerClosed = (): void => {
    if (stopped || triggered) {
      return;
    }

    triggered = true;

    if (!onOwnerExit) {
      terminateNow();

      return;
    }

    const killTimer = setTimeout(terminateNow, Math.max(0, timeoutMs));
    killTimer.unref();

    Promise.resolve()
      .then(() => onOwnerExit())
      .catch(() => {
        // Always terminate even if the owner-exit hook throws.
      })
      .finally(() => {
        clearTimeout(killTimer);
        terminateNow();
      });
  };

  stream.on("data", () => {
    // Drain bytes so the stream emits `end` immediately when the parent closes its write end.
  });
  stream.once("end", handleOwnerClosed);
  stream.once("close", handleOwnerClosed);
  stream.once("error", handleOwnerClosed);

  return () => {
    stopped = true;
    stream.destroy();
  };
}
