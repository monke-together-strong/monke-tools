import { ok } from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import * as z from "zod";

import { readRepositoryName } from "./cleanup-eligibility.ts";
import { errorMessage, MonkeError, ThrownValueSchema } from "./errors.ts";
import type { ModelPreference } from "./global-config.ts";
import { modelPreferences } from "./model-roles.ts";
import { schedulePoll, unschedulePoll } from "./poll-scheduler.ts";
import { replacePrivateFile } from "./private-file.ts";
import { cleanMergedPr, isRoutinePr, MergedPrSchema } from "./routine-pr.ts";
import {
  getHomeDirectory,
  getMonkeHome,
  isProcessRunning,
  withScopedLockAsync
} from "./runtime.ts";
import { shellQuote } from "./shell-quote.ts";
import { findT3Cli, isActiveVerifier, isSettledThread } from "./t3-threads.ts";
import type { Runtime } from "./types.ts";

const T3_TIMEOUT_SECONDS = 60;

// T3 Code names the effort option per provider and ignores an unknown one at thread start.
const T3_EFFORT_OPTION = {
  antigravity: "thought_level",
  claudeAgent: "effort",
  codex: "reasoningEffort"
} satisfies Record<ModelPreference["provider"], string>;

const PULL_REQUEST_URL =
  /^https:\/\/github\.com\/(?<owner>[^/\s]+)\/(?<name>[^/\s]+)\/pull\/(?<number>\d+)\/?$/u;

const PR_CREATE_LONG_VALUE_OPTION =
  /^(?<flag>--(?:assignee|attach|base|body|body-file|head|label|milestone|project|recover|repo|reviewer|template|title))(?<inline>=.*)?$/u;

const PR_CREATE_SHORT_VALUE_OPTION = /^(?<flag>-[defw]*[aBbFHlmpRrTt])(?<inline>.*)$/u;
const LEADING_EQUALS = /^=/u;

const CLEARED_GIT_ENV = {
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_DIR: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_WORK_TREE: undefined
} as const;

const TrackedPrSchema = z
  .strictObject({
    base: z.string().min(1).optional(),
    baseChecked: z.boolean().optional(),
    batch: z.object({ id: z.uuid(), thread: z.string().min(1) }).optional(),
    checkout: z.string().refine(path.isAbsolute),
    handoffPid: z.number().int().positive().optional(),
    number: z.number().int().positive(),
    repo: z.string().min(1),
    sourceCheckout: z.string().refine(path.isAbsolute),
    thread: z.string().min(1),
    trackedAt: z.string(),
    url: z.string()
  })
  .refine((pr) => !pr.batch || pr.base !== undefined, "A post-merge batch needs a base branch.");

const TrackedPrsFileSchema = z.strictObject({
  prs: z.array(TrackedPrSchema),
  version: z.literal(1)
});

const PullRequestStateSchema = z.discriminatedUnion("state", [
  MergedPrSchema,
  z.object({ state: z.enum(["CLOSED", "OPEN"]) })
]);

type TrackedPr = z.infer<typeof TrackedPrSchema>;

/** A PR can be published even if tracking or poll setup fails. */
export async function runPrsCreate(
  runtime: Runtime,
  args: string[],
  options: { checkout: string; thread: string }
) {
  const checkout = gitOutput(runtime, path.resolve(runtime.cwd, options.checkout), [
    "rev-parse",
    "--show-toplevel"
  ]);

  const gitDir = gitOutput(runtime, checkout, ["rev-parse", "--absolute-git-dir"]);

  // Keep gh in the invocation directory so relative file flags and inline Markdown image paths
  // resolve against the same base while Git targets the selected checkout.
  const created = await runtime.execAsync("gh", ["pr", "create", ...args], {
    allowFailure: true,
    cwd: runtime.cwd,
    env: {
      ...CLEARED_GIT_ENV,
      GIT_DIR: gitDir,
      GIT_WORK_TREE: checkout
    },
    stdin: readsBodyFromStdin(args) ? await Bun.stdin.text() : undefined
  });

  const output = created.stdout.trim();

  const failure =
    created.exitCode === 0
      ? undefined
      : created.stderr.trim() || `exit status ${created.exitCode} with no error output`;

  // gh can print a newly created PR's URL even when it exits with an error.
  if (failure !== undefined && !PULL_REQUEST_URL.test(output)) {
    throw new MonkeError(`gh pr create failed: ${failure}`);
  }

  const { url } = parsePullRequestUrl(output);
  const ghFailure = failure === undefined ? "" : `gh pr create also failed: ${failure}\n`;

  try {
    await runPrsTrack(runtime, url, { ...options, checkout });
  } catch (cause) {
    throw new MonkeError(
      `Created ${url}, but post-merge tracking is incomplete: ${errorMessage(ThrownValueSchema.parse(cause))}\n${
        ghFailure
      }Retry tracking with mt prs track ${url} --thread ${shellQuote(options.thread)} --checkout ${shellQuote(checkout)}`,
      { cause }
    );
  }

  if (failure !== undefined) {
    throw new MonkeError(
      `Created and tracked ${url}, but gh pr create failed: ${failure}\nOpen the PR to address the error.`
    );
  }
}

function readsBodyFromStdin(args: string[]) {
  let stdin = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === undefined || arg === "--") {
      break;
    }

    // Consume other string options too: a title or body can itself look like a file flag.
    const long = PR_CREATE_LONG_VALUE_OPTION.exec(arg)?.groups;
    const short = PR_CREATE_SHORT_VALUE_OPTION.exec(arg)?.groups;
    const option = long ?? short;

    if (option === undefined) {
      continue;
    }

    const inline = option.inline ?? "";
    const rawFlag = option.flag ?? "";
    const valueIndex = inline ? index : index + 1;

    if (!inline) {
      index += 1;
    }

    const value = inline ? inline.replace(LEADING_EQUALS, "") : args[valueIndex];

    if (value === undefined) {
      continue;
    }

    const flag = long === undefined ? rawFlag.slice(-1) : rawFlag;

    if (flag === "--body-file" || flag === "F") {
      stdin = value === "-";
    }
  }

  return stdin;
}

export async function runPrsTrack(
  runtime: Runtime,
  url: string,
  options: { checkout: string; thread: string }
) {
  const pullRequest = parsePullRequestUrl(url);
  const requestedCheckout = path.resolve(runtime.cwd, options.checkout);

  if (!existsSync(requestedCheckout)) {
    throw new MonkeError(`Checkout does not exist: ${requestedCheckout}`);
  }

  const checkout = gitOutput(runtime, requestedCheckout, ["rev-parse", "--show-toplevel"]);

  // Git lists the Source checkout first; that is the folder T3 Code knows as the project.
  const worktrees = gitOutput(runtime, checkout, ["worktree", "list", "--porcelain"]);
  const sourceCheckout = /^worktree (?<path>.+)$/mu.exec(worktrees)?.groups?.path ?? checkout;

  const record: TrackedPr = {
    ...pullRequest,
    checkout,
    sourceCheckout,
    thread: options.thread,
    trackedAt: new Date().toISOString()
  };

  await withTrackedPrs(runtime, (prs, file) => {
    writeTrackedPrs(file, [
      ...prs.filter((tracked) => !isSamePullRequest(tracked, record)),
      record
    ]);
    schedulePoll(runtime);
  });
  runtime.writeStdout(`Tracking ${record.url}\n`);
}

export async function runPrsUntrack(runtime: Runtime, url: string) {
  const pullRequest = parsePullRequestUrl(url);

  await withTrackedPrs(runtime, (prs, file) => {
    const removed = prs.find((tracked) => isSamePullRequest(tracked, pullRequest));
    const kept = prs.filter((tracked) => !isSamePullRequest(tracked, pullRequest));
    writeTrackedPrs(file, kept);

    runtime.writeStdout(
      removed === undefined
        ? `Not tracked: ${pullRequest.url}\n`
        : `Untracked ${pullRequest.url} (thread ${removed.thread}, checkout ${removed.checkout})\n`
    );
    unscheduleIfIdle(runtime, kept);
  });
}

export function runPrsList(runtime: Runtime) {
  for (const tracked of readTrackedPrs(trackedPrsPath(runtime))) {
    runtime.writeStdout(
      `${tracked.url}\tthread ${tracked.thread}\tcheckout ${tracked.checkout}${tracked.batch ? `\tbatch ${tracked.batch.id}\tverifier ${tracked.batch.thread}\t${tracked.baseChecked ? "base checked" : "check base"}` : ""}\n`
    );
  }
}

interface Merge {
  pr: TrackedPr;
  view: z.infer<typeof MergedPrSchema>;
}

function groupKey(pr: TrackedPr, base: string) {
  return JSON.stringify([pr.repo.toLowerCase(), base]);
}

function isClaimed(pr: TrackedPr) {
  return pr.handoffPid !== undefined && isProcessRunning(pr.handoffPid);
}

async function readPr(runtime: Runtime, pr: TrackedPr) {
  const response = await runtime.execAsync("gh", [
    "pr",
    "view",
    pr.url,
    "--json",
    "state,baseRefName,body,changedFiles,headRefName,headRefOid,isCrossRepository,mergeCommit"
  ]);

  return PullRequestStateSchema.parse(JSON.parse(response.stdout));
}

export async function runPrsPoll(runtime: Runtime) {
  const pending = readTrackedPrs(trackedPrsPath(runtime)).filter(
    (pr) => !pr.batch && !isClaimed(pr)
  );

  const failures: string[] = [];
  const merges: Merge[] = [];
  await Promise.all(
    pending.map(async (pr) => {
      try {
        const view = await readPr(runtime, pr);

        if (view.state === "CLOSED") {
          await dropClosedPr(runtime, pr);
        }

        if (view.state === "MERGED") {
          merges.push({ pr, view });
        }
      } catch (cause) {
        failures.push(`Could not read ${pr.url}: ${errorMessage(ThrownValueSchema.parse(cause))}`);
      }
    })
  );

  for (const [key, group] of Map.groupBy(merges, ({ pr, view }) =>
    groupKey(pr, view.baseRefName)
  )) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- Separate bases can share the same checkout.
      await processGroup(runtime, key, group);
    } catch (cause) {
      failures.push(
        `Could not hand off ${group.map((m) => m.pr.url).join(", ")}: ${errorMessage(ThrownValueSchema.parse(cause))}`
      );
    }
  }

  if (failures.length) {
    throw new MonkeError(failures.join("\n"));
  }

  await withTrackedPrs(runtime, (prs) => {
    unscheduleIfIdle(runtime, prs);
  });
}

// Claim the group under lock so overlapping polls cannot split or duplicate its handoff.
async function claimGroup(runtime: Runtime, key: string, group: Merge[]) {
  return await withTrackedPrs(runtime, (prs, file) => {
    const existing = prs.filter((p) => p.base !== undefined && groupKey(p, p.base) === key);

    if (existing.some(isClaimed)) {
      return [];
    }

    const claimed: Merge[] = [];

    for (const { pr, view } of group) {
      const current = prs.find((p) => isDeepStrictEqual(p, pr));

      if (!current) {
        continue;
      }

      current.base = view.baseRefName;

      current.handoffPid = process.pid;
      claimed.push({ pr: current, view });
    }

    writeTrackedPrs(file, prs);

    return claimed;
  });
}

// Append in tracked-prs.json instead of messaging the verifier thread, which could answer a pending question.
async function appendToActiveBatch(
  runtime: Runtime,
  t3: string,
  key: string,
  handoff: TrackedPr[],
  checked: Set<string>
) {
  const batches = new Map<string, NonNullable<TrackedPr["batch"]>>();

  for (const pr of readTrackedPrs(trackedPrsPath(runtime))) {
    if (pr.batch && pr.base && groupKey(pr, pr.base) === key) {
      batches.set(pr.batch.id, pr.batch);
    }
  }

  const candidates = await Promise.all(
    [...batches.values()].map(async (batch) =>
      (await isActiveVerifier(runtime, t3, batch.thread)) ? batch : undefined
    )
  );

  return await withTrackedPrs(runtime, (prs, file) => {
    const batch = candidates.find(
      (candidate) => candidate && prs.some((p) => p.batch?.id === candidate.id)
    );

    if (!batch) {
      return false;
    }

    for (const p of prs) {
      if (handoff.some((pr) => isDeepStrictEqual(pr, p))) {
        delete p.handoffPid;
        p.batch = batch;
        p.baseChecked = checked.has(p.sourceCheckout);
      }
    }

    writeTrackedPrs(file, prs);

    return true;
  });
}

async function processGroup(runtime: Runtime, key: string, group: Merge[]) {
  const claimed = await claimGroup(runtime, key, group);

  if (!claimed.length) {
    return;
  }

  const cleaned = new Set<string>();
  const checked = new Set<string>();
  const handoff: TrackedPr[] = [];
  let batch: TrackedPr["batch"];

  try {
    const t3 = resolveT3Cli(runtime);

    const sources = Map.groupBy(claimed, (m) => m.pr.sourceCheckout);
    await Promise.all(
      [...sources].map(async ([source, merges]) => {
        const [first] = merges;

        ok(first);

        const baseChecked = await updateBase(runtime, source, first);

        if (baseChecked) {
          checked.add(source);
        }

        const settled = new Map<string, Promise<boolean | null>>();
        await Promise.all(
          merges.map(async ({ pr, view }) => {
            if (!baseChecked || !(await isRoutinePr(runtime, pr, view))) {
              handoff.push(pr);

              return;
            }

            // T3 owns auto-settlement. Leave protected work pending until it settles.
            const settlement = settled.get(pr.thread) ?? isSettledThread(runtime, t3, pr.thread);
            settled.set(pr.thread, settlement);

            const settledThread = await settlement;

            if (settledThread === null) {
              handoff.push(pr);
            }

            if (!settledThread) {
              return;
            }

            const others = readTrackedPrs(trackedPrsPath(runtime));

            if (!others.some((p) => isDeepStrictEqual(p, pr))) {
              return;
            }

            const conflict = others.some(
              (p) =>
                p.url !== pr.url &&
                (p.checkout === pr.checkout ||
                  (p.thread === pr.thread && !claimed.some((m) => isDeepStrictEqual(m.pr, p))))
            );

            if (!conflict && cleanMergedPr(runtime, pr, view) === null) {
              cleaned.add(pr.url);
            } else {
              handoff.push(pr);
            }
          })
        );
      })
    );

    if (handoff.length && !(await appendToActiveBatch(runtime, t3, key, handoff, checked))) {
      const id = crypto.randomUUID();

      const thread = await handOffPostMerge(
        runtime,
        t3,
        handoff.map((pr) => ({ ...pr, baseChecked: checked.has(pr.sourceCheckout) })),
        id
      );

      batch = { id, thread };
    }
  } finally {
    await withTrackedPrs(runtime, (prs, file) => {
      const keep = prs.filter((p) => {
        const merge = claimed.find((m) => isDeepStrictEqual(m.pr, p));

        if (!merge) {
          return true;
        }

        if (cleaned.has(p.url)) {
          return false;
        }

        delete p.handoffPid;

        if (batch && handoff.includes(merge.pr)) {
          p.batch = batch;
          p.baseChecked = checked.has(p.sourceCheckout);
        }

        return true;
      });

      writeTrackedPrs(file, keep);
    });
  }
}

async function updateBase(runtime: Runtime, cwd: string, { pr, view }: Merge) {
  try {
    if (readRepositoryName(runtime, cwd)?.toLowerCase() !== pr.repo.toLowerCase()) {
      return false;
    }

    const options = { cwd, env: CLEARED_GIT_ENV, timeoutSeconds: 60 };
    const base = `refs/remotes/origin/${view.baseRefName}`;
    await runtime.execAsync(
      "git",
      ["fetch", "origin", `+refs/heads/${view.baseRefName}:${base}`],
      options
    );

    if (
      gitOutput(runtime, cwd, ["branch", "--show-current"]) === view.baseRefName &&
      !gitOutput(runtime, cwd, ["status", "--porcelain"])
    ) {
      await runtime.execAsync("git", ["merge", "--ff-only", base], options);
    }

    return true;
  } catch {
    return false;
  }
}

function describePr(pr: TrackedPr) {
  return `${pr.url} (original thread ${pr.thread}, checkout ${pr.checkout}, Source checkout ${pr.sourceCheckout}, ${pr.baseChecked ? "base checked" : "check base"})`;
}

async function handOffPostMerge(runtime: Runtime, t3: string, prs: TrackedPr[], id: string) {
  const [first] = prs;

  ok(first);

  const skill = path.join(
    getMonkeHome(runtime),
    "skill-registry",
    "skills",
    "internal",
    "post-merge",
    "SKILL.md"
  );

  if (!existsSync(skill)) {
    throw new MonkeError(
      `Post-merge is not installed at ${skill}. Reinstall or activate monke-tools skills, then rerun mt prs poll.`
    );
  }

  const message = [
    `Run post-merge in this thread using ${skill} for --batch ${id}:`,
    ...prs.map(describePr)
  ].join("\n");

  // A timed-out start may still create a thread. Leave retries to the next poll.
  const [preference] = modelPreferences(runtime, "post-merge");

  const started = await runtime.execAsync(
    t3,
    [
      "thread",
      "start",
      "--title",
      prs.length === 1 ? `Verify #${first.number}` : `Verify ${prs.length} merges on ${first.base}`,
      "--provider",
      preference.provider,
      "--model",
      preference.model,
      "--option",
      `${T3_EFFORT_OPTION[preference.provider]}=${preference.effort}`,
      first.sourceCheckout,
      message
    ],
    { timeoutSeconds: T3_TIMEOUT_SECONDS }
  );

  const thread = z.string().trim().min(1).parse(started.stdout);
  runtime.writeStdout(`Started a thread for post-merge of ${prs.map((pr) => pr.url).join(", ")}\n`);

  return thread;
}

function selectBatch(prs: TrackedPr[], batch: string, urls: string[]) {
  const selected = new Set<TrackedPr>();

  for (const url of urls) {
    const pullRequest = parsePullRequestUrl(url);

    const member = prs.find((pr) => pr.batch?.id === batch && isSamePullRequest(pr, pullRequest));

    if (!member) {
      throw new MonkeError(`${url} is not in batch ${batch}.`);
    }

    selected.add(member);
  }

  return [...selected];
}

export async function runPrsCleanup(runtime: Runtime, batch: string, urls: string[]) {
  const members = selectBatch(readTrackedPrs(trackedPrsPath(runtime)), batch, urls);
  const t3 = resolveT3Cli(runtime);
  const settled = new Map<string, Promise<boolean | null>>();
  await Promise.all(
    members.map(async (pr) => {
      const settlement = settled.get(pr.thread) ?? isSettledThread(runtime, t3, pr.thread);
      settled.set(pr.thread, settlement);
      let retained;

      try {
        retained = await cleanBatchMember(runtime, batch, pr, settlement);
      } catch (cause) {
        retained = errorMessage(ThrownValueSchema.parse(cause));
      }

      runtime.writeStdout(
        retained === null ? `Cleaned ${pr.url}\n` : `Retained ${pr.url} (${retained})\n`
      );
    })
  );
}

/** Return why the PR's checkout was kept, or null once it is gone. */
async function cleanBatchMember(
  runtime: Runtime,
  batch: string,
  pr: TrackedPr,
  settlement: Promise<boolean | null>
) {
  const settled = await settlement;

  if (settled === null) {
    return `T3 cannot report whether original thread ${pr.thread} is settled`;
  }

  if (!settled) {
    return `original thread ${pr.thread} is unsettled or has open work`;
  }

  const view = await readPr(runtime, pr);

  if (view.state !== "MERGED") {
    return `the PR is ${view.state}`;
  }

  if (view.baseRefName !== pr.base) {
    return `the PR merged into ${view.baseRefName}, not ${pr.base}`;
  }

  const current = readTrackedPrs(trackedPrsPath(runtime));

  if (!current.some((p) => isDeepStrictEqual(p, pr))) {
    return "its tracking entry changed during cleanup";
  }

  const sharing = current.find(
    (p) =>
      p.url !== pr.url &&
      (p.checkout === pr.checkout || (p.thread === pr.thread && p.batch?.id !== batch))
  );

  return sharing
    ? `${sharing.url} shares its checkout or original thread`
    : cleanMergedPr(runtime, pr, view);
}

// Acknowledgement and discovery of arrivals share one lock with appendToActiveBatch.
export async function runPrsFinish(runtime: Runtime, batch: string, urls: string[]) {
  await withTrackedPrs(runtime, (prs, file) => {
    const completed = new Set(selectBatch(prs, batch, urls).map((pr) => pr.url));
    const keep = prs.filter((pr) => !completed.has(pr.url));
    writeTrackedPrs(file, keep);

    for (const pr of keep) {
      if (pr.batch?.id === batch) {
        runtime.writeStdout(`${describePr(pr)}\n`);
      }
    }

    unscheduleIfIdle(runtime, keep);
  });
}

function resolveT3Cli(runtime: Runtime) {
  const t3 = findT3Cli(runtime);

  if (t3 === null) {
    const fallback = path.join(getHomeDirectory(runtime), ".t3", "bin", "t3");

    throw new MonkeError(
      `T3 Code CLI not found on PATH or at ${fallback}. Install T3 Code or add t3 to PATH, then retry.`
    );
  }

  return t3;
}

function parsePullRequestUrl(url: string) {
  const match = PULL_REQUEST_URL.exec(url);
  const { name, number, owner } = match?.groups ?? {};

  if (name === undefined || number === undefined || owner === undefined) {
    throw new MonkeError(`Expected a GitHub pull request URL, got ${url}`);
  }

  return {
    number: Number(number),
    repo: `${owner}/${name}`,
    url: `https://github.com/${owner}/${name}/pull/${number}`
  };
}

/** GitHub owner and repo names ignore letter case. */
function isSamePullRequest(
  left: Pick<TrackedPr, "number" | "repo">,
  right: Pick<TrackedPr, "number" | "repo">
) {
  return left.number === right.number && left.repo.toLowerCase() === right.repo.toLowerCase();
}

function gitOutput(runtime: Runtime, cwd: string, args: string[]) {
  return runtime.exec("git", args, { cwd, env: CLEARED_GIT_ENV }).stdout.trim();
}

function trackedPrsPath(runtime: Runtime) {
  return path.join(getMonkeHome(runtime), "tracked-prs.json");
}

function readTrackedPrs(file: string): TrackedPr[] {
  if (!existsSync(file)) {
    return [];
  }

  return TrackedPrsFileSchema.parse(JSON.parse(readFileSync(file, "utf-8"))).prs;
}

function writeTrackedPrs(file: string, prs: TrackedPr[]) {
  replacePrivateFile(file, JSON.stringify(TrackedPrsFileSchema.parse({ prs, version: 1 })));
}

function withTrackedPrs<T>(runtime: Runtime, action: (prs: TrackedPr[], file: string) => T) {
  return withScopedLockAsync(getMonkeHome(runtime), "tracked-prs", () => {
    const file = trackedPrsPath(runtime);

    return action(readTrackedPrs(file), file);
  });
}

/** Leave newer registrations and explicit removals intact across the GitHub read. */
function dropClosedPr(runtime: Runtime, expected: TrackedPr) {
  return withTrackedPrs(runtime, (prs, file) => {
    const index = prs.findIndex((pr) => isDeepStrictEqual(pr, expected));

    if (index === -1) {
      return false;
    }

    prs.splice(index, 1);

    writeTrackedPrs(file, prs);

    return true;
  });
}

/**
 * Call inside `withTrackedPrs` so unscheduling cannot race with `runPrsTrack`. Call last because
 * launchd can stop a poll that unloads itself.
 */
function unscheduleIfIdle(runtime: Runtime, prs: TrackedPr[]) {
  if (prs.every((pr) => pr.batch)) {
    unschedulePoll(runtime);
  }
}
