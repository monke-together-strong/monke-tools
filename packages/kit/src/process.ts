import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess, IOType, SpawnOptions, StdioOptions } from "node:child_process";
import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import type { Readable, Writable } from "node:stream";
import { Worker } from "node:worker_threads";

import { getErrnoCode, sleepAsync, sleepSync, waitUntil } from "./internal.ts";

const DEFAULT_GRACEFUL_TIMEOUT_MS = 3000;
const DEFAULT_OWNER_EXIT_TIMEOUT_MS = 2000;
const DEFAULT_POLL_INTERVAL_MS = 25;
const SYNC_GRACEFUL_TIMEOUT_MS = 100;
const SYNC_KILL_WAIT_MS = 50;
const KILL_WAIT_MS = 500;
const OWNER_PIPE_FD = 3;
const OWNER_PIPE_RETRY_MS = 100;

/** Reads the owner pipe until end of file, then reports it. Runs in a worker under Bun. */
const OWNER_PIPE_READER_SOURCE = `
const { readSync } = require("node:fs");
const { parentPort, workerData } = require("node:worker_threads");
const buffer = Buffer.alloc(256);
const pause = new Int32Array(new SharedArrayBuffer(4));
for (;;) {
  let bytesRead;
  try {
    bytesRead = readSync(workerData.fd, buffer, 0, buffer.length, null);
  } catch (cause) {
    if (cause && cause.code === "EAGAIN") {
      Atomics.wait(pause, 0, 0, workerData.retryMs);
      continue;
    }
    bytesRead = 0;
  }
  if (bytesRead === 0) {
    break;
  }
}
parentPort.postMessage("closed");
`;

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
   * Attach an owner-death pipe on FD 3. Child processes that call `watchOwnerPipe()` exit when the
   * pipe closes, even if the parent dies from `SIGKILL`. Defaults to `false`.
   */
  readonly ownerPipe?: boolean;
}

export interface WatchOwnerPipeOptions {
  /**
   * Exit code used on Windows, or on POSIX when the child does not lead its process group. Defaults
   * to `1`.
   */
  readonly exitCode?: number;
  /**
   * File descriptor to watch, such as `0` to exit when the parent closes stdin. Defaults to the
   * owner pipe from `spawnManagedProcess({ ownerPipe: true })`. Without an owner pipe, the default
   * watches nothing.
   */
  readonly fd?: number;
  /** Cleanup hook run before termination when the owner pipe closes. */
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
  const childEnv: NodeJS.ProcessEnv = { ...(env ?? readProcessEnv()) };

  if (ownerPipe) {
    childEnv.MONKE_OWNER_PIPE_FD = String(OWNER_PIPE_FD);
  } else {
    delete childEnv.MONKE_OWNER_PIPE_FD;
  }

  const child = spawn(command, [...args], {
    ...restOptions,
    detached: isPosix,
    env: childEnv,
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

function noop(): void {
  // Nothing to stop.
}

/**
 * Read and remove `MONKE_OWNER_PIPE_FD`, which `spawnManagedProcess({ ownerPipe: true })` sets so
 * FD 3 is read only when an owner put a pipe there. Without one, FD 3 can be the runtime's own
 * descriptor, such as libuv's kqueue on macOS, and reading it aborts the process. Removing the
 * variable keeps descendants that do not inherit FD 3 from seeing it.
 */
function claimOwnerPipeFd(): number | undefined {
  // oxlint-disable-next-line node/no-process-env -- The marker must leave this process's environment so its children do not inherit it.
  const { env } = process;
  const value = env.MONKE_OWNER_PIPE_FD;
  delete env.MONKE_OWNER_PIPE_FD;

  return value === String(OWNER_PIPE_FD) ? OWNER_PIPE_FD : undefined;
}

/** Call `onClosed` once `fd` reaches end of file or fails, without keeping the process alive. */
function readUntilClosed(fd: number, onClosed: () => void): () => void {
  if (process.versions.bun === undefined) {
    const socket = new Socket({ fd, readable: true, writable: false });
    socket.unref();
    socket.on("data", noop);
    socket.once("end", onClosed);
    socket.once("close", onClosed);
    socket.once("error", onClosed);

    return () => {
      socket.destroy();
    };
  }

  // Bun's net.Socket never reports an inherited descriptor closing, and its fs streams keep the
  // process alive. An unref'd worker can block on the read instead.
  const worker = new Worker(OWNER_PIPE_READER_SOURCE, {
    eval: true,
    workerData: { fd, retryMs: OWNER_PIPE_RETRY_MS }
  });

  worker.once("message", onClosed);
  worker.on("error", noop);
  worker.unref();

  return () => {
    void worker.terminate();
  };
}

/**
 * Terminate this process, along with its POSIX process group when it leads one, when its owner
 * closes the owner pipe or dies. Watches the pipe from `spawnManagedProcess({ ownerPipe: true })`,
 * or `options.fd`. Without an owner pipe, this returns a no-op stop function. The watch never keeps
 * the process alive.
 */
export function watchOwnerPipe(options: WatchOwnerPipeOptions = {}): () => void {
  const {
    exitCode = 1,
    fd: explicitFd,
    onOwnerExit,
    timeoutMs = DEFAULT_OWNER_EXIT_TIMEOUT_MS
  } = options;

  const ownerFd = claimOwnerPipeFd();
  const fd = explicitFd ?? ownerFd;

  if (fd === undefined) {
    return noop;
  }

  let stats;

  try {
    stats = fstatSync(fd);
  } catch {
    return noop;
  }

  // spawnManagedProcess gives POSIX children a socket. macOS reports libuv's kqueue descriptor as a
  // FIFO, so an inherited marker alone never makes a FIFO on FD 3 an owner pipe.
  const isOwnerPipe =
    stats.isSocket() ||
    (stats.isFIFO() && (explicitFd !== undefined || process.platform === "win32"));

  if (!isOwnerPipe) {
    return noop;
  }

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

  const stopReading = readUntilClosed(fd, handleOwnerClosed);

  return () => {
    stopped = true;
    stopReading();
  };
}
