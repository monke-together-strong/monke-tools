#!/usr/bin/env node
import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { isatty } from "node:tty";

import { reapProcessGroup } from "../process-group.ts";
import {
  cleanupRun,
  DEFAULT_GRACEFUL_TIMEOUT_MS,
  isRunDirPath,
  MONKE_TEST_RUN_DIR_ENV,
  readInheritedRunDir,
  startRun,
  sweepAbandonedRuns
} from "../testing/run.ts";
import type { DiscoveredProcess } from "../testing/run.ts";

interface ParsedCliArgs {
  readonly allowLeakedProcesses: boolean;
  readonly baseDir: string | undefined;
  readonly command: string | undefined;
  readonly commandArgs: readonly string[];
  readonly gracefulTimeoutMs: number;
  readonly help: boolean;
}

const REAP_FLAG = "--reap";

const HELP_TEXT = `Usage: mts-test-run [options] [--] <command> [args...]

Run a test command with an isolated per-run TMPDIR. When the command exits,
stop every process still tied to the run and remove the run directory. The same
cleanup runs if mts-test-run itself is killed. When stdin is not a terminal, the
command also runs in its own process group, and anything left in that group
after it exits is stopped too. macOS and Linux only.

Options:
  --allow-leaked-processes     Warn instead of exiting 1 when leaked processes are reaped
  --base-dir <dir>             Override parent directory for per-run temp directories
  --graceful-timeout-ms <ms>   Wait time between SIGTERM and SIGKILL (default: 2000)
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

function getSignalExitCode(signal: NodeJS.Signals): number {
  const signalNumber =
    Object.entries(osConstants.signals).find(([name]) => name === signal)?.[1] ?? 1;

  return 128 + signalNumber;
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

async function run(): Promise<number> {
  const argv = process.argv.slice(2);

  if (argv[0] === REAP_FLAG) {
    return await reap(argv.slice(1));
  }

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
    const ownGroup = !isatty(0);

    const child = spawn(parsed.command, [...parsed.commandArgs], {
      detached: ownGroup,
      env: { ...readProcessEnv(), [MONKE_TEST_RUN_DIR_ENV]: runDir, TMPDIR: runDir },
      stdio: "inherit"
    });

    const commandGroup = ownGroup ? child.pid : undefined;

    if (commandGroup !== undefined) {
      ownRun?.setProcessGroup(commandGroup);
    }

    const signalChild = (signal: NodeJS.Signals): void => {
      if (commandGroup !== undefined) {
        try {
          process.kill(-commandGroup, signal);

          return;
        } catch {
          // The group is gone; signal the child directly.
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
      signalChild(signal);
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
          if (code !== null) {
            resolve(code);

            return;
          }

          if (signal !== null) {
            resolve(getSignalExitCode(signal));

            return;
          }

          resolve(forwardedSignal ? getSignalExitCode(forwardedSignal) : 1);
        });
      });
    } finally {
      if (escalationTimer !== undefined) {
        clearTimeout(escalationTimer);
      }
    }

    if (ownRun === undefined && commandGroup !== undefined) {
      leakedProcesses = await reapProcessGroup(commandGroup, parsed.gracefulTimeoutMs);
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
        `mts-test-run: reaped ${String(leakedProcesses.length)} leaked process(es) from ${runDir}:\n${lines}\n`
      );

      if (!parsed.allowLeakedProcesses && exitCode === 0) {
        exitCode = 1;
      }
    }
  }

  return exitCode;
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
