#!/usr/bin/env node
import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { isatty } from "node:tty";

import { reapProcessGroup } from "../process-group.ts";
import type { ProcessGroupMember } from "../process-group.ts";
import { provisionRunTempDir, sweepAbandonedRunDirs } from "../testing/run-temp-dir.ts";

interface ParsedCliArgs {
  readonly allowLeakedProcesses: boolean;
  readonly baseDir: string | undefined;
  readonly command: string | undefined;
  readonly commandArgs: readonly string[];
  readonly gracefulTimeoutMs: number;
  readonly help: boolean;
}

const DEFAULT_GRACEFUL_TIMEOUT_MS = 2000;

const HELP_TEXT = `Usage: mts-test-run [options] [--] <command> [args...]

Run a test command with an isolated per-run TMPDIR, reap lingering child
processes on exit, and remove the run directory. When stdin is not a terminal,
the command also runs in its own process group, and anything left in that group
after it exits is reaped too.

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

async function run(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));

  if (parsed.help) {
    process.stdout.write(HELP_TEXT);

    return 0;
  }

  if (parsed.command === undefined) {
    process.stderr.write("mts-test-run: missing command.\n\n");
    process.stderr.write(HELP_TEXT);

    return 2;
  }

  const runTempDir = provisionRunTempDir({
    baseDir: parsed.baseDir,
    failOnLeakedProcesses: false,
    gracefulTimeoutMs: parsed.gracefulTimeoutMs,
    sweepAbandoned: false
  });

  let exitCode = 1;
  let groupLeaks: ProcessGroupMember[] = [];

  try {
    if (runTempDir.owned) {
      await sweepAbandonedRunDirs(runTempDir.baseDir, {
        excludeRunDir: runTempDir.dir,
        gracefulTimeoutMs: parsed.gracefulTimeoutMs
      });
    }

    // Its own process group lets the run find leaked processes whose environment `ps` cannot read.
    // An interactive run stays in the terminal's foreground group so watch modes can read keys.
    const ownGroup = process.platform !== "win32" && !isatty(0);

    const child = spawn(parsed.command, [...parsed.commandArgs], {
      detached: ownGroup,
      env: { ...readProcessEnv(), ...runTempDir.env },
      stdio: "inherit"
    });

    const signalChild = (signal: NodeJS.Signals): void => {
      if (ownGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);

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

    const onSigint = (): void => {
      handleSignal("SIGINT");
    };

    const onSigterm = (): void => {
      handleSignal("SIGTERM");
    };

    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);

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

    // The signal handlers stay installed. A signal during teardown is forwarded to whatever is left
    // of the group, and this process still reaps it and removes the run directory before exiting.

    if (ownGroup && child.pid !== undefined) {
      groupLeaks = await reapProcessGroup(child.pid, parsed.gracefulTimeoutMs);
    }
  } finally {
    const cleanupResult = await runTempDir.cleanup();
    const leakedByPid = new Map<number, ProcessGroupMember>();

    for (const proc of [...groupLeaks, ...cleanupResult.leakedProcesses]) {
      if (!leakedByPid.has(proc.pid)) {
        leakedByPid.set(proc.pid, proc);
      }
    }

    const leakedProcesses = [...leakedByPid.values()];

    if (leakedProcesses.length > 0) {
      const lines = leakedProcesses
        .map((proc) => `  - PID ${String(proc.pid)} (PGID ${String(proc.pgid)}): ${proc.command}`)
        .join("\n");

      process.stderr.write(
        `mts-test-run: reaped ${String(leakedProcesses.length)} leaked process(es) from ${runTempDir.dir}:\n${lines}\n`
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
