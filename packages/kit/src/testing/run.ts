import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync
} from "node:fs";
import { Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { waitUntil } from "../internal.ts";
import {
  isPidAlive,
  isWindows,
  listWindowsProcesses,
  readLinuxCommandLine,
  reapProcessGroup,
  reapWindowsDescendants
} from "../process-group.ts";
import type { DiscoveredProcess } from "../process-group.ts";
import { removeDirWithRetry } from "../temp.ts";

export const MONKE_TEST_RUN_DIR_ENV = "MONKE_TEST_RUN_DIR";
export const DEFAULT_GRACEFUL_TIMEOUT_MS = 2000;

const SPOTLIGHT_NEVER_INDEX_FILE = ".metadata_never_index";
const DEFAULT_BASE_SUBDIR = "mts-tr";
const KILL_WAIT_MS = 500;
const POLL_INTERVAL_MS = 25;
const PS_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const ARGS_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_REAP_PASSES = 3;

// macOS `sockaddr_un.sun_path` caps Unix domain socket paths at 104 bytes (103 usable plus NUL).
// Reserve 18 bytes for `/<pid>-<8hex>` and 40 bytes for nested sockets, such as Convex or Playwright IPC.
const DARWIN_MAX_BASE_DIR_BYTES = 45;

/** A run directory is named `<owner pid>-<random hex>`, so its name alone says who owns it. */
const RUN_DIR_NAME_PATTERN = /^(?<ownerPid>\d+)-[0-9a-f]{8}$/u;
const PS_LINE_PATTERN = /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<pgid>\d+)\s+(?<rest>[\s\S]*)$/u;
const PS_ARGS_LINE_PATTERN = /^\s*(?<pid>\d+)\s+(?<command>[\s\S]*)$/u;
const LINUX_ENV_PATH_KEYS = new Set([MONKE_TEST_RUN_DIR_ENV, "HOME", "TEMP", "TMP", "TMPDIR"]);

// Keep `ps` clean of MONKE_TEST_RUN_DIR and TMPDIR so the scanner process never matches itself.
const SANITIZED_PS_ENV = { PATH: "/bin:/usr/bin" };

/**
 * Waits on its standard input. `done` means the owner cleaned up itself. End of input without it
 * means the owner is gone or going, so once the owner has exited the reaper runs the cleanup in its
 * place. Any other line names the process group of the run's command.
 *
 * Arguments: runtime, reap entry, run directory, graceful timeout, owner PID.
 */
const REAPER_SCRIPT = `
group=
while IFS= read -r line; do
  case "$line" in
    done) exit 0 ;;
    *) group=$line ;;
  esac
done
while kill -0 "$5" 2>/dev/null; do
  grep -q "^State:.Z" "/proc/$5/status" 2>/dev/null && break
  sleep 0.2
done
exec "$1" "$2" --reap "$3" "$4" $group
`;

/** Temporary directory variables. `os.tmpdir()` reads `TEMP` and `TMP` on Windows. */
export const TEMP_DIR_VARIABLES = isWindows ? ["TMPDIR", "TEMP", "TMP"] : ["TMPDIR"];

export function runEnvironment(dir: string): NodeJS.ProcessEnv {
  return {
    [MONKE_TEST_RUN_DIR_ENV]: dir,
    ...Object.fromEntries(TEMP_DIR_VARIABLES.map((name) => [name, dir]))
  };
}

/** Tells the `mts-test-run` entry to clean up a run whose owner died. */
export const REAP_FLAG = "--reap";

/**
 * Tells the `mts-test-run` entry to wait for the owner before reaping, like {@link REAPER_SCRIPT}
 * on Unix.
 */
export const REAP_AFTER_OWNER_FLAG = "--reap-after-owner";

export interface StartRunOptions {
  /** Parent directory for run directories. Defaults to a short cache or temp path. */
  readonly baseDir?: string;
  /**
   * Milliseconds between `SIGTERM` and `SIGKILL` when reaping leftover processes. Ignored on
   * Windows.
   */
  readonly gracefulTimeoutMs?: number;
  /** The `mts-test-run` entry, which handles `--reap` and `--reap-after-owner`. */
  readonly reapEntry: string;
}

export interface Run {
  readonly baseDir: string;
  readonly dir: string;
  /** Stop detected leftover processes, remove the directory, and return the detected processes. */
  readonly finish: () => Promise<DiscoveredProcess[]>;
  /** Name the command's process group, or its PID on Windows, so cleanup also reaps its leftovers. */
  readonly setProcessGroup: (pgid: number) => void;
}

interface ProcessIdentityEntry {
  readonly pgid: number;
  readonly pid: number;
  readonly ppid: number;
}

interface DarwinProcessEntry extends ProcessIdentityEntry {
  readonly rawCommandWithEnv: string;
}

interface LinuxProcessEntry extends ProcessIdentityEntry {
  readonly environ: string;
}

interface ProtectedProcessScope {
  readonly excludedPids: Set<number>;
  readonly protectedPgids: Set<number>;
}

interface ProcessScanResult {
  readonly matched: DiscoveredProcess[];
  readonly protectedPgids: Set<number>;
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}

function stripTrailingSlashes(dirPath: string): string {
  const normalized = dirPath.replace(/\/+$/u, "");

  return normalized.length === 0 ? dirPath : normalized;
}

function getCurrentUid(): number | undefined {
  return process.getuid?.();
}

function getXdgCacheHome(): string | undefined {
  // oxlint-disable-next-line node/no-process-env -- Resolve XDG cache directory for per-run temp dir placement.
  return process.env.XDG_CACHE_HOME;
}

function ensureNoSpotlightIndex(baseDir: string): void {
  if (process.platform !== "darwin") {
    return;
  }

  const markerPath = path.join(baseDir, SPOTLIGHT_NEVER_INDEX_FILE);

  try {
    const fd = openSync(markerPath, "a");
    closeSync(fd);
  } catch {
    // Best-effort Spotlight opt-out.
  }
}

function tryPrepareBaseDir(candidate: string): string | undefined {
  try {
    mkdirSync(candidate, { mode: 0o700, recursive: true });
    const resolved = realpathSync.native(candidate);
    ensureNoSpotlightIndex(resolved);

    return resolved;
  } catch {
    return undefined;
  }
}

function fitsBaseDirLimit(dirPath: string): boolean {
  return (
    process.platform !== "darwin" ||
    Buffer.byteLength(dirPath, "utf-8") <= DARWIN_MAX_BASE_DIR_BYTES
  );
}

function resolveDefaultBaseDir(): string {
  const cacheRoot = getXdgCacheHome() || path.join(homedir(), ".cache");
  const preferredCandidate = path.join(cacheRoot, DEFAULT_BASE_SUBDIR);

  // Skip a preferred path that is already too long, so falling back leaves nothing behind in it.
  const preparedPreferred = fitsBaseDirLimit(preferredCandidate)
    ? tryPrepareBaseDir(preferredCandidate)
    : undefined;

  if (preparedPreferred !== undefined && fitsBaseDirLimit(preparedPreferred)) {
    return preparedPreferred;
  }

  const uid = getCurrentUid();
  const fallbackRoot = process.platform === "darwin" ? "/tmp" : tmpdir();

  const fallbackName =
    uid === undefined ? DEFAULT_BASE_SUBDIR : `${DEFAULT_BASE_SUBDIR}-${String(uid)}`;

  const fallbackCandidate = path.join(fallbackRoot, fallbackName);
  const preparedFallback = tryPrepareBaseDir(fallbackCandidate);

  if (preparedFallback !== undefined) {
    return preparedFallback;
  }

  if (preparedPreferred !== undefined) {
    return preparedPreferred;
  }

  mkdirSync(fallbackCandidate, { mode: 0o700, recursive: true });

  return realpathSync.native(fallbackCandidate);
}

function resolveBaseDir(explicitBaseDir?: string): string {
  if (explicitBaseDir !== undefined) {
    mkdirSync(explicitBaseDir, { mode: 0o700, recursive: true });
    const resolved = realpathSync.native(explicitBaseDir);
    ensureNoSpotlightIndex(resolved);

    return resolved;
  }

  return resolveDefaultBaseDir();
}

function collectProtectedPidsAndPgids(
  entries: readonly ProcessIdentityEntry[]
): ProtectedProcessScope {
  const ppidByPid = new Map<number, number>();
  const pgidByPid = new Map<number, number>();

  for (const entry of entries) {
    ppidByPid.set(entry.pid, entry.ppid);
    pgidByPid.set(entry.pid, entry.pgid);
  }

  const excludedPids = new Set<number>([process.pid]);
  let ancestor = ppidByPid.get(process.pid) ?? process.ppid;

  while (ancestor > 1 && !excludedPids.has(ancestor)) {
    excludedPids.add(ancestor);
    ancestor = ppidByPid.get(ancestor) ?? 0;
  }

  const protectedPgids = new Set<number>();

  for (const pid of excludedPids) {
    const pgid = pgidByPid.get(pid);

    if (pgid !== undefined && pgid > 1) {
      protectedPgids.add(pgid);
    }
  }

  return { excludedPids, protectedPgids };
}

function fetchSafeDarwinArgs(pids: readonly number[]): Map<number, string> {
  const argsByPid = new Map<number, string>();

  if (pids.length === 0) {
    return argsByPid;
  }

  try {
    const output = execFileSync(
      "ps",
      ["-ww", "-o", "pid=,args=", "-p", pids.map(String).join(",")],
      {
        encoding: "utf-8",
        env: SANITIZED_PS_ENV,
        maxBuffer: ARGS_MAX_BUFFER_BYTES,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000
      }
    );

    for (const line of output.split("\n")) {
      const groups = PS_ARGS_LINE_PATTERN.exec(line)?.groups;

      if (!groups) {
        continue;
      }

      const command = (groups.command ?? "").trim();

      if (command.length > 0) {
        argsByPid.set(Number(groups.pid), command);
      }
    }
  } catch {
    // Processes may exit between scan and args lookup.
  }

  return argsByPid;
}

function scanDarwinProcesses(runDir: string): ProcessScanResult {
  const uid = getCurrentUid();

  if (uid === undefined) {
    return { matched: [], protectedPgids: new Set() };
  }

  let output: string;

  try {
    output = execFileSync(
      "ps",
      ["-u", String(uid), "-E", "-ww", "-o", "pid=,ppid=,pgid=,command="],
      {
        encoding: "utf-8",
        env: SANITIZED_PS_ENV,
        maxBuffer: PS_MAX_BUFFER_BYTES,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10_000
      }
    );
  } catch {
    return { matched: [], protectedPgids: new Set() };
  }

  const entries: DarwinProcessEntry[] = [];

  for (const line of output.split("\n")) {
    const groups = PS_LINE_PATTERN.exec(line)?.groups;

    if (!groups) {
      continue;
    }

    entries.push({
      pgid: Number(groups.pgid),
      pid: Number(groups.pid),
      ppid: Number(groups.ppid),
      rawCommandWithEnv: groups.rest ?? ""
    });
  }

  const { excludedPids, protectedPgids } = collectProtectedPidsAndPgids(entries);

  const matcher = new RegExp(
    String.raw`(?:^|\s)(?:${MONKE_TEST_RUN_DIR_ENV}|TMPDIR|TEMP|TMP|HOME)=${escapeRegExp(runDir)}\/?(?=\s|$)`,
    "u"
  );

  const matchedEntries = entries.filter(
    (entry) => !excludedPids.has(entry.pid) && matcher.test(entry.rawCommandWithEnv)
  );

  const safeArgsByPid = fetchSafeDarwinArgs(matchedEntries.map((entry) => entry.pid));

  return {
    matched: matchedEntries.map((entry) => ({
      command: safeArgsByPid.get(entry.pid) ?? "(exited)",
      pgid: entry.pgid,
      pid: entry.pid,
      ppid: entry.ppid
    })),
    protectedPgids
  };
}

function readLinuxProcEntry(name: string, uid: number | undefined): LinuxProcessEntry | undefined {
  if (!/^\d+$/u.test(name)) {
    return undefined;
  }

  const procDir = `/proc/${name}`;

  try {
    if (uid !== undefined && statSync(procDir).uid !== uid) {
      return undefined;
    }

    const statText = readFileSync(`${procDir}/stat`, "utf-8");
    const [, ppid, pgid] = statText.slice(statText.lastIndexOf(")") + 2).split(" ");
    const environ = readFileSync(`${procDir}/environ`, "utf-8");

    return { environ, pgid: Number(pgid), pid: Number(name), ppid: Number(ppid) };
  } catch {
    return undefined;
  }
}

function linuxEnvironMatches(environ: string, runDir: string): boolean {
  for (const pair of environ.split("\0")) {
    const eqIndex = pair.indexOf("=");

    if (eqIndex <= 0) {
      continue;
    }

    const key = pair.slice(0, eqIndex);
    const value = pair.slice(eqIndex + 1);

    if (LINUX_ENV_PATH_KEYS.has(key) && stripTrailingSlashes(value) === runDir) {
      return true;
    }
  }

  return false;
}

function scanLinuxProcesses(runDir: string): ProcessScanResult {
  const uid = getCurrentUid();
  let procEntries: string[];

  try {
    procEntries = readdirSync("/proc");
  } catch {
    return { matched: [], protectedPgids: new Set() };
  }

  const candidates: LinuxProcessEntry[] = [];

  for (const name of procEntries) {
    const entry = readLinuxProcEntry(name, uid);

    if (entry !== undefined) {
      candidates.push(entry);
    }
  }

  const { excludedPids, protectedPgids } = collectProtectedPidsAndPgids(candidates);

  const matched = candidates
    .filter(
      (candidate) =>
        !excludedPids.has(candidate.pid) && linuxEnvironMatches(candidate.environ, runDir)
    )
    .map((candidate) => ({
      command: readLinuxCommandLine(candidate.pid) || "(exited)",
      pgid: candidate.pgid,
      pid: candidate.pid,
      ppid: candidate.ppid
    }));

  return { matched, protectedPgids };
}

/**
 * Find live processes owned by the current user whose environment points at `runDir`, excluding the
 * calling process and its ancestors.
 */
function scanProcessesForRunDir(runDir: string): ProcessScanResult {
  if (process.platform === "darwin") {
    return scanDarwinProcesses(runDir);
  }

  if (process.platform === "linux") {
    return scanLinuxProcesses(runDir);
  }

  return { matched: [], protectedPgids: new Set() };
}

function signalMatchedProcesses(
  processes: readonly DiscoveredProcess[],
  protectedPgids: ReadonlySet<number>,
  signal: NodeJS.Signals
): void {
  const signaledPgids = new Set<number>();

  for (const proc of processes) {
    if (
      proc.pgid === proc.pid &&
      proc.pgid > 1 &&
      !protectedPgids.has(proc.pgid) &&
      !signaledPgids.has(proc.pgid)
    ) {
      signaledPgids.add(proc.pgid);

      try {
        process.kill(-proc.pgid, signal);
      } catch {
        // Process group may already be gone.
      }
    }

    try {
      process.kill(proc.pid, signal);
    } catch {
      // Process may already be gone.
    }
  }
}

async function reapRunProcessesPass(
  runDir: string,
  gracefulTimeoutMs: number,
  pass: number,
  reapedByPid: Map<number, DiscoveredProcess>
): Promise<void> {
  if (pass >= MAX_REAP_PASSES) {
    return;
  }

  const { matched, protectedPgids } = scanProcessesForRunDir(runDir);

  if (matched.length === 0) {
    return;
  }

  for (const proc of matched) {
    if (!reapedByPid.has(proc.pid)) {
      reapedByPid.set(proc.pid, proc);
    }
  }

  signalMatchedProcesses(matched, protectedPgids, "SIGTERM");

  await waitUntil(
    () => matched.every((proc) => !isPidAlive(proc.pid)),
    Date.now() + Math.max(0, gracefulTimeoutMs),
    POLL_INTERVAL_MS
  );

  const survivors = matched.filter((proc) => isPidAlive(proc.pid));

  if (survivors.length > 0) {
    signalMatchedProcesses(survivors, protectedPgids, "SIGKILL");

    await waitUntil(
      () => survivors.every((proc) => !isPidAlive(proc.pid)),
      Date.now() + KILL_WAIT_MS,
      POLL_INTERVAL_MS
    );
  }

  await reapRunProcessesPass(runDir, gracefulTimeoutMs, pass + 1, reapedByPid);
}

async function reapRunProcesses(
  runDir: string,
  gracefulTimeoutMs: number
): Promise<DiscoveredProcess[]> {
  const reapedByPid = new Map<number, DiscoveredProcess>();
  await reapRunProcessesPass(runDir, gracefulTimeoutMs, 0, reapedByPid);

  return [...reapedByPid.values()];
}

/** Whether `dirPath` is named like a run directory. */
export function isRunDirPath(dirPath: string): boolean {
  return RUN_DIR_NAME_PATTERN.test(path.basename(dirPath));
}

function isReaper(command: string): boolean {
  return [REAP_FLAG, REAP_AFTER_OWNER_FLAG].some((flag) => command.includes(` ${flag} `));
}

/** The directories of the runs this process owns and has not started to clean up. */
const ownedRunDirs = new Set<string>();

/** When the earliest run whose leftovers await the last overlapping one began, in nanoseconds. */
let deferredSince: bigint | undefined;

/**
 * Windows hides other processes' environments, so a run's leftovers are the descendants of its
 * owner and its command.
 */
async function reapWindowsRun(
  runDir: string,
  processGroup: number | undefined
): Promise<DiscoveredProcess[]> {
  const ownerPid = RUN_DIR_NAME_PATTERN.exec(path.basename(runDir))?.groups?.ownerPid;
  const started = statSync(runDir, { bigint: true, throwIfNoEntry: false })?.birthtimeNs;

  // Without its directory, nothing says when the run began, or which processes predate it.
  if (started === undefined) {
    return [];
  }

  const isOwn = Number(ownerPid) === process.pid;

  const since =
    isOwn && deferredSince !== undefined && deferredSince < started ? deferredSince : started;

  // This process's children could belong to any run it still owns. The last one to finish ends them.
  const isDeferred = isOwn && ownedRunDirs.size > 0;

  if (isOwn) {
    deferredSince = isDeferred ? since : undefined;
  }

  return await reapWindowsDescendants({
    ignored: isReaper,
    pids: [isDeferred ? undefined : ownerPid, processGroup].flatMap((pid) =>
      pid === undefined ? [] : [Number(pid)]
    ),
    since
  });
}

/**
 * Stop processes left by the run, then remove the directory. On Unix this checks the command's
 * process group and process environments. On Windows it checks descendants of the owner and
 * command. The result lists detected processes even if their exit could not be confirmed. Multiple
 * processes can safely clean up the same run.
 */
export async function cleanupRun(
  runDir: string,
  gracefulTimeoutMs: number,
  processGroup?: number
): Promise<DiscoveredProcess[]> {
  if (isWindows) {
    const leaks = await reapWindowsRun(runDir, processGroup);
    await removeDirWithRetry(runDir);

    return leaks;
  }

  const groupLeaks =
    processGroup === undefined ? [] : await reapProcessGroup(processGroup, gracefulTimeoutMs, 0);

  const environmentLeaks = await reapRunProcesses(runDir, gracefulTimeoutMs);

  // Remove the directory last, so a writer that is still shutting down cannot recreate files in it.
  await removeDirWithRetry(runDir);

  const leaksByPid = new Map<number, DiscoveredProcess>();

  for (const proc of [...groupLeaks, ...environmentLeaks]) {
    if (!leaksByPid.has(proc.pid)) {
      leaksByPid.set(proc.pid, proc);
    }
  }

  return [...leaksByPid.values()];
}

/** Recover abandoned run directories when the reaper could not finish, such as after a reboot. */
export async function sweepAbandonedRuns(
  baseDir: string,
  gracefulTimeoutMs: number
): Promise<string[]> {
  let entries: string[];

  try {
    entries = readdirSync(baseDir);
  } catch {
    return [];
  }

  const abandoned = entries.filter((entry) => {
    const ownerPid = RUN_DIR_NAME_PATTERN.exec(entry)?.groups?.ownerPid;

    return ownerPid !== undefined && !isPidAlive(Number(ownerPid));
  });

  // Only a run's reaper knows its command on Windows, so skip runs whose reaper is still running.
  const reapers =
    isWindows && abandoned.length > 0
      ? listWindowsProcesses().filter(({ command }) => isReaper(command))
      : [];

  const unattended = abandoned.filter(
    (entry) => !reapers.some(({ command }) => command.includes(entry))
  );

  return await Promise.all(
    unattended.map(async (entry) => {
      const runDir = path.join(baseDir, entry);
      await cleanupRun(runDir, gracefulTimeoutMs);

      return runDir;
    })
  );
}

/** The run directory an outer runner, such as `mts-test-run`, already provisioned, if any. */
export function readInheritedRunDir(): string | undefined {
  // oxlint-disable-next-line node/no-process-env -- Detect the run directory an outer test runner provisioned.
  const inherited = process.env.MONKE_TEST_RUN_DIR;

  if (inherited === undefined) {
    return undefined;
  }

  try {
    return realpathSync.native(inherited);
  } catch {
    return undefined;
  }
}

/**
 * This process's environment without the run variables, so no run's cleanup counts a reaper among
 * its leftover processes.
 */
function readEnvOutsideAnyRun(): NodeJS.ProcessEnv {
  // oxlint-disable-next-line node/no-process-env -- The reaper inherits the caller's environment, minus the run variables.
  const { MONKE_TEST_RUN_DIR: _runDir, TMPDIR: _tmpdir, ...env } = process.env;

  return env;
}

/**
 * Start a separate reaper so cleanup can continue if the owner dies. The reaper and its pipe must
 * let the owner exit on its own.
 */
function startReaper(
  runDir: string,
  gracefulTimeoutMs: number,
  reapEntry: string
): (line: string, onFlushed?: () => void) => void {
  const reapArguments = [reapEntry, runDir, String(gracefulTimeoutMs), String(process.pid)];

  const [command, args] = isWindows
    ? [process.execPath, [reapEntry, REAP_AFTER_OWNER_FLAG, ...reapArguments.slice(1)]]
    : ["/bin/sh", ["-c", REAPER_SCRIPT, "mts-reaper", process.execPath, ...reapArguments]];

  const reaper = spawn(command, args, {
    detached: true,
    env: readEnvOutsideAnyRun(),
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true
  });

  const { stdin } = reaper;
  let failed = false;

  const ignoreFailure = (): void => {
    // Without a reaper, a later run's sweep cleans up after a killed owner instead.
    failed = true;
  };

  reaper.on("error", ignoreFailure);
  stdin.on("error", ignoreFailure);
  reaper.unref();

  if (stdin instanceof Socket) {
    stdin.unref();
  }

  return (line, onFlushed) => {
    if (failed || !stdin.writable) {
      onFlushed?.();

      return;
    }

    stdin.write(`${line}\n`, () => {
      onFlushed?.();
    });
  };
}

/**
 * Create a run directory this process owns and start its reaper. Callers apply
 * `runEnvironment(dir)` for themselves or for the command they run.
 */
export function startRun(options: StartRunOptions): Run {
  const { gracefulTimeoutMs = DEFAULT_GRACEFUL_TIMEOUT_MS, reapEntry } = options;
  const baseDir = resolveBaseDir(options.baseDir);
  const rawRunDir = path.join(baseDir, `${String(process.pid)}-${randomBytes(4).toString("hex")}`);

  mkdirSync(rawRunDir, { mode: 0o700 });
  const dir = realpathSync.native(rawRunDir);
  ownedRunDirs.add(dir);
  const tellReaper = startReaper(dir, gracefulTimeoutMs, reapEntry);

  let processGroup: number | undefined;
  let finished: Promise<DiscoveredProcess[]> | undefined;

  return {
    baseDir,
    dir,
    finish: () => {
      finished ??= (async (): Promise<DiscoveredProcess[]> => {
        ownedRunDirs.delete(dir);
        const leaks = await cleanupRun(dir, gracefulTimeoutMs, processGroup);

        await new Promise<void>((resolve) => {
          tellReaper("done", resolve);
        });

        return leaks;
      })();

      return finished;
    },
    setProcessGroup: (pgid) => {
      processGroup = pgid;
      tellReaper(String(pgid));
    }
  };
}
