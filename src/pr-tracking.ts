import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import * as z from "zod";

import { errorMessage, MonkeError, ThrownValueSchema } from "./errors.ts";
import type { ModelPreference } from "./global-config.ts";
import { modelPreferences } from "./model-roles.ts";
import { schedulePoll, unschedulePoll } from "./poll-scheduler.ts";
import {
  findExecutable,
  getHomeDirectory,
  getMonkeHome,
  isProcessRunning,
  withScopedLockAsync
} from "./runtime.ts";
import { shellQuote } from "./shell-quote.ts";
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

const TrackedPrSchema = z.strictObject({
  checkout: z.string().refine(path.isAbsolute),
  handoffPid: z.number().int().positive().optional(),
  number: z.number().int().positive(),
  repo: z.string().min(1),
  sourceCheckout: z.string().refine(path.isAbsolute),
  thread: z.string().min(1),
  trackedAt: z.string(),
  url: z.string()
});

const TrackedPrsFileSchema = z.strictObject({
  prs: z.array(TrackedPrSchema),
  version: z.literal(1)
});

const PullRequestStateSchema = z.object({ state: z.enum(["CLOSED", "MERGED", "OPEN"]) });

type TrackedPr = z.infer<typeof TrackedPrSchema>;

/** Publish through gh, then persist tracking and schedule the post-merge poll before success. */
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

/** Detect whether gh pr create will read the PR body from standard input. */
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
    writeTrackedPrs(file, [...prs.filter((tracked) => tracked.url !== record.url), record]);
    schedulePoll(runtime);
  });
  runtime.writeStdout(`Tracking ${record.url}\n`);
}

export async function runPrsUntrack(runtime: Runtime, url: string) {
  const { url: canonicalUrl } = parsePullRequestUrl(url);

  await withTrackedPrs(runtime, (prs, file) => {
    const removed = prs.find((tracked) => tracked.url === canonicalUrl);
    const kept = prs.filter((tracked) => tracked.url !== canonicalUrl);
    writeTrackedPrs(file, kept);

    runtime.writeStdout(
      removed === undefined
        ? `Not tracked: ${canonicalUrl}\n`
        : `Untracked ${canonicalUrl} (thread ${removed.thread}, checkout ${removed.checkout})\n`
    );
    unscheduleIfIdle(runtime, kept);
  });
}

export function runPrsList(runtime: Runtime) {
  for (const tracked of readTrackedPrs(trackedPrsPath(runtime))) {
    runtime.writeStdout(`${tracked.url}\tthread ${tracked.thread}\tcheckout ${tracked.checkout}\n`);
  }
}

/**
 * Hand each externally merged PR to its thread, then drop handed-off and closed PRs. A PR whose
 * read or hand-off fails stays tracked for the next poll.
 */
export async function runPrsPoll(runtime: Runtime) {
  const tracked = readTrackedPrs(trackedPrsPath(runtime)).filter(
    (pr) => pr.handoffPid === undefined || !isProcessRunning(pr.handoffPid)
  );

  if (tracked.length > 0) {
    const t3 = resolveT3Cli(runtime);
    const results = await Promise.all(tracked.map(async (pr) => await pollPr(runtime, t3, pr)));
    const failures = results.filter((failure) => failure !== undefined);

    if (failures.length > 0) {
      throw new MonkeError(failures.join("\n"));
    }
  }

  await withTrackedPrs(runtime, (prs) => {
    unscheduleIfIdle(runtime, prs);
  });
}

async function pollPr(runtime: Runtime, t3: string, pr: TrackedPr): Promise<string | undefined> {
  const view = await runtime.execAsync("gh", ["pr", "view", pr.url, "--json", "state"], {
    allowFailure: true
  });

  if (view.exitCode !== 0) {
    return `Could not read ${pr.url}: ${view.stderr.trim()}`;
  }

  const { state } = PullRequestStateSchema.parse(JSON.parse(view.stdout));

  if (state === "OPEN") {
    return undefined;
  }

  if (state === "CLOSED") {
    await replaceTrackedPr(runtime, pr);

    return undefined;
  }

  // Keep the claim in `tracked-prs.json` so retries stay scheduled and other polls skip it.
  // Holding the lock across T3 calls would block tracking.
  const claimed = { ...pr, handoffPid: process.pid };

  if (!(await replaceTrackedPr(runtime, pr, claimed))) {
    return undefined;
  }

  const failure = await handOffPostMerge(runtime, t3, pr);
  await replaceTrackedPr(
    runtime,
    claimed,
    failure === undefined ? undefined : { ...pr, handoffPid: undefined }
  );

  return failure;
}

async function handOffPostMerge(
  runtime: Runtime,
  t3: string,
  pr: TrackedPr
): Promise<string | undefined> {
  // Post-merge is explicit-only in Codex, so the message points at its installed SKILL.md.
  const skill = path.join(
    getMonkeHome(runtime),
    "skill-registry",
    "skills",
    "internal",
    "post-merge",
    "SKILL.md"
  );

  if (!existsSync(skill)) {
    return `Could not hand off ${pr.url}: post-merge is not installed at ${skill}. Reinstall or activate monke-tools skills, then rerun mt prs poll.`;
  }

  const message = `${pr.url} was merged outside this thread. Follow ${skill} for it. Its checkout was ${pr.checkout}.`;

  const sent = await runT3HandoffCommand(runtime, t3, ["thread", "send", pr.thread, message]);

  if (sent.exitCode === 0) {
    runtime.writeStdout(`Sent post-merge for ${pr.url} to thread ${pr.thread}\n`);

    return undefined;
  }

  let preference: ModelPreference;

  try {
    [preference] = modelPreferences(runtime, "post-merge");
  } catch (cause) {
    return `Could not hand off ${pr.url}: ${errorMessage(ThrownValueSchema.parse(cause))}`;
  }

  // The thread may be gone; start the post-merge thread in the Source checkout, which T3 knows
  // as the project. A failed start can still leave a thread, so the hand-off uses the role's
  // first model and leaves retries to the next poll.
  const started = await runT3HandoffCommand(runtime, t3, [
    "thread",
    "start",
    "--title",
    `Verify #${pr.number}`,
    "--provider",
    preference.provider,
    "--model",
    preference.model,
    "--option",
    `${T3_EFFORT_OPTION[preference.provider]}=${preference.effort}`,
    pr.sourceCheckout,
    `This thread runs post-merge for ${pr.url}. Follow ${skill} for it. Its checkout was ${pr.checkout}.`
  ]);

  if (started.exitCode === 0) {
    runtime.writeStdout(`Started a thread for post-merge of ${pr.url}\n`);

    return undefined;
  }

  const failures = [sent.stderr.trim(), started.stderr.trim()].filter(Boolean);

  return `Could not hand off ${pr.url}: ${failures.join(" ")}`.trim();
}

async function runT3HandoffCommand(runtime: Runtime, t3: string, args: string[]) {
  try {
    return await runtime.execAsync(t3, args, {
      allowFailure: true,
      timeoutSeconds: T3_TIMEOUT_SECONDS
    });
  } catch (cause) {
    return { exitCode: -1, stderr: errorMessage(ThrownValueSchema.parse(cause)), stdout: "" };
  }
}

function resolveT3Cli(runtime: Runtime) {
  const fallback = path.join(getHomeDirectory(runtime), ".t3", "bin", "t3");
  const t3 = findExecutable("t3", runtime.env) ?? (existsSync(fallback) ? fallback : null);

  if (t3 === null) {
    throw new MonkeError(
      `T3 Code CLI not found on PATH or at ${fallback}. Install T3 Code or add t3 to PATH, then rerun mt prs poll.`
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
  const temporary = `${file}.${process.pid}.tmp`;
  mkdirSync(path.dirname(file), { recursive: true });

  try {
    writeFileSync(temporary, JSON.stringify(TrackedPrsFileSchema.parse({ prs, version: 1 })), {
      mode: 0o600
    });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function withTrackedPrs<T>(runtime: Runtime, action: (prs: TrackedPr[], file: string) => T) {
  return withScopedLockAsync(getMonkeHome(runtime), "tracked-prs", () => {
    const file = trackedPrsPath(runtime);

    return action(readTrackedPrs(file), file);
  });
}

/** Leave newer registrations and explicit removals intact across GitHub reads and T3 calls. */
function replaceTrackedPr(runtime: Runtime, expected: TrackedPr, replacement?: TrackedPr) {
  return withTrackedPrs(runtime, (prs, file) => {
    const index = prs.findIndex((pr) => isDeepStrictEqual(pr, expected));

    if (index === -1) {
      return false;
    }

    if (replacement) {
      prs[index] = replacement;
    } else {
      prs.splice(index, 1);
    }

    writeTrackedPrs(file, prs);

    return true;
  });
}

/**
 * Call inside `withTrackedPrs` so unscheduling cannot race with `runPrsTrack`. Call last because
 * launchd can stop a poll that unloads itself.
 */
function unscheduleIfIdle(runtime: Runtime, prs: TrackedPr[]) {
  if (prs.length === 0) {
    unschedulePoll(runtime);
  }
}
