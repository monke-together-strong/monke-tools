import { execFileSync } from "node:child_process";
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

/** Signal process group `pgid`, ignoring a group that is gone or holds only zombies. */
export function signalProcessGroup(pgid: number, signal: NodeJS.Signals): void {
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
 */
export async function reapProcessGroup(
  pgid: number,
  gracefulTimeoutMs: number
): Promise<DiscoveredProcess[]> {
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
