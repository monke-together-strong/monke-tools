import { existsSync } from "node:fs";
import path from "node:path";

import { RECENT_WORKTREE_MS } from "./cleanup-eligibility.ts";
import { MonkeError } from "./errors.ts";
import { containsPath } from "./path-identity.ts";
import type { Runtime } from "./types.ts";

export interface WorktreeProcess {
  ageMs: number;
  /** True when the command line names a path inside the worktree, not just the cwd. */
  attached: boolean;
  command: string;
  cwd: string;
  pid: number;
  ppid: number;
  /** `ps lstart`, kept verbatim so identity can be rechecked before signaling. */
  started: string;
}

const PS_LINE =
  /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<started>\S+ \S+\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(?<command>.*)$/u;

/** One `ps` record. `lstart` must parse; a silent zero age would wrongly hold a stale process. */
function parsePsLine(line: string) {
  const match = PS_LINE.exec(line);

  if (!match?.groups) {
    return null;
  }

  const started = match.groups.started ?? "";
  const startedAt = Date.parse(started);

  if (Number.isNaN(startedAt)) {
    throw new MonkeError(`Unreadable process start time in ps output: ${line.trim()}`);
  }

  return {
    command: match.groups.command ?? "",
    pid: Number(match.groups.pid),
    ppid: Number(match.groups.ppid),
    started,
    startedAt
  };
}

export interface WorktreeProcessTree {
  /** Oldest member's age; a supervisor's short-lived children do not make the tree young. */
  ageMs: number;
  attached: boolean;
  members: WorktreeProcess[];
  roots: WorktreeProcess[];
}

/** A process snapshot indexed by worktree. Only cwd is inspected, never open files. */
export interface WorktreeProcessScan {
  scannedAt: number;
  treesUnder: (worktreePath: string) => WorktreeProcessTree[];
}

const TERM_GRACE_MS = 2000;

/** Linux appends this to a process's working directory once that directory is deleted. */
const DELETED_SUFFIX = " (deleted)";

/**
 * Snapshot every process rooted under the supplied checkout paths. `lsof -d cwd` avoids walking
 * directory trees, so the cost is one pass over the process table.
 */
export function scanWorktreeProcesses(runtime: Runtime, roots: string[]): WorktreeProcessScan {
  const scannedAt = Date.now();
  const cwdByPid = new Map<number, string>();
  const lsof = runtime.exec("lsof", ["-a", "-d", "cwd", "-F", "pn"], { allowFailure: true });

  if (lsof.exitCode !== 0) {
    throw new MonkeError(
      `Cannot inspect worktree process directories: ${lsof.stderr.trim() || `lsof exited ${lsof.exitCode}`}`
    );
  }

  let pid: number | null = null;

  for (const line of lsof.stdout.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
    } else if (line.startsWith("n") && pid !== null) {
      const cwd = originalDirectory(line.slice(1));

      if (roots.some((root) => containsPath(root, cwd))) {
        cwdByPid.set(pid, cwd);
      }
    }
  }

  const processes: WorktreeProcess[] = [];

  if (cwdByPid.size > 0) {
    const ps = runtime.exec("ps", ["-axo", "pid=,ppid=,lstart=,command="], {
      allowFailure: true
    });

    if (ps.exitCode !== 0) {
      throw new MonkeError(
        `Cannot inspect worktree processes: ${ps.stderr.trim() || `ps exited ${ps.exitCode}`}`
      );
    }

    for (const line of ps.stdout.split("\n")) {
      const record = parsePsLine(line);
      const cwd = record === null ? undefined : cwdByPid.get(record.pid);

      if (record === null || cwd === undefined) {
        continue;
      }

      processes.push({
        ageMs: Math.max(0, scannedAt - record.startedAt),
        attached: false,
        command: record.command,
        cwd,
        pid: record.pid,
        ppid: record.ppid,
        started: record.started
      });
    }
  }

  return {
    scannedAt,
    treesUnder(worktreePath) {
      const reference = commandReferencePattern(worktreePath);

      const inside = processes
        .filter((candidate) => containsPath(worktreePath, candidate.cwd))
        .map((candidate) => ({ ...candidate, attached: reference.test(candidate.command) }));

      return groupTrees(inside);
    }
  };
}

function originalDirectory(cwd: string) {
  return cwd.endsWith(DELETED_SUFFIX) && !existsSync(cwd)
    ? cwd.slice(0, -DELETED_SUFFIX.length)
    : cwd;
}

/**
 * The working directory proves presence. Only a path in a command line marks it as attached. `ps`
 * prints unquoted arguments, so a path containing spaces can span tokens.
 */
function commandReferencePattern(worktreePath: string) {
  const root = RegExp.escape(path.normalize(worktreePath));

  // Match standalone paths, classpath entries, option values and file URLs.
  return new RegExp(String.raw`(?:^|[\s=:])(['"]?)(?:file://)?${root}(?:/|\1(?=$|[\s:]))`, "u");
}

function groupTrees(processes: WorktreeProcess[]): WorktreeProcessTree[] {
  const pids = new Set(processes.map((candidate) => candidate.pid));
  const byPid = new Map(processes.map((candidate) => [candidate.pid, candidate]));

  const rootOf = (candidate: WorktreeProcess, seen = new Set<number>()): WorktreeProcess => {
    const parent = byPid.get(candidate.ppid);

    return parent === undefined || seen.has(parent.pid)
      ? candidate
      : rootOf(parent, seen.add(candidate.pid));
  };

  const trees = new Map<number, WorktreeProcess[]>();

  for (const candidate of processes) {
    const root = rootOf(candidate);
    const members = trees.get(root.pid);

    if (members === undefined) {
      trees.set(root.pid, [candidate]);
    } else {
      members.push(candidate);
    }
  }

  return [...trees.values()].map((members) => ({
    ageMs: Math.max(...members.map((member) => member.ageMs)),
    attached: members.some((member) => member.attached),
    members,
    roots: members.filter((member) => !pids.has(member.ppid))
  }));
}

export interface StaleProcessOutcome {
  /** Old trees that never named the worktree; left running with a dangling cwd, reported only. */
  bystanders: WorktreeProcessTree[];
  killed: WorktreeProcessTree[];
  /** Trees younger than the threshold, attached or not; the member must wait. */
  recent: WorktreeProcessTree[];
}

/**
 * Stop attached trees whose oldest member is at least a day old, roots first so a supervisor cannot
 * respawn its children. Younger trees may contain an agent mid-task and block removal.
 */
export function stopStaleWorktreeProcesses(
  runtime: Runtime,
  scan: WorktreeProcessScan,
  worktreePath: string,
  hooks: { beforeKill?: () => void } = {}
): StaleProcessOutcome {
  const trees = scan.treesUnder(worktreePath);
  const recent = trees.filter((tree) => tree.ageMs < RECENT_WORKTREE_MS);
  const old = trees.filter((tree) => tree.ageMs >= RECENT_WORKTREE_MS);
  const stale = old.filter((tree) => tree.attached);
  const bystanders = old.filter((tree) => !tree.attached);

  if (stale.length === 0) {
    return { bystanders, killed: [], recent };
  }

  hooks.beforeKill?.();
  const members = stale.flatMap((tree) => tree.members);
  const roots = stale.flatMap((tree) => tree.roots);

  for (const signal of ["TERM", "KILL"] as const) {
    const targets = survivors(runtime, signal === "TERM" ? roots : members);

    if (targets.length === 0) {
      break;
    }

    runtime.exec("kill", [`-${signal}`, ...targets.map((candidate) => String(candidate.pid))], {
      allowFailure: true
    });
    const deadline = Date.now() + TERM_GRACE_MS;

    while (Date.now() < deadline && survivors(runtime, members).length > 0) {
      Bun.sleepSync(100);
    }
  }

  const remaining = survivors(runtime, members);

  if (remaining.length > 0) {
    throw new MonkeError(
      `Could not stop stale process${remaining.length === 1 ? "" : "es"} in ${worktreePath}: ${remaining
        .map((candidate) => `${candidate.pid} ${candidate.command}`)
        .join(
          ", "
        )}. Stop the listed process${remaining.length === 1 ? "" : "es"} manually and retry.`
    );
  }

  return { bystanders, killed: stale, recent };
}

/**
 * The scanned processes that are still the same processes: same pid and start time, not a zombie. A
 * zombie answers `kill -0` until reaped but holds no directory; a reused pid has a different start
 * time.
 */
function survivors(runtime: Runtime, processes: WorktreeProcess[]) {
  if (processes.length === 0) {
    return [];
  }

  // A successful full table distinguishes exited PIDs from a failed targeted query.
  const states = runtime.exec("ps", ["-axo", "pid=,stat=,lstart="], { allowFailure: true });

  if (states.exitCode !== 0) {
    throw new MonkeError(
      `Cannot verify process shutdown: ${states.stderr.trim() || `ps exited ${states.exitCode}`}`
    );
  }

  const live = new Map<number, string>();

  for (const line of states.stdout.split("\n")) {
    const match = /^\s*(?<pid>\d+)\s+(?<stat>\S+)\s+(?<started>.+?)\s*$/u.exec(line);

    if (match?.groups && !match.groups.stat?.startsWith("Z")) {
      live.set(Number(match.groups.pid), match.groups.started ?? "");
    }
  }

  return processes.filter((candidate) => live.get(candidate.pid) === candidate.started);
}

export function describeTree(tree: WorktreeProcessTree) {
  const days = Math.floor(tree.ageMs / RECENT_WORKTREE_MS);
  const [root] = tree.roots;
  const extra = tree.members.length - 1;

  return `${root?.pid ?? "?"} (${days} day${days === 1 ? "" : "s"} old${extra > 0 ? `, +${extra} child${extra === 1 ? "" : "ren"}` : ""}): ${root?.command ?? ""}`;
}
