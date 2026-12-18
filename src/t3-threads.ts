import { existsSync } from "node:fs";
import path from "node:path";

import * as z from "zod";

import { errorMessage, MonkeError, ThrownValueSchema } from "./errors.ts";
import { createLogger } from "./logger.ts";
import { containsPath, resolvePhysicalPath } from "./path-identity.ts";
import { findExecutable, getHomeDirectory } from "./runtime.ts";
import type { ExecResult, Runtime } from "./types.ts";

const T3_TIMEOUT_SECONDS = 10;

const ACTIVE_THREAD_STATUSES = new Set(["preparing", "queued", "running", "starting", "waiting"]);

const IGNORABLE_LIST_ERRORS = /no t3 code project matches|no running t3 code server/iu;
const THREAD_UNAVAILABLE_ERROR = /is no longer available/iu;

const ErrnoErrorSchema = z.object({ code: z.string() });

const ThreadListEntrySchema = z.object({
  status: z.string(),
  threadId: z.string().min(1),
  title: z.string().nullable().optional()
});

const ThreadListSchema = z.array(ThreadListEntrySchema);

const ThreadDetailSchema = z.object({
  thread: z.object({
    activeRunId: z.string().nullable().optional(),
    status: z.string(),
    threadId: z.string().min(1),
    title: z.string().nullable().optional(),
    worktreePath: z.string().nullable().optional()
  })
});

const SettlementSchema = z.object({
  thread: ThreadDetailSchema.shape.thread.extend({
    activeRunId: z.string().nullable(),
    linkedPullRequest: z.object({ url: z.string() }).nullish(),
    openPullRequestCount: z.number().optional(),
    pendingBackgroundTasks: z.array(z.unknown()).optional(),
    pendingQuestionRequestIds: z.array(z.unknown()).optional(),
    pendingRequestCount: z.number(),
    pullRequestCount: z.number().optional(),
    pullRequests: z
      .array(
        z.object({
          state: z.string().nullable(),
          url: z.string(),
          watching: z.boolean()
        })
      )
      .optional(),
    settled: z.boolean()
  })
});

export interface WorktreeThreadTarget {
  sourceRoot: string;
  worktreePath: string;
}

interface BlockingThread {
  state: string;
  threadId: string;
  title: string | null | undefined;
  worktreePath: string;
}

/** Locate the `t3` CLI on PATH or at its default `~/.t3/bin/t3` install path. */
export function findT3Cli(runtime: Runtime): string | null {
  const fallback = path.join(getHomeDirectory(runtime), ".t3", "bin", "t3");

  return findExecutable("t3", runtime.env) ?? (existsSync(fallback) ? fallback : null);
}

function t3FailureDetail(result: ExecResult, ignored: RegExp) {
  if (result.timedOut) {
    return `timed out after ${T3_TIMEOUT_SECONDS}s`;
  }

  const output = `${result.stderr}\n${result.stdout}`.trim();

  return ignored.test(output) ? null : output || `exit code ${result.exitCode}`;
}

async function readThread(runtime: Runtime, t3: string, threadId: string) {
  const result = await runtime.execAsync(
    t3,
    ["thread", "show", "--messages", "0", "--json", threadId],
    { allowFailure: true, timeoutSeconds: T3_TIMEOUT_SECONDS }
  );

  if (result.exitCode !== 0 || result.timedOut) {
    const detail = t3FailureDetail(result, THREAD_UNAVAILABLE_ERROR);

    if (detail === null) {
      return null;
    }

    throw new MonkeError(`Cannot read T3 thread ${threadId}: ${detail}`);
  }

  return z
    .object({
      thread: z.looseObject({
        settled: z.boolean(),
        status: z.string(),
        threadId: z.literal(threadId)
      })
    })
    .parse(JSON.parse(result.stdout));
}

export async function isActiveVerifier(runtime: Runtime, t3: string, threadId: string) {
  const result = await readThread(runtime, t3, threadId);

  return (
    result !== null && !result.thread.settled && ACTIVE_THREAD_STATUSES.has(result.thread.status)
  );
}

/** Return null when T3 cannot identify the thread or report its settlement. */
export async function isSettledThread(runtime: Runtime, t3: string, threadId: string) {
  try {
    const result = await readThread(runtime, t3, threadId);

    if (result === null) {
      return null;
    }

    if (!result.thread.settled) {
      return false;
    }

    const { thread } = SettlementSchema.parse(result);
    const links = thread.pullRequests ?? [];

    return (
      ["completed", "idle", "cancelled", "interrupted"].includes(thread.status) &&
      thread.activeRunId === null &&
      thread.pendingRequestCount === 0 &&
      (thread.pendingBackgroundTasks?.length ?? 0) === 0 &&
      (thread.pendingQuestionRequestIds?.length ?? 0) === 0 &&
      (thread.openPullRequestCount ?? 0) === 0 &&
      links.every(
        (link) => !link.watching && (link.state === "merged" || link.state === "closed")
      ) &&
      (thread.pullRequestCount ?? 0) === links.length &&
      (!thread.linkedPullRequest ||
        links.some((link) => link.url === thread.linkedPullRequest?.url))
    );
  } catch {
    return null;
  }
}

/**
 * Refuse to remove live worktrees bound to actively running or waiting T3 Code threads.
 *
 * Skips silently when T3 Code is absent, stopped, or does not track the repo. Fails closed when a
 * listed active thread's workspace cannot be inspected.
 */
export function assertNoBlockingT3Threads(
  runtime: Runtime,
  targets: readonly WorktreeThreadTarget[]
) {
  const liveTargets = targets.filter((target) => existsSync(target.worktreePath));

  if (liveTargets.length === 0) {
    return;
  }

  const t3 = findT3Cli(runtime);

  if (t3 === null) {
    return;
  }

  const targetsBySource = new Map<string, { original: string; physical: string }[]>();

  for (const target of liveTargets) {
    const sourceRoot = resolvePhysicalPath(target.sourceRoot);
    const list = targetsBySource.get(sourceRoot) ?? [];
    list.push({
      original: target.worktreePath,
      physical: resolvePhysicalPath(target.worktreePath)
    });
    targetsBySource.set(sourceRoot, list);
  }

  const blockers: BlockingThread[] = [];

  for (const [sourceRoot, sourceTargets] of targetsBySource) {
    const threads = listProjectThreads(runtime, t3, sourceRoot);

    if (threads === null) {
      continue;
    }

    const candidates = threads.filter((entry) => ACTIVE_THREAD_STATUSES.has(entry.status));

    for (const candidate of candidates) {
      const detail = showThread(runtime, t3, candidate);

      if (detail === null) {
        continue;
      }

      const isActive =
        ACTIVE_THREAD_STATUSES.has(detail.status) ||
        (detail.activeRunId !== null && detail.activeRunId !== undefined);

      if (!isActive || !detail.worktreePath) {
        continue;
      }

      const threadWorktree = resolvePhysicalPath(detail.worktreePath);
      const matched = sourceTargets.find((target) => containsPath(target.physical, threadWorktree));

      if (matched !== undefined) {
        blockers.push({
          state: detail.status,
          threadId: detail.threadId,
          title: detail.title,
          worktreePath: matched.original
        });
      }
    }
  }

  if (blockers.length === 0) {
    return;
  }

  if (blockers.length === 1) {
    const [blocker] = blockers;

    if (blocker !== undefined) {
      throw new MonkeError(
        `Cannot chop ${blocker.worktreePath} because active T3 thread ${formatThread(blocker)} (${blocker.state}) uses it. Wait for the thread to finish, or retry with --force.`
      );
    }
  }

  const lines = blockers
    .map((blocker) => `- ${blocker.worktreePath}: ${formatThread(blocker)} (${blocker.state})`)
    .join("\n");

  throw new MonkeError(
    `Cannot chop because active T3 threads use target worktrees:\n${lines}\nWait for those threads to finish, or retry with --force.`
  );
}

function listProjectThreads(runtime: Runtime, t3: string, sourceRoot: string) {
  let result;

  try {
    result = runtime.exec(t3, ["thread", "list", "--project", sourceRoot, "--json"], {
      allowFailure: true,
      timeoutSeconds: T3_TIMEOUT_SECONDS
    });
  } catch (cause) {
    if (isMissingExecutableError(cause)) {
      return null;
    }

    createLogger(runtime).warning(
      `Could not check T3 Code threads for ${sourceRoot} (${errorMessage(ThrownValueSchema.parse(cause))}). Continuing without T3 thread check.`
    );

    return null;
  }

  if (result.timedOut || result.exitCode !== 0) {
    const detail = t3FailureDetail(result, IGNORABLE_LIST_ERRORS);

    if (detail === null) {
      return null;
    }

    createLogger(runtime).warning(
      `Could not check T3 Code threads for ${sourceRoot} (${detail}). Continuing without T3 thread check.`
    );

    return null;
  }

  try {
    return ThreadListSchema.parse(JSON.parse(result.stdout));
  } catch (cause) {
    createLogger(runtime).warning(
      `Could not parse T3 Code threads for ${sourceRoot} (${errorMessage(ThrownValueSchema.parse(cause))}). Continuing without T3 thread check.`
    );

    return null;
  }
}

function showThread(
  runtime: Runtime,
  t3: string,
  candidate: z.infer<typeof ThreadListEntrySchema>
) {
  let result;

  try {
    result = runtime.exec(t3, ["thread", "show", "--messages", "0", "--json", candidate.threadId], {
      allowFailure: true,
      timeoutSeconds: T3_TIMEOUT_SECONDS
    });
  } catch (cause) {
    throw new MonkeError(
      `Cannot chop because T3 thread ${formatThread(candidate)} could not be inspected (${errorMessage(ThrownValueSchema.parse(cause))}). Check the thread or retry with --force.`,
      { cause }
    );
  }

  if (result.timedOut || result.exitCode !== 0) {
    const detail = t3FailureDetail(result, THREAD_UNAVAILABLE_ERROR);

    if (detail === null) {
      return null;
    }

    throw new MonkeError(
      `Cannot chop because T3 thread ${formatThread(candidate)} could not be inspected (${detail}). Check the thread or retry with --force.`
    );
  }

  try {
    return ThreadDetailSchema.parse(JSON.parse(result.stdout)).thread;
  } catch (cause) {
    throw new MonkeError(
      `Cannot chop because T3 thread ${formatThread(candidate)} returned unreadable data (${errorMessage(ThrownValueSchema.parse(cause))}). Check the thread or retry with --force.`,
      { cause }
    );
  }
}

function formatThread(thread: { threadId: string; title?: string | null | undefined }) {
  return thread.title ? `"${thread.title}" (${thread.threadId})` : thread.threadId;
}

function isMissingExecutableError(cause: unknown): boolean {
  if (!(cause instanceof MonkeError)) {
    return false;
  }

  const parsed = ErrnoErrorSchema.safeParse(cause.cause);

  return parsed.success && parsed.data.code === "ENOENT";
}
