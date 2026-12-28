import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess, IOType, SpawnOptions, StdioOptions } from "node:child_process";
import { fstatSync, readFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { Socket } from "node:net";
import type { Readable, Writable } from "node:stream";
import { isatty } from "node:tty";
import { Worker } from "node:worker_threads";

import { sleepAsync, waitUntil } from "./internal.ts";
import { isProcessGroupRunning, isWindows, signalProcessGroup } from "./process-group.ts";

const DEFAULT_GRACEFUL_TIMEOUT_MS = 3000;
const DEFAULT_OWNER_EXIT_TIMEOUT_MS = 2000;
const DEFAULT_POLL_INTERVAL_MS = 25;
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
let exitFallbackRegistered = false;

export interface ManagedProcessExit {
  readonly code: number | null;
  readonly error?: Error;
  readonly signal: NodeJS.Signals | null;
}

export interface ManagedProcess extends AsyncDisposable {
  readonly child: ChildProcess;
  /** Resolves on direct child exit, or with `error` if startup fails before a PID is assigned. */
  readonly exited: Promise<ManagedProcessExit>;
  readonly pid: number | undefined;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
  readonly stop: (timeoutMs?: number) => Promise<void>;
}

export interface SpawnManagedProcessOptions extends Omit<SpawnOptions, "detached"> {
  /**
   * Milliseconds to wait after requesting graceful exit before escalating to `SIGKILL`. Defaults to
   * `3000`.
   */
  readonly gracefulTimeoutMs?: number;
  /**
   * Graceful termination signal sent to the child process group. Defaults to `"SIGTERM"`. Ignored
   * on Windows, where only closing the owner pipe asks a child to exit and a child without one ends
   * at once.
   */
  readonly killSignal?: NodeJS.Signals;
  /**
   * Attach an owner-death pipe on FD 3. Child processes that call `watchOwnerPipe()` exit when the
   * pipe closes, even if the parent dies from `SIGKILL`. Defaults to `false`.
   */
  readonly ownerPipe?: boolean;
}

export interface WatchOwnerPipeOptions {
  /**
   * Exit code used on Windows, when this process does not lead its process group, or when it runs
   * as PID 1. Defaults to `1`.
   */
  readonly exitCode?: number;
  /**
   * Socket, FIFO, or Windows pipe to watch, such as `0` for piped stdin. Defaults to the owner pipe
   * from `spawnManagedProcess({ ownerPipe: true })`.
   */
  readonly fd?: number;
  /** Cleanup hook run before termination when the owner pipe closes. */
  readonly onOwnerExit?: () => Promise<void> | void;
  /** Maximum milliseconds to wait for `onOwnerExit` before forcing termination. Defaults to `2000`. */
  readonly timeoutMs?: number;
}

function cleanupActiveProcessesOnExit(): void {
  for (const pgid of activeProcessGroups) {
    signalProcessGroup(pgid, "SIGKILL");
  }

  activeProcessGroups.clear();
}

function registerActiveProcess(pid: number): void {
  activeProcessGroups.add(pid);

  if (!exitFallbackRegistered) {
    exitFallbackRegistered = true;
    process.once("exit", cleanupActiveProcessesOnExit);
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
      // A failed spawn can leave the owner without a pipe to close.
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

function readLinuxProcessGroupId(pid: number): string {
  const statText = readFileSync(`/proc/${String(pid)}/stat`, "utf-8");

  return statText.slice(statText.lastIndexOf(")") + 2).split(" ")[2] ?? "";
}

function getProcessGroupId(pid: number): number | undefined {
  if (isWindows) {
    return undefined;
  }

  try {
    const output =
      process.platform === "linux"
        ? readLinuxProcessGroupId(pid)
        : execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], {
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
 * Spawn a child in its own process group. Bind the handle with `await using` to signal the group
 * even on errors. Descendants that leave the group escape those signals. Disposal can finish before
 * every group member exits.
 *
 * On Windows, the child stays attached instead of starting a new group. Disposal closes any owner
 * pipe, waits if one was attached, and ends the child with its descendants. Processes left by a
 * child that already exited are not stopped.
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

  const resolvedStdio = ownerPipe ? buildStdioWithOwnerPipe(stdio) : stdio;
  const childEnv: NodeJS.ProcessEnv = { ...(env ?? readProcessEnv()) };

  if (ownerPipe) {
    childEnv.MONKE_OWNER_PIPE_FD = String(OWNER_PIPE_FD);
  } else {
    delete childEnv.MONKE_OWNER_PIPE_FD;
  }

  const child = spawn(command, [...args], {
    windowsHide: true,
    ...restOptions,
    // Windows ends an attached child with its parent, and gives a detached one no console, so its
    // own children would each open a window.
    detached: !isWindows,
    env: childEnv,
    stdio: resolvedStdio
  });

  const closeOwnerStream = ownerPipe
    ? attachOwnerPipe(child.stdio[OWNER_PIPE_FD])
    : () => {
        // Without an owner pipe, the caller owns any stream on FD 3.
      };

  const { pid } = child;

  if (pid !== undefined) {
    registerActiveProcess(pid);
  }

  let settled = false;

  // Windows can give an exited child's ID to another program, so there only the exit event counts.
  const isRunning = (groupId: number): boolean =>
    isWindows ? !settled : isProcessGroupRunning(groupId);

  const untrackIfDead = (groupId: number): void => {
    if (!isRunning(groupId)) {
      activeProcessGroups.delete(groupId);
    }
  };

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

    child.on("error", (error) => {
      // A child that started reports later errors, such as an abort or a failed kill, while it may
      // still be running. Only its exit settles the handle.
      if (pid === undefined) {
        finish({ code: null, error, signal: null });
      }
    });

    child.once("exit", (code, exitSignal) => {
      finish({ code, signal: exitSignal });
    });
  });

  const stop = (timeoutMs = gracefulTimeoutMs): Promise<void> => {
    stopPromise ??= (async (): Promise<void> => {
      closeOwnerStream();

      if (pid === undefined) {
        return;
      }

      if (!isRunning(pid)) {
        activeProcessGroups.delete(pid);

        return;
      }

      // Windows has no signal a child can handle, so closing its owner pipe is the only request.
      if (!isWindows || !ownerPipe) {
        signalProcessGroup(pid, killSignal);
      }

      const exitedGracefully = await waitUntil(
        () => settled && !isRunning(pid),
        Date.now() + Math.max(0, timeoutMs),
        DEFAULT_POLL_INTERVAL_MS
      );

      if (exitedGracefully) {
        activeProcessGroups.delete(pid);

        return;
      }

      if (isRunning(pid)) {
        signalProcessGroup(pid, "SIGKILL");
        await waitUntil(() => !isRunning(pid), Date.now() + KILL_WAIT_MS, DEFAULT_POLL_INTERVAL_MS);
      }

      await Promise.race([exited, sleepAsync(DEFAULT_POLL_INTERVAL_MS)]);
      untrackIfDead(pid);
    })();

    return stopPromise;
  };

  return {
    child,
    exited,
    pid,
    stop,
    [Symbol.asyncDispose]: () => stop()
  };
}

/** Node on Windows reports a pipe as no kind of file at all. */
function isWindowsPipe(fd: number, stats: Stats): boolean {
  return !stats.isFile() && !stats.isCharacterDevice() && !isatty(fd);
}

function noop(): void {
  // Watchers can always call the returned stop function, even without a pipe.
}

/**
 * Read and remove `MONKE_OWNER_PIPE_FD`, which `spawnManagedProcess({ ownerPipe: true })` sets so
 * FD 3 is read only when an owner put a pipe there. Without one, FD 3 can be the runtime's own
 * descriptor, such as libuv's kqueue on macOS, and reading it aborts the process. Removing the
 * variable keeps descendants that do not inherit FD 3 from seeing it.
 */
function claimOwnerPipeFd(): number | undefined {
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
 * Terminate this process, along with its process group when it leads one, when its owner closes the
 * owner pipe or dies. The first call consumes the owner pipe marker even if you pass `options.fd`.
 * Without a usable descriptor, this returns a no-op stop function. The watch never keeps the
 * process alive.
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

  // spawnManagedProcess gives children a socket. macOS reports libuv's kqueue descriptor as a
  // FIFO, so an inherited marker alone never makes a FIFO on FD 3 an owner pipe.
  const isOwnerPipe =
    stats.isSocket() ||
    (stats.isFIFO() && explicitFd !== undefined) ||
    (isWindows && isWindowsPipe(fd, stats));

  if (!isOwnerPipe) {
    return noop;
  }

  let stopped = false;
  let triggered = false;

  const terminateNow = (): void => {
    if (getProcessGroupId(process.pid) === process.pid) {
      signalProcessGroup(process.pid, "SIGKILL");
    }

    // The group signal ends this process too, except as PID 1, which Linux spares.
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
