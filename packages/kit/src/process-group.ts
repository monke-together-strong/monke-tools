import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

import { getErrnoCode, waitUntil } from "./internal.ts";

const DRAIN_WAIT_MS = 500;
const KILL_WAIT_MS = 500;
const POLL_INTERVAL_MS = 25;
const PS_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const ZOMBIE_STATE = "Z";

const PS_LINE_PATTERN =
  /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<pgid>\d+)\s+(?<state>\S+)\s+(?<command>.*)$/u;

export interface DiscoveredProcess {
  readonly command: string;
  readonly pgid: number;
  readonly pid: number;
  readonly ppid: number;
}

/**
 * Windows has no process groups. There, group `pgid` is the process `pgid` and its descendants, and
 * every signal ends them at once.
 */
export const isWindows = process.platform === "win32";

const WINDOWS_LINE_PATTERN = /^(?<pid>\d+) (?<ppid>\d+) (?<createdAt>\d+) (?<command>.*)$/u;

const WINDOWS_LIST_COMMAND = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
Get-CimInstance Win32_Process | Where-Object { $_.CreationDate -and $_.ProcessId -ne $PID } | ForEach-Object {
  '{0} {1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToFileTimeUtc(), ($_.CommandLine -replace '\\s+', ' ')
}`;

interface WindowsProcess {
  readonly command: string;
  readonly createdAt: bigint;
  readonly pid: number;
  readonly ppid: number;
}

/** The console Windows starts for a hidden program, which exits with it. */
const CONSOLE_HOST_PATTERN = /^\\\?\?\\.*\\conhost\.exe 0x/iu;

/** Every process on Windows but the one listing them. It takes a second, so callers must not poll. */
export function listWindowsProcesses(): WindowsProcess[] {
  const output = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_LIST_COMMAND],
    {
      encoding: "utf-8",
      maxBuffer: PS_MAX_BUFFER_BYTES,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 20_000,
      windowsHide: true
    }
  );

  return output
    .split(/\r?\n/u)
    .filter((line) => line !== "")
    .map((line) => {
      const groups = WINDOWS_LINE_PATTERN.exec(line)?.groups;

      if (groups?.createdAt === undefined) {
        throw new Error("PowerShell listed processes in an unexpected format.");
      }

      return {
        command: (groups.command ?? "").trim(),
        createdAt: BigInt(groups.createdAt),
        pid: Number(groups.pid),
        ppid: Number(groups.ppid)
      };
    });
}

/** 1970 in Windows file time, which counts 100-nanosecond intervals since 1601. */
const UNIX_EPOCH_FILE_TIME = 116_444_736_000_000_000n;

interface WindowsDescendant extends DiscoveredProcess {
  readonly createdAt: bigint;
}

export interface WindowsRoots {
  /** Leaves out processes that belong to neither a command nor a test, such as a reaper. */
  readonly ignored?: (command: string) => boolean;
  /** This process, or processes that have exited. */
  readonly pids: readonly number[];
  /** When the roots' work began, in nanoseconds since 1970. Older processes are not theirs. */
  readonly since: bigint;
}

/** A process, running or exited, whose children were created in this span of Windows file time. */
interface WindowsParent {
  readonly from: bigint;
  readonly pid: number;
  /** When it could start no more: it had exited, or another process had its ID. */
  readonly until: bigint | undefined;
}

/**
 * The running descendants of `roots`. A process keeps its parent's ID after the parent exits, so
 * children of an exited root are still found. If an intermediate parent also exited, its
 * descendants cannot be reached.
 *
 * Windows reuses process IDs. When an exited root's ID is reused, children created at or after the
 * new process are skipped.
 */
function findWindowsDescendants(
  processes: readonly WindowsProcess[],
  roots: readonly WindowsParent[],
  ignored: (command: string) => boolean = () => false
): WindowsDescendant[] {
  const seen = new Set([process.pid]);
  const descendants: WindowsDescendant[] = [];

  for (const root of roots) {
    // An earlier root can lead to a later one that is still running, and to its descendants.
    if (root.pid !== process.pid && seen.has(root.pid)) {
      continue;
    }

    const parents = [root];

    for (const parent of parents) {
      for (const { command, createdAt, pid, ppid } of processes) {
        if (
          ppid === parent.pid &&
          createdAt >= parent.from &&
          (parent.until === undefined || createdAt < parent.until) &&
          !seen.has(pid) &&
          !CONSOLE_HOST_PATTERN.test(command) &&
          !ignored(command)
        ) {
          seen.add(pid);
          parents.push({ from: createdAt, pid, until: undefined });
          descendants.push({ command, createdAt, pgid: root.pid, pid, ppid });
        }
      }
    }
  }

  return descendants;
}

/** The roots as parents, where `processes` were listed once every root but this one had exited. */
function windowsParents(
  processes: readonly WindowsProcess[],
  { pids, since }: WindowsRoots
): WindowsParent[] {
  const listedBy = toFileTime(BigInt(Date.now()) * 1_000_000n);

  return pids.map((rootPid) => ({
    from: toFileTime(since),
    pid: rootPid,
    until:
      rootPid === process.pid
        ? undefined
        : (processes.find(({ pid }) => pid === rootPid)?.createdAt ?? listedBy)
  }));
}

/** Nanoseconds since 1970 as Windows file time. */
function toFileTime(ns: bigint) {
  return ns / 100n + UNIX_EPOCH_FILE_TIME;
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (cause) {
    return getErrnoCode(cause) !== "ESRCH";
  }
}

/** End surviving descendants of `roots` and return them. */
export async function reapWindowsDescendants(roots: WindowsRoots): Promise<DiscoveredProcess[]> {
  const before = listWindowsProcesses();
  const parents = windowsParents(before, roots);
  const found = findWindowsDescendants(before, parents, roots.ignored);

  if (found.length === 0) {
    return [];
  }

  await waitUntil(
    () => found.every(({ pid }) => !isPidAlive(pid)),
    Date.now() + DRAIN_WAIT_MS,
    POLL_INTERVAL_MS
  );

  // Windows can reuse an exited process's ID during the drain wait, so match on creation time too.
  // Look again for what the processes found started meanwhile.
  const processes = listWindowsProcesses();
  const running = new Map(processes.map(({ createdAt, pid }) => [pid, createdAt]));
  const survivors = found.filter(({ createdAt, pid }) => running.get(pid) === createdAt);
  const survivorPids = new Set(survivors.map(({ pid }) => pid));

  // An earlier process with the same ID may have left children, so count from its own creation.
  const foundParents = found.map(({ createdAt, pid }) => {
    const runningSince = running.get(pid);

    return { from: createdAt, pid, until: runningSince === createdAt ? undefined : runningSince };
  });

  const started = findWindowsDescendants(
    processes,
    [...parents, ...foundParents],
    roots.ignored
  ).filter(({ pid }) => !survivorPids.has(pid));

  const leaked = [...survivors, ...started];

  for (const { pid } of leaked) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It exited by itself, or belongs to another user.
    }
  }

  await waitUntil(
    () => leaked.every(({ pid }) => !isPidAlive(pid)),
    Date.now() + KILL_WAIT_MS,
    POLL_INTERVAL_MS
  );

  return leaked.map(({ command, pgid, pid, ppid }) => ({ command, pgid, pid, ppid }));
}

function canProbeProcessGroup(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);

    return true;
  } catch (cause) {
    const code = getErrnoCode(cause);

    // On macOS, probing a process group that contains only unreaped zombies returns EPERM.
    return code !== "ESRCH" && code !== "EPERM";
  }
}

/**
 * Signal process group `pgid`, ignoring a group that is gone or holds only zombies. On Windows,
 * ends process `pgid` and its descendants at once regardless of `signal`.
 */
export function signalProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  if (isWindows) {
    const { status } = spawnSync("taskkill.exe", ["/PID", String(pgid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true
    });

    if (status !== 0 && isPidAlive(pgid)) {
      process.kill(pgid, "SIGKILL");
    }

    return;
  }

  try {
    process.kill(-pgid, signal);
  } catch (cause) {
    const code = getErrnoCode(cause);

    if (code !== "ESRCH" && code !== "EPERM") {
      throw cause;
    }
  }
}

export function readLinuxCommandLine(pid: number): string {
  try {
    return readFileSync(`/proc/${String(pid)}/cmdline`, "utf-8")
      .replaceAll("\0", " ")
      .trim();
  } catch {
    return "";
  }
}

/**
 * The running members of process group `pgid` read from `/proc`, or `undefined` when `/proc` cannot
 * be read. Needs no `ps`, which slim container images leave out.
 */
function readLinuxProcessGroup(pgid: number): DiscoveredProcess[] | undefined {
  let names: string[];

  try {
    names = readdirSync("/proc");
  } catch {
    return undefined;
  }

  const members: DiscoveredProcess[] = [];

  for (const name of names) {
    const pid = Number(name);

    if (!Number.isInteger(pid) || pid === process.pid) {
      continue;
    }

    try {
      const statText = readFileSync(`/proc/${name}/stat`, "utf-8");
      const nameEnd = statText.lastIndexOf(")");
      const [state, ppid, memberPgid] = statText.slice(nameEnd + 2).split(" ");

      if (Number(memberPgid) !== pgid || state === ZOMBIE_STATE) {
        continue;
      }

      const args = readLinuxCommandLine(pid);

      members.push({
        command: args.length > 0 ? args : statText.slice(statText.indexOf("(") + 1, nameEnd),
        pgid,
        pid,
        ppid: Number(ppid)
      });
    } catch {
      // The process exited while it was being read.
    }
  }

  return members;
}

/** The running members of process group `pgid` listed by `ps`, or `undefined` when `ps` fails. */
function readPsProcessGroup(pgid: number): DiscoveredProcess[] | undefined {
  let output: string;

  try {
    output = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,stat=,args="], {
      encoding: "utf-8",
      env: { PATH: "/bin:/usr/bin" },
      maxBuffer: PS_MAX_BUFFER_BYTES,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000
    });
  } catch {
    return undefined;
  }

  const members: DiscoveredProcess[] = [];

  for (const line of output.split("\n")) {
    const groups = PS_LINE_PATTERN.exec(line)?.groups;

    if (groups?.pid === undefined || groups.ppid === undefined || groups.pgid === undefined) {
      continue;
    }

    const memberPgid = Number(groups.pgid);
    const pid = Number(groups.pid);

    if (memberPgid === pgid && pid !== process.pid && !groups.state?.startsWith(ZOMBIE_STATE)) {
      members.push({
        command: (groups.command ?? "").trim(),
        pgid: memberPgid,
        pid,
        ppid: Number(groups.ppid)
      });
    }
  }

  return members;
}

function listProcessGroup(pgid: number): DiscoveredProcess[] | undefined {
  return (
    (process.platform === "linux" ? readLinuxProcessGroup(pgid) : undefined) ??
    readPsProcessGroup(pgid)
  );
}

/**
 * Whether process group `pgid` still has a running member.
 *
 * A zombie has already exited and only waits for its parent to collect it, so it does not count.
 * Where nothing collects orphans, as in a container without an init process, a zombie stays in its
 * group for good, and Linux keeps answering a signal probe for that group.
 */
export function isProcessGroupRunning(pgid: number): boolean {
  if (!canProbeProcessGroup(pgid)) {
    return false;
  }

  return process.platform !== "linux" || readLinuxProcessGroup(pgid)?.length !== 0;
}

/**
 * Signal remaining members of `pgid` with `SIGTERM`, then `SIGKILL` after `gracefulTimeoutMs` if
 * needed. Return detected members or an unknown entry if the group cannot be listed. This can find
 * processes whose environment `ps` cannot read, such as Apple's system binaries.
 *
 * On Windows, ends surviving descendants of `pgid` created since `startedAt` (from `Date.now()`)
 * without waiting for `gracefulTimeoutMs`.
 */
export async function reapProcessGroup(
  pgid: number,
  gracefulTimeoutMs: number,
  startedAt: number
): Promise<DiscoveredProcess[]> {
  if (isWindows) {
    return await reapWindowsDescendants({ pids: [pgid], since: BigInt(startedAt) * 1_000_000n });
  }

  // Helpers such as esbuild's service exit on their own shortly after their parent; they are not
  // leaks.
  const drained = await waitUntil(
    () => !isProcessGroupRunning(pgid),
    Date.now() + DRAIN_WAIT_MS,
    POLL_INTERVAL_MS
  );

  if (drained) {
    return [];
  }

  const members = listProcessGroup(pgid);

  if (members?.length === 0) {
    return [];
  }

  signalProcessGroup(pgid, "SIGTERM");

  const exited = await waitUntil(
    () => !isProcessGroupRunning(pgid),
    Date.now() + Math.max(0, gracefulTimeoutMs),
    POLL_INTERVAL_MS
  );

  if (!exited) {
    signalProcessGroup(pgid, "SIGKILL");
    await waitUntil(
      () => !isProcessGroupRunning(pgid),
      Date.now() + KILL_WAIT_MS,
      POLL_INTERVAL_MS
    );
  }

  return members ?? [{ command: "(unknown)", pgid, pid: pgid, ppid: 1 }];
}
