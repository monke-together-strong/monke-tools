import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { getErrnoCode, isString, sleepSync, waitUntil } from "../internal.ts";
import { removeDirWithRetry, removeDirWithRetrySync } from "../temp.ts";

export const MONKE_TEST_RUN_DIR_ENV = "MONKE_TEST_RUN_DIR";
export const MONKE_TEST_RUN_TOKEN_ENV = "MONKE_TEST_RUN_TOKEN";

const OWNER_METADATA_FILE = ".mts-owner.json";
const SPOTLIGHT_NEVER_INDEX_FILE = ".metadata_never_index";
const DEFAULT_BASE_SUBDIR = "mts-tr";
const DEFAULT_GRACEFUL_TIMEOUT_MS = 2000;
const KILL_WAIT_MS = 500;
const POLL_INTERVAL_MS = 25;
const UNINITIALIZED_DIR_GRACE_MS = 10_000;
const PS_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const ARGS_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_REAP_PASSES = 3;

// macOS `sockaddr_un.sun_path` caps Unix domain socket paths at 104 bytes (103 usable + NUL).
// Reserve 18 bytes for `/<pid>-<8hex>` and 40 bytes for nested sockets (e.g. Convex/Playwright IPC).
const DARWIN_MAX_BASE_DIR_BYTES = 45;

const RUN_DIR_NAME_PATTERN = /^\d+-[0-9a-f]{8,}$/u;
const REAPING_PREFIX = ".reaping-";
const PS_LINE_PATTERN = /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<pgid>\d+)\s+(?<rest>[\s\S]*)$/u;
const PS_ARGS_LINE_PATTERN = /^\s*(?<pid>\d+)\s+(?<command>[\s\S]*)$/u;
const LINUX_ENV_PATH_KEYS = new Set([MONKE_TEST_RUN_DIR_ENV, "HOME", "TEMP", "TMP", "TMPDIR"]);

// Keep `ps` clean of MONKE_TEST_RUN_* / TMPDIR so the scanner process never matches itself.
const SANITIZED_PS_ENV = { PATH: "/bin:/usr/bin" };

export interface DiscoveredProcess {
  readonly command: string;
  readonly pgid: number;
  readonly pid: number;
  readonly ppid: number;
}

export interface FindProcessesForRunDirOptions {
  readonly excludePids?: ReadonlySet<number>;
  readonly token?: string;
}

export interface ProvisionRunTempDirOptions {
  /** Override the parent directory holding per-run temp dirs. */
  readonly baseDir?: string;
  /**
   * Throw `LeakedTestProcessesError` from `cleanup()` if leaked processes were reaped. Defaults to
   * `true`.
   */
  readonly failOnLeakedProcesses?: boolean;
  /**
   * Milliseconds to wait after `SIGTERM` before escalating leaked processes to `SIGKILL`. Defaults
   * to `2000`.
   */
  readonly gracefulTimeoutMs?: number;
  /** Sweep abandoned prior run directories from dead owners on startup. Defaults to `true`. */
  readonly sweepAbandoned?: boolean;
}

export interface RunTempDirCleanupResult {
  readonly leakedProcesses: readonly DiscoveredProcess[];
  readonly removed: boolean;
}

export interface RunTempDirEnv {
  readonly [MONKE_TEST_RUN_DIR_ENV]: string;
  readonly [MONKE_TEST_RUN_TOKEN_ENV]: string;
  readonly TEMP?: string;
  readonly TMP?: string;
  readonly TMPDIR: string;
}

export interface RunTempDirHandle extends AsyncDisposable, Disposable {
  readonly baseDir: string;
  readonly cleanup: () => Promise<RunTempDirCleanupResult>;
  readonly cleanupSync: () => RunTempDirCleanupResult;
  readonly dir: string;
  readonly env: RunTempDirEnv;
  readonly owned: boolean;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
  readonly [Symbol.dispose]: () => void;
  readonly token: string;
}

export interface SweepAbandonedRunDirsOptions {
  readonly excludeRunDir?: string;
  readonly gracefulTimeoutMs?: number;
  readonly uninitializedGraceMs?: number;
}

export interface SweepAbandonedRunDirsResult {
  readonly reapedProcesses: readonly DiscoveredProcess[];
  readonly removedDirs: readonly string[];
}

interface RunOwnerMetadata {
  readonly createdAt: string;
  readonly pid: number;
  readonly startTime: string | null;
  readonly token: string;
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

interface AbandonedCandidate {
  readonly claimedPath: string;
  readonly originalPath: string;
  readonly token: string | undefined;
}

interface InheritedRunEnv {
  readonly dir: string | undefined;
  readonly token: string | undefined;
}

interface EnvSnapshot {
  readonly MONKE_TEST_RUN_DIR: string | undefined;
  readonly MONKE_TEST_RUN_TOKEN: string | undefined;
  readonly TEMP: string | undefined;
  readonly TMP: string | undefined;
  readonly TMPDIR: string | undefined;
}

export class LeakedTestProcessesError extends Error {
  readonly leakedProcesses: readonly DiscoveredProcess[];
  readonly runDir: string;

  constructor(runDir: string, leakedProcesses: readonly DiscoveredProcess[]) {
    const summary = leakedProcesses
      .map((proc) => `  - PID ${String(proc.pid)} (PGID ${String(proc.pgid)}): ${proc.command}`)
      .join("\n");

    super(
      `Test run left ${String(leakedProcesses.length)} leaked process(es) targeting ${runDir} (reaped):\n${summary}`
    );
    this.name = "LeakedTestProcessesError";
    this.runDir = runDir;
    this.leakedProcesses = leakedProcesses;
  }
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}

function stripTrailingSlashes(dirPath: string): string {
  const normalized = dirPath.replace(/\/+$/u, "");

  return normalized.length === 0 ? dirPath : normalized;
}

function parsePositiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || value.length === 0) {
    return undefined;
  }

  const parsed = Math.trunc(Number(value));

  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function getCurrentUid(): number | undefined {
  return process.getuid?.();
}

function getXdgCacheHome(): string | undefined {
  // oxlint-disable-next-line node/no-process-env -- Resolve XDG cache directory for per-run temp dir placement.
  return process.env.XDG_CACHE_HOME;
}

function readInheritedRunEnv(): InheritedRunEnv {
  // oxlint-disable-next-line node/no-process-env -- Detect inherited run ownership markers from an outer test runner.
  return { dir: process.env.MONKE_TEST_RUN_DIR, token: process.env.MONKE_TEST_RUN_TOKEN };
}

function captureEnvSnapshot(): EnvSnapshot {
  // oxlint-disable-next-line node/no-process-env -- Save TMPDIR and run markers so teardown restores the caller's environment.
  const { MONKE_TEST_RUN_DIR, MONKE_TEST_RUN_TOKEN, TEMP, TMP, TMPDIR } = process.env;

  return { MONKE_TEST_RUN_DIR, MONKE_TEST_RUN_TOKEN, TEMP, TMP, TMPDIR };
}

function applyRunEnv(env: RunTempDirEnv): void {
  // oxlint-disable-next-line node/no-process-env -- Export per-run temp dir markers to child processes.
  process.env.MONKE_TEST_RUN_DIR = env.MONKE_TEST_RUN_DIR;
  // oxlint-disable-next-line node/no-process-env -- Export per-run ownership token to child processes.
  process.env.MONKE_TEST_RUN_TOKEN = env.MONKE_TEST_RUN_TOKEN;
  // oxlint-disable-next-line node/no-process-env -- Direct os.tmpdir() and spawned tools to the per-run temp directory.
  process.env.TMPDIR = env.TMPDIR;

  if (env.TEMP !== undefined) {
    // oxlint-disable-next-line node/no-process-env -- Set Windows TEMP alongside TMPDIR.
    process.env.TEMP = env.TEMP;
  }

  if (env.TMP !== undefined) {
    // oxlint-disable-next-line node/no-process-env -- Set Windows TMP alongside TMPDIR.
    process.env.TMP = env.TMP;
  }
}

function restoreEnvSnapshot(snapshot: EnvSnapshot): void {
  if (snapshot.MONKE_TEST_RUN_DIR === undefined) {
    // oxlint-disable-next-line node/no-process-env -- Clear run dir marker after teardown.
    delete process.env.MONKE_TEST_RUN_DIR;
  } else {
    // oxlint-disable-next-line node/no-process-env -- Restore prior run dir marker after teardown.
    process.env.MONKE_TEST_RUN_DIR = snapshot.MONKE_TEST_RUN_DIR;
  }

  if (snapshot.MONKE_TEST_RUN_TOKEN === undefined) {
    // oxlint-disable-next-line node/no-process-env -- Clear run token marker after teardown.
    delete process.env.MONKE_TEST_RUN_TOKEN;
  } else {
    // oxlint-disable-next-line node/no-process-env -- Restore prior run token marker after teardown.
    process.env.MONKE_TEST_RUN_TOKEN = snapshot.MONKE_TEST_RUN_TOKEN;
  }

  if (snapshot.TMPDIR === undefined) {
    // oxlint-disable-next-line node/no-process-env -- Clear TMPDIR after teardown when previously unset.
    delete process.env.TMPDIR;
  } else {
    // oxlint-disable-next-line node/no-process-env -- Restore prior TMPDIR after teardown.
    process.env.TMPDIR = snapshot.TMPDIR;
  }

  if (process.platform === "win32") {
    if (snapshot.TEMP === undefined) {
      // oxlint-disable-next-line node/no-process-env -- Clear TEMP after teardown on Windows.
      delete process.env.TEMP;
    } else {
      // oxlint-disable-next-line node/no-process-env -- Restore TEMP after teardown on Windows.
      process.env.TEMP = snapshot.TEMP;
    }

    if (snapshot.TMP === undefined) {
      // oxlint-disable-next-line node/no-process-env -- Clear TMP after teardown on Windows.
      delete process.env.TMP;
    } else {
      // oxlint-disable-next-line node/no-process-env -- Restore TMP after teardown on Windows.
      process.env.TMP = snapshot.TMP;
    }
  }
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

function getProcessStartTime(pid: number): string | null {
  if (process.platform === "darwin") {
    try {
      const output = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf-8",
        env: SANITIZED_PS_ENV,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000
      }).trim();

      return output.length > 0 ? output : null;
    } catch {
      return null;
    }
  }

  if (process.platform === "linux") {
    try {
      const statText = readFileSync(`/proc/${String(pid)}/stat`, "utf-8");
      const closeParenIndex = statText.lastIndexOf(")");

      if (closeParenIndex === -1) {
        return null;
      }

      const startTicks = statText
        .slice(closeParenIndex + 2)
        .split(" ")
        .at(19);

      return startTicks !== undefined && startTicks.length > 0 ? startTicks : null;
    } catch {
      return null;
    }
  }

  return null;
}

function isOwnerAlive(metadata: RunOwnerMetadata): boolean {
  if (metadata.pid === process.pid) {
    return true;
  }

  try {
    process.kill(metadata.pid, 0);
  } catch (cause) {
    return getErrnoCode(cause) === "EPERM";
  }

  if (metadata.startTime !== null) {
    const currentStartTime = getProcessStartTime(metadata.pid);

    if (currentStartTime === null || currentStartTime !== metadata.startTime) {
      return false;
    }
  }

  return true;
}

function writeOwnerMetadata(runDir: string, metadata: RunOwnerMetadata): void {
  const targetPath = path.join(runDir, OWNER_METADATA_FILE);
  const stagingPath = path.join(runDir, `${OWNER_METADATA_FILE}.${String(process.pid)}.tmp`);
  writeFileSync(stagingPath, `${JSON.stringify(metadata)}\n`, { encoding: "utf-8", mode: 0o600 });
  renameSync(stagingPath, targetPath);
}

function isIntegerValue(value: unknown): value is number {
  return Number.isInteger(value);
}

function readOwnerMetadata(runDir: string): RunOwnerMetadata | undefined {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(path.join(runDir, OWNER_METADATA_FILE), "utf-8")
    );

    if (!(parsed instanceof Object)) {
      return undefined;
    }

    const pid = "pid" in parsed ? parsed.pid : undefined;
    const token = "token" in parsed ? parsed.token : undefined;
    const createdAt = "createdAt" in parsed ? parsed.createdAt : undefined;
    const startTime = "startTime" in parsed ? parsed.startTime : undefined;

    if (
      !isIntegerValue(pid) ||
      !isString(token) ||
      !isString(createdAt) ||
      (startTime !== null && !isString(startTime))
    ) {
      return undefined;
    }

    return { createdAt, pid, startTime, token };
  } catch {
    return undefined;
  }
}

function collectRunDirVariants(runDir: string): string[] {
  const variants = new Set<string>([stripTrailingSlashes(runDir)]);

  try {
    variants.add(stripTrailingSlashes(realpathSync.native(runDir)));
  } catch {
    // Directory may already be renamed or removed while reaping lingering processes.
  }

  return [...variants];
}

function collectProtectedPidsAndPgids(
  entries: readonly ProcessIdentityEntry[],
  extraExcludePids?: ReadonlySet<number>
): ProtectedProcessScope {
  const ppidByPid = new Map<number, number>();
  const pgidByPid = new Map<number, number>();

  for (const entry of entries) {
    ppidByPid.set(entry.pid, entry.ppid);
    pgidByPid.set(entry.pid, entry.pgid);
  }

  const excludedPids = new Set<number>([process.pid]);

  if (process.ppid > 1) {
    excludedPids.add(process.ppid);
  }

  if (extraExcludePids) {
    for (const pid of extraExcludePids) {
      excludedPids.add(pid);
    }
  }

  const seeds = [...excludedPids];

  for (const seed of seeds) {
    let cursor = seed;

    for (let depth = 0; depth < 128; depth += 1) {
      const parent = ppidByPid.get(cursor);

      if (parent === undefined || parent <= 1 || excludedPids.has(parent)) {
        break;
      }

      excludedPids.add(parent);
      cursor = parent;
    }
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

      const pid = parsePositiveInteger(groups.pid);
      const command = (groups.command ?? "").trim();

      if (pid !== undefined && command.length > 0) {
        argsByPid.set(pid, command);
      }
    }
  } catch {
    // Processes may exit between scan and args lookup.
  }

  return argsByPid;
}

function scanDarwinProcesses(
  runDirVariants: readonly string[],
  token: string | undefined,
  extraExcludePids?: ReadonlySet<number>
): ProcessScanResult {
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

    const pid = parsePositiveInteger(groups.pid);
    const ppid = parsePositiveInteger(groups.ppid);
    const pgid = parsePositiveInteger(groups.pgid);
    const rawCommandWithEnv = groups.rest ?? "";

    if (pid !== undefined && ppid !== undefined && pgid !== undefined) {
      entries.push({ pgid, pid, ppid, rawCommandWithEnv });
    }
  }

  const { excludedPids, protectedPgids } = collectProtectedPidsAndPgids(entries, extraExcludePids);

  const matchers: RegExp[] = runDirVariants.map(
    (dir) =>
      new RegExp(
        String.raw`(?:^|\s)(?:${MONKE_TEST_RUN_DIR_ENV}|TMPDIR|TEMP|TMP|HOME)=${escapeRegExp(dir)}\/?(?=\s|$)`,
        "u"
      )
  );

  if (token !== undefined && token.length > 0) {
    matchers.push(
      new RegExp(
        String.raw`(?:^|\s)${MONKE_TEST_RUN_TOKEN_ENV}=${escapeRegExp(token)}(?=\s|$)`,
        "u"
      )
    );
  }

  const matchedEntries = entries.filter(
    (entry) =>
      !excludedPids.has(entry.pid) &&
      matchers.some((matcher) => matcher.test(entry.rawCommandWithEnv))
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

  const pid = parsePositiveInteger(name);

  if (pid === undefined) {
    return undefined;
  }

  const procDir = `/proc/${name}`;

  try {
    if (uid !== undefined && statSync(procDir).uid !== uid) {
      return undefined;
    }

    const statText = readFileSync(`${procDir}/stat`, "utf-8");
    const closeParenIndex = statText.lastIndexOf(")");

    if (closeParenIndex === -1) {
      return undefined;
    }

    const fields = statText.slice(closeParenIndex + 2).split(" ");
    const ppid = parsePositiveInteger(fields.at(1));
    const pgid = parsePositiveInteger(fields.at(2));

    if (ppid === undefined || pgid === undefined) {
      return undefined;
    }

    const environ = readFileSync(`${procDir}/environ`, "utf-8");

    return { environ, pgid, pid, ppid };
  } catch {
    return undefined;
  }
}

function linuxEnvironMatches(
  environ: string,
  normalizedTargets: ReadonlySet<string>,
  token: string | undefined
): boolean {
  for (const pair of environ.split("\0")) {
    const eqIndex = pair.indexOf("=");

    if (eqIndex <= 0) {
      continue;
    }

    const key = pair.slice(0, eqIndex);
    const value = pair.slice(eqIndex + 1);

    if (token !== undefined && token.length > 0 && key === MONKE_TEST_RUN_TOKEN_ENV) {
      if (value === token) {
        return true;
      }

      continue;
    }

    if (LINUX_ENV_PATH_KEYS.has(key) && normalizedTargets.has(stripTrailingSlashes(value))) {
      return true;
    }
  }

  return false;
}

function readLinuxCmdline(pid: number): string {
  try {
    const cmdline = readFileSync(`/proc/${String(pid)}/cmdline`, "utf-8")
      .split("\0")
      .filter((segment) => segment.length > 0)
      .join(" ");

    return cmdline.length > 0 ? cmdline : "(exited)";
  } catch {
    return "(exited)";
  }
}

function scanLinuxProcesses(
  runDirVariants: readonly string[],
  token: string | undefined,
  extraExcludePids?: ReadonlySet<number>
): ProcessScanResult {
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

  const normalizedTargets = new Set(runDirVariants);

  const { excludedPids, protectedPgids } = collectProtectedPidsAndPgids(
    candidates,
    extraExcludePids
  );

  const matched = candidates
    .filter(
      (candidate) =>
        !excludedPids.has(candidate.pid) &&
        linuxEnvironMatches(candidate.environ, normalizedTargets, token)
    )
    .map((candidate) => ({
      command: readLinuxCmdline(candidate.pid),
      pgid: candidate.pgid,
      pid: candidate.pid,
      ppid: candidate.ppid
    }));

  return { matched, protectedPgids };
}

function scanProcessesForRunDir(
  runDir: string,
  options: FindProcessesForRunDirOptions = {}
): ProcessScanResult {
  const variants = collectRunDirVariants(runDir);

  if (process.platform === "darwin") {
    return scanDarwinProcesses(variants, options.token, options.excludePids);
  }

  if (process.platform === "linux") {
    return scanLinuxProcesses(variants, options.token, options.excludePids);
  }

  return { matched: [], protectedPgids: new Set() };
}

/**
 * Find live processes owned by the current user whose environment points at `runDir` or `token`.
 * Excludes the calling process and all of its ancestor processes.
 */
export function findProcessesForRunDir(
  runDir: string,
  options: FindProcessesForRunDirOptions = {}
): DiscoveredProcess[] {
  return scanProcessesForRunDir(runDir, options).matched;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (cause) {
    return getErrnoCode(cause) !== "ESRCH";
  }
}

function signalMatchedProcesses(
  processes: readonly DiscoveredProcess[],
  protectedPgids: ReadonlySet<number>,
  signal: NodeJS.Signals
): void {
  const signaledPgids = new Set<number>();

  for (const proc of processes) {
    if (
      process.platform !== "win32" &&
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
  token: string | undefined,
  gracefulTimeoutMs: number,
  pass: number,
  reapedByPid: Map<number, DiscoveredProcess>
): Promise<void> {
  if (pass >= MAX_REAP_PASSES) {
    return;
  }

  const { matched, protectedPgids } = scanProcessesForRunDir(runDir, { token });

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

  await reapRunProcessesPass(runDir, token, gracefulTimeoutMs, pass + 1, reapedByPid);
}

async function reapRunProcesses(
  runDir: string,
  token: string | undefined,
  gracefulTimeoutMs: number
): Promise<DiscoveredProcess[]> {
  const reapedByPid = new Map<number, DiscoveredProcess>();
  await reapRunProcessesPass(runDir, token, gracefulTimeoutMs, 0, reapedByPid);

  return [...reapedByPid.values()];
}

function reapRunProcessesSync(
  runDir: string,
  token: string | undefined,
  gracefulTimeoutMs: number
): DiscoveredProcess[] {
  const reapedByPid = new Map<number, DiscoveredProcess>();

  for (let pass = 0; pass < MAX_REAP_PASSES; pass += 1) {
    const { matched, protectedPgids } = scanProcessesForRunDir(runDir, { token });

    if (matched.length === 0) {
      break;
    }

    for (const proc of matched) {
      if (!reapedByPid.has(proc.pid)) {
        reapedByPid.set(proc.pid, proc);
      }
    }

    signalMatchedProcesses(matched, protectedPgids, "SIGTERM");

    const gracefulDeadline = Date.now() + Math.min(Math.max(0, gracefulTimeoutMs), 250);

    while (Date.now() < gracefulDeadline && matched.some((proc) => isPidAlive(proc.pid))) {
      sleepSync(10);
    }

    const survivors = matched.filter((proc) => isPidAlive(proc.pid));

    if (survivors.length > 0) {
      signalMatchedProcesses(survivors, protectedPgids, "SIGKILL");

      const killDeadline = Date.now() + 100;

      while (Date.now() < killDeadline && survivors.some((proc) => isPidAlive(proc.pid))) {
        sleepSync(10);
      }
    }
  }

  return [...reapedByPid.values()];
}

function claimAbandonedCandidates(
  baseDir: string,
  options: SweepAbandonedRunDirsOptions
): AbandonedCandidate[] {
  const { excludeRunDir, uninitializedGraceMs = UNINITIALIZED_DIR_GRACE_MS } = options;

  const normalizedExclude =
    excludeRunDir === undefined ? undefined : stripTrailingSlashes(excludeRunDir);

  let entries: string[];

  try {
    entries = readdirSync(baseDir);
  } catch {
    return [];
  }

  const now = Date.now();
  const claimed: AbandonedCandidate[] = [];

  for (const entry of entries) {
    if (entry === SPOTLIGHT_NEVER_INDEX_FILE || entry.startsWith(REAPING_PREFIX)) {
      continue;
    }

    if (!RUN_DIR_NAME_PATTERN.test(entry)) {
      continue;
    }

    const candidatePath = path.join(baseDir, entry);

    if (
      normalizedExclude !== undefined &&
      stripTrailingSlashes(candidatePath) === normalizedExclude
    ) {
      continue;
    }

    let stats;

    try {
      stats = statSync(candidatePath);
    } catch {
      continue;
    }

    if (!stats.isDirectory()) {
      continue;
    }

    const metadata = readOwnerMetadata(candidatePath);

    if (metadata !== undefined) {
      if (isOwnerAlive(metadata)) {
        continue;
      }
    } else if (now - stats.mtimeMs < uninitializedGraceMs) {
      // Another runner may still be writing `.mts-owner.json`.
      continue;
    }

    const claimName = `${REAPING_PREFIX}${entry}-${String(process.pid)}-${randomBytes(4).toString("hex")}`;
    const claimedPath = path.join(baseDir, claimName);

    try {
      renameSync(candidatePath, claimedPath);
    } catch {
      // Another runner claimed or removed it first.
      continue;
    }

    claimed.push({
      claimedPath,
      originalPath: candidatePath,
      token: metadata?.token
    });
  }

  return claimed;
}

/** Reap lingering processes and remove per-run temp directories whose owner process is dead. */
export async function sweepAbandonedRunDirs(
  baseDir?: string,
  options: SweepAbandonedRunDirsOptions = {}
): Promise<SweepAbandonedRunDirsResult> {
  const resolvedBaseDir = baseDir ?? resolveDefaultBaseDir();
  const gracefulTimeoutMs = options.gracefulTimeoutMs ?? DEFAULT_GRACEFUL_TIMEOUT_MS;
  const claimed = claimAbandonedCandidates(resolvedBaseDir, options);

  const results = await Promise.all(
    claimed.map(async (item) => {
      // Reap processes before removing the directory so active writers cannot recreate files.
      const reaped = await reapRunProcesses(item.originalPath, item.token, gracefulTimeoutMs);
      await removeDirWithRetry(item.claimedPath);

      return { dir: item.originalPath, reaped };
    })
  );

  return {
    reapedProcesses: results.flatMap((result) => result.reaped),
    removedDirs: results.map((result) => result.dir)
  };
}

/** Synchronously reap lingering processes and remove abandoned per-run temp directories. */
export function sweepAbandonedRunDirsSync(
  baseDir?: string,
  options: SweepAbandonedRunDirsOptions = {}
): SweepAbandonedRunDirsResult {
  const resolvedBaseDir = baseDir ?? resolveDefaultBaseDir();
  const gracefulTimeoutMs = options.gracefulTimeoutMs ?? DEFAULT_GRACEFUL_TIMEOUT_MS;
  const claimed = claimAbandonedCandidates(resolvedBaseDir, options);
  const reapedProcesses: DiscoveredProcess[] = [];
  const removedDirs: string[] = [];

  for (const item of claimed) {
    const reaped = reapRunProcessesSync(item.originalPath, item.token, gracefulTimeoutMs);
    reapedProcesses.push(...reaped);
    removeDirWithRetrySync(item.claimedPath);
    removedDirs.push(item.originalPath);
  }

  return { reapedProcesses, removedDirs };
}

function buildRunEnv(dir: string, token: string): RunTempDirEnv {
  if (process.platform === "win32") {
    return {
      [MONKE_TEST_RUN_DIR_ENV]: dir,
      [MONKE_TEST_RUN_TOKEN_ENV]: token,
      TEMP: dir,
      TMP: dir,
      TMPDIR: dir
    };
  }

  return {
    [MONKE_TEST_RUN_DIR_ENV]: dir,
    [MONKE_TEST_RUN_TOKEN_ENV]: token,
    TMPDIR: dir
  };
}

/**
 * Provision an isolated per-run temporary directory for tests and set `TMPDIR`,
 * `MONKE_TEST_RUN_DIR`, and `MONKE_TEST_RUN_TOKEN`.
 *
 * When `MONKE_TEST_RUN_DIR` is already inherited from a parent runner (such as `mts-test-run`),
 * returns a non-owning no-op handle so worker processes never delete the shared run directory.
 */
export function provisionRunTempDir(options: ProvisionRunTempDirOptions = {}): RunTempDirHandle {
  const inherited = readInheritedRunEnv();

  if (options.baseDir === undefined && inherited.dir !== undefined && existsSync(inherited.dir)) {
    const resolvedInherited = realpathSync.native(inherited.dir);
    const inheritedToken = inherited.token ?? "";
    const env = buildRunEnv(resolvedInherited, inheritedToken);
    applyRunEnv(env);

    const noopResult: RunTempDirCleanupResult = { leakedProcesses: [], removed: false };

    return {
      baseDir: path.dirname(resolvedInherited),
      cleanup: () => Promise.resolve(noopResult),
      cleanupSync: () => noopResult,
      dir: resolvedInherited,
      env,
      owned: false,
      [Symbol.asyncDispose]: () => Promise.resolve(),
      [Symbol.dispose]: () => {
        // Owned by outer runner.
      },
      token: inheritedToken
    };
  }

  const {
    baseDir: explicitBaseDir,
    failOnLeakedProcesses = true,
    gracefulTimeoutMs = DEFAULT_GRACEFUL_TIMEOUT_MS,
    sweepAbandoned = true
  } = options;

  const baseDir = resolveBaseDir(explicitBaseDir);
  const token = randomBytes(8).toString("hex");
  const leafName = `${String(process.pid)}-${token.slice(0, 8)}`;
  const rawRunDir = path.join(baseDir, leafName);

  mkdirSync(rawRunDir, { mode: 0o700, recursive: true });
  const runDir = realpathSync.native(rawRunDir);

  writeOwnerMetadata(runDir, {
    createdAt: new Date().toISOString(),
    pid: process.pid,
    startTime: getProcessStartTime(process.pid),
    token
  });

  if (sweepAbandoned) {
    sweepAbandonedRunDirsSync(baseDir, {
      excludeRunDir: runDir,
      gracefulTimeoutMs
    });
  }

  const previousEnv = captureEnvSnapshot();
  const env = buildRunEnv(runDir, token);
  applyRunEnv(env);

  let cleaned = false;
  let cleanupPromise: Promise<RunTempDirCleanupResult> | undefined;

  const finalizeSync = (): RunTempDirCleanupResult => {
    if (cleaned) {
      return { leakedProcesses: [], removed: false };
    }

    cleaned = true;
    process.off("exit", exitFallback);

    const leakedProcesses = reapRunProcessesSync(runDir, token, gracefulTimeoutMs);
    removeDirWithRetrySync(runDir);
    restoreEnvSnapshot(previousEnv);

    return { leakedProcesses, removed: true };
  };

  const exitFallback = (): void => {
    finalizeSync();
  };

  process.once("exit", exitFallback);

  const cleanup = (): Promise<RunTempDirCleanupResult> => {
    cleanupPromise ??= (async (): Promise<RunTempDirCleanupResult> => {
      if (cleaned) {
        return { leakedProcesses: [], removed: false };
      }

      cleaned = true;
      process.off("exit", exitFallback);

      const leakedProcesses = await reapRunProcesses(runDir, token, gracefulTimeoutMs);
      await removeDirWithRetry(runDir);
      restoreEnvSnapshot(previousEnv);

      if (failOnLeakedProcesses && leakedProcesses.length > 0) {
        throw new LeakedTestProcessesError(runDir, leakedProcesses);
      }

      return { leakedProcesses, removed: true };
    })();

    return cleanupPromise;
  };

  const cleanupSync = (): RunTempDirCleanupResult => {
    const result = finalizeSync();

    if (failOnLeakedProcesses && result.leakedProcesses.length > 0) {
      throw new LeakedTestProcessesError(runDir, result.leakedProcesses);
    }

    return result;
  };

  return {
    baseDir,
    cleanup,
    cleanupSync,
    dir: runDir,
    env,
    owned: true,
    [Symbol.asyncDispose]: async () => {
      await cleanup();
    },
    [Symbol.dispose]: () => {
      cleanupSync();
    },
    token
  };
}
