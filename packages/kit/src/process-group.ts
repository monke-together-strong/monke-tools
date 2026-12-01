import { execFileSync } from "node:child_process";

import { getErrnoCode, waitUntil } from "./internal.ts";

const DRAIN_WAIT_MS = 500;
const KILL_WAIT_MS = 500;
const POLL_INTERVAL_MS = 25;
const PS_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const PS_LINE_PATTERN = /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<pgid>\d+)\s+(?<command>.*)$/u;

export interface ProcessGroupMember {
  readonly command: string;
  readonly pgid: number;
  readonly pid: number;
  readonly ppid: number;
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

function signalProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // The group may already be gone.
  }
}

function listProcessGroup(pgid: number): ProcessGroupMember[] {
  let output: string;

  try {
    output = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,args="], {
      encoding: "utf-8",
      env: { PATH: "/bin:/usr/bin" },
      maxBuffer: PS_MAX_BUFFER_BYTES,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000
    });
  } catch {
    return [];
  }

  const members: ProcessGroupMember[] = [];

  for (const line of output.split("\n")) {
    const groups = PS_LINE_PATTERN.exec(line)?.groups;

    if (groups?.pid === undefined || groups.ppid === undefined || groups.pgid === undefined) {
      continue;
    }

    const memberPgid = Number(groups.pgid);
    const pid = Number(groups.pid);

    if (memberPgid === pgid && pid !== process.pid) {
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

/**
 * Terminate whatever is still running in process group `pgid`, `SIGTERM` first and `SIGKILL` after
 * `gracefulTimeoutMs`, and return the members found. Unlike the environment scan, this finds
 * processes whose environment `ps` cannot read, such as Apple's system binaries.
 */
export async function reapProcessGroup(
  pgid: number,
  gracefulTimeoutMs: number
): Promise<ProcessGroupMember[]> {
  // Helpers such as esbuild's service exit on their own shortly after their parent; they are not
  // leaks.
  const drained = await waitUntil(
    () => !isProcessGroupAlive(pgid),
    Date.now() + DRAIN_WAIT_MS,
    POLL_INTERVAL_MS
  );

  if (drained) {
    return [];
  }

  const members = listProcessGroup(pgid);
  signalProcessGroup(pgid, "SIGTERM");

  const exited = await waitUntil(
    () => !isProcessGroupAlive(pgid),
    Date.now() + Math.max(0, gracefulTimeoutMs),
    POLL_INTERVAL_MS
  );

  if (!exited) {
    signalProcessGroup(pgid, "SIGKILL");
    await waitUntil(() => !isProcessGroupAlive(pgid), Date.now() + KILL_WAIT_MS, POLL_INTERVAL_MS);
  }

  return members.length > 0 ? members : [{ command: "(exited)", pgid, pid: pgid, ppid: 1 }];
}
