#!/usr/bin/env node
import type { ChildProcess } from "node:child_process";
import { constants as osConstants } from "node:os";
import { createInterface } from "node:readline";
import { isatty } from "node:tty";

import spawn from "cross-spawn";

import { isPidAlive, isWindows, reapProcessGroup, signalProcessGroup } from "../process-group.ts";
import type { DiscoveredProcess } from "../process-group.ts";
import {
  cleanupRun,
  DEFAULT_GRACEFUL_TIMEOUT_MS,
  isRunDirPath,
  readInheritedRunDir,
  REAP_AFTER_OWNER_FLAG,
  REAP_FLAG,
  runEnvironment,
  startRun,
  sweepAbandonedRuns
} from "../testing/run.ts";

interface ParsedCliArgs {
  readonly allowLeakedProcesses: boolean;
  readonly baseDir: string | undefined;
  readonly command: string | undefined;
  readonly commandArgs: readonly string[];
  readonly gracefulTimeoutMs: number;
  readonly help: boolean;
}

const OWNER_POLL_INTERVAL_MS = 200;

const HELP_TEXT = `Usage: mts-test-run [options] [--] <command> [args...]

Run tests with a temporary TMPDIR on macOS, Linux, or Windows. The owner
signals detected leftover processes and removes the directory. Nested runs share
the outer directory by default. With nonterminal stdin, each command gets
its own process group for cleanup. By default, a detected leak changes
exit status 0 to 1. Windows has no signals or process groups, so there
leftover processes end at once.

Options:
  --allow-leaked-processes     Warn on detected leaks and preserve the command exit status
  --base-dir <dir>             Start a separate run under this directory, even when nested
  --graceful-timeout-ms <ms>   Wait time between SIGTERM and SIGKILL (default: 2000).
                               On Windows, wait time after Ctrl+C
  -h, --help                   Show this help message
`;

function parseTimeoutMs(raw: string | undefined): number {
  if (raw === undefined) {
    throw new Error("--graceful-timeout-ms requires a non-negative integer value.");
  }

  const trimmed = raw.trim();
  const parsed = Math.trunc(Number(trimmed));

  if (!Number.isFinite(parsed) || parsed < 0 || String(parsed) !== trimmed) {
    throw new Error(`Invalid --graceful-timeout-ms value: ${raw}`);
  }

  return parsed;
}

function parseArgs(argv: readonly string[]): ParsedCliArgs {
  let allowLeakedProcesses = false;
  let baseDir: string | undefined;
  let gracefulTimeoutMs = DEFAULT_GRACEFUL_TIMEOUT_MS;
  let help = false;
  let commandIndex = argv.length;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === undefined) {
      break;
    }

    if (arg === "--") {
      commandIndex = index + 1;
      break;
    }

    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }

    if (arg === "--allow-leaked-processes") {
      allowLeakedProcesses = true;
      continue;
    }

    if (arg === "--base-dir") {
      const value = argv[index + 1];

      if (value === undefined) {
        throw new Error("--base-dir requires a directory path.");
      }

      baseDir = value;
      index += 1;
      continue;
    }

    if (arg.startsWith("--base-dir=")) {
      baseDir = arg.slice("--base-dir=".length);
      continue;
    }

    if (arg === "--graceful-timeout-ms") {
      gracefulTimeoutMs = parseTimeoutMs(argv[index + 1]);
      index += 1;
      continue;
    }

    if (arg.startsWith("--graceful-timeout-ms=")) {
      gracefulTimeoutMs = parseTimeoutMs(arg.slice("--graceful-timeout-ms=".length));
      continue;
    }

    if (arg.startsWith("-")) {
      throw new Error(`Unknown mts-test-run option: ${arg}`);
    }

    commandIndex = index;
    break;
  }

  return {
    allowLeakedProcesses,
    baseDir,
    command: argv[commandIndex],
    commandArgs: argv.slice(commandIndex + 1),
    gracefulTimeoutMs,
    help
  };
}

function readProcessEnv(): NodeJS.ProcessEnv {
  // oxlint-disable-next-line node/no-process-env -- Forward the caller's full environment with per-run TMPDIR overrides.
  return process.env;
}

function writeToStderr(text: string): Promise<void> {
  // A piped stderr is written asynchronously, so exiting right after `write` can cut the text short.
  return new Promise((resolve) => {
    process.stderr.write(text, () => {
      resolve();
    });
  });
}

/**
 * Clean up a run whose owner died. The reaper started by `startRun` invokes this as `--reap <run
 * directory> <graceful timeout> [process group]`.
 */
async function reap(args: readonly string[]): Promise<number> {
  const [runDir, gracefulTimeout, processGroup] = args;

  if (runDir === undefined || !isRunDirPath(runDir)) {
    return 2;
  }

  await cleanupRun(
    runDir,
    parseTimeoutMs(gracefulTimeout),
    processGroup === undefined ? undefined : Number(processGroup)
  );

  return 0;
}

function parsePid(value: string | undefined): number | undefined {
  const pid = Number(value);

  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * Wait for a run's owner on Windows, where no shell script can. Standard input carries what
 * `REAPER_SCRIPT` reads: `done`, or the process ID of the run's command.
 */
async function reapAfterOwner(args: readonly string[]): Promise<number> {
  const [runDir, gracefulTimeout, ownerPid] = args;
  let processGroup: string | undefined;

  const owner = parsePid(ownerPid);

  if (runDir === undefined || gracefulTimeout === undefined || owner === undefined) {
    return 2;
  }

  for await (const line of createInterface({ input: process.stdin })) {
    if (line === "done") {
      return 0;
    }

    processGroup = line;
  }

  await new Promise<void>((resolve) => {
    const poll = setInterval(() => {
      if (!isPidAlive(owner)) {
        clearInterval(poll);
        resolve();
      }
    }, OWNER_POLL_INTERVAL_MS);
  });

  return await reap([
    runDir,
    gracefulTimeout,
    ...(processGroup === undefined ? [] : [processGroup])
  ]);
}

function startCommand(
  command: string,
  args: readonly string[],
  runDir: string,
  ownGroup: boolean
): ChildProcess {
  // Windows starts commands such as `vp` from a script, which `node:child_process` cannot.
  return spawn(command, [...args], {
    detached: ownGroup && !isWindows,
    env: { ...readProcessEnv(), ...runEnvironment(runDir) },
    stdio: "inherit"
  });
}

async function runCommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv);

  if (parsed.help) {
    process.stdout.write(HELP_TEXT);

    return 0;
  }

  if (parsed.command === undefined) {
    process.stderr.write("mts-test-run: missing command.\n\n");
    process.stderr.write(HELP_TEXT);

    return 2;
  }

  // Inside an outer run, share its directory and leave run-directory cleanup to the outer owner.
  const inheritedDir = parsed.baseDir === undefined ? readInheritedRunDir() : undefined;

  const ownRun =
    inheritedDir === undefined
      ? startRun({
          baseDir: parsed.baseDir,
          gracefulTimeoutMs: parsed.gracefulTimeoutMs,
          reapEntry: import.meta.filename
        })
      : undefined;

  const runDir = ownRun?.dir ?? inheritedDir ?? "";
  let exitCode = 1;
  let leakedProcesses: DiscoveredProcess[] = [];

  try {
    if (ownRun !== undefined) {
      await sweepAbandonedRuns(ownRun.baseDir, parsed.gracefulTimeoutMs);
    }

    // Its own process group lets the run find leaked processes whose environment `ps` cannot read.
    // An interactive run stays in the terminal's foreground group so watch modes can read keys.
    // Windows finds a command's processes by parent, so there every command counts as a group.
    const ownGroup = isWindows || !isatty(0);
    const startedAt = Date.now();
    const child = startCommand(parsed.command, parsed.commandArgs, runDir, ownGroup);

    const commandGroup = ownGroup ? child.pid : undefined;

    if (commandGroup !== undefined) {
      ownRun?.setProcessGroup(commandGroup);
    }

    const signalChild = (signal: NodeJS.Signals): void => {
      // Windows can give an exited command's ID to another program. Cleanup finds what it left.
      if (isWindows && (child.exitCode !== null || child.signalCode !== null)) {
        return;
      }

      if (commandGroup !== undefined) {
        try {
          signalProcessGroup(commandGroup, signal);

          return;
        } catch {
          // If group signalling fails, try the child directly.
        }
      }

      child.kill(signal);
    };

    let forwardedSignal: NodeJS.Signals | undefined;
    let escalationTimer: ReturnType<typeof setTimeout> | undefined;

    const handleSignal = (signal: NodeJS.Signals): void => {
      if (forwardedSignal !== undefined) {
        signalChild("SIGKILL");

        return;
      }

      forwardedSignal = signal;

      // Ctrl+C already reached the whole console on Windows, where a signal would end it at once.
      if (!isWindows) {
        signalChild(signal);
      }

      escalationTimer = setTimeout(() => {
        signalChild("SIGKILL");
      }, parsed.gracefulTimeoutMs);
      escalationTimer.unref();
    };

    // The signal handlers stay installed. A signal during teardown is forwarded to whatever is left
    // of the group, and this process still finishes the cleanup before exiting.
    process.on("SIGINT", () => {
      handleSignal("SIGINT");
    });
    process.on("SIGTERM", () => {
      handleSignal("SIGTERM");
    });

    try {
      exitCode = await new Promise<number>((resolve) => {
        child.once("error", (error) => {
          process.stderr.write(
            `mts-test-run: failed to start "${parsed.command}": ${error.message}\n`
          );
          resolve(127);
        });

        child.once("exit", (code, signal) => {
          resolve(signal === null ? (code ?? 1) : 128 + osConstants.signals[signal]);
        });
      });
    } finally {
      if (escalationTimer !== undefined) {
        clearTimeout(escalationTimer);
      }
    }

    if (ownRun === undefined && commandGroup !== undefined) {
      leakedProcesses = await reapProcessGroup(commandGroup, parsed.gracefulTimeoutMs, startedAt);
    }
  } finally {
    if (ownRun !== undefined) {
      leakedProcesses = await ownRun.finish();
    }

    if (leakedProcesses.length > 0) {
      const lines = leakedProcesses
        .map((proc) => `  - PID ${String(proc.pid)} (PGID ${String(proc.pgid)}): ${proc.command}`)
        .join("\n");

      await writeToStderr(
        `mts-test-run: detected ${String(leakedProcesses.length)} leaked process(es) from ${runDir}:\n${lines}\n`
      );

      if (!parsed.allowLeakedProcesses && exitCode === 0) {
        exitCode = 1;
      }
    }
  }

  return exitCode;
}

async function run(): Promise<number> {
  const argv = process.argv.slice(2);

  if (argv[0] === REAP_FLAG) {
    return await reap(argv.slice(1));
  }

  if (argv[0] === REAP_AFTER_OWNER_FLAG) {
    return await reapAfterOwner(argv.slice(1));
  }

  return await runCommand(argv);
}

run()
  .then((code) => {
    process.exit(code);
  })
  .catch((cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause);
    process.stderr.write(`mts-test-run: ${message}\n`);
    process.exit(2);
  });
