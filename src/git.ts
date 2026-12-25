import { existsSync } from "node:fs";
import path from "node:path";

import { MonkeError } from "./errors.ts";
import { resolvePhysicalPath, samePath } from "./path-identity.ts";
import { findRecordedSessionOwner } from "./session-state-store.ts";
import { shellQuote } from "./shell-quote.ts";
import type { Runtime, SessionState } from "./types.ts";

export interface WorktreeEntry {
  branch: string | null;
  /** Null when unlocked; otherwise the optional Git worktree lock reason. */
  locked: string | null;
  path: string;
  prunable: boolean;
}

export function describeSessionBranchMismatch(session: string, branch: string | null) {
  if (branch === session) {
    return null;
  }

  return branch === null ? "is detached" : `is on branch ${branch} instead of ${session}`;
}

export interface DefaultBranchRef {
  branch: "main" | "master";
  /** Full Git ref, such as `refs/remotes/origin/main`. */
  ref: string;
  source: "origin" | "local";
}

/** A checkout supplying commits and edits, distinct from canonical repository identity. */
export interface CheckoutSource {
  checkoutRoot: string;
  headCommit: string;
  headRef?: string;
}

export function resolveCheckoutSource(runtime: Runtime, checkoutRoot: string): CheckoutSource {
  const ref = runtime.exec("git", ["symbolic-ref", "--quiet", "HEAD"], {
    allowFailure: true,
    cwd: checkoutRoot
  });

  return {
    checkoutRoot,
    headCommit: runGit(runtime, checkoutRoot, ["rev-parse", "HEAD"]).trim(),
    headRef: ref.exitCode === 0 ? ref.stdout.trim() : undefined
  };
}

/** One Git command and its directory, so callers can run it ahead of the check that needs it. */
export interface GitRead {
  args: string[];
  cwd: string;
}

const REPO_CONTEXT_QUERIES = [
  ["--show-toplevel"],
  ["--git-common-dir"],
  ["--symbolic-full-name", "HEAD"]
] as const;

/** The Git read behind {@link resolveRepoContext}. */
export function repoContextRead(cwd: string) {
  return revParseRead(cwd, REPO_CONTEXT_QUERIES);
}

/** The Git read behind {@link listWorktrees}. */
export function worktreeListRead(sourceRoot: string): GitRead {
  return { args: ["worktree", "list", "--porcelain"], cwd: sourceRoot };
}

interface ResolveRepoContextOptions {
  /** Allow `sessionName: null` for a linked worktree with no recorded owner. */
  allowOrdinaryWorktree?: boolean;
  allowSessionBranchMismatch?: boolean;
  inferSessionName?: boolean;
}

export function resolveRepoContext(
  runtime: Runtime,
  cwd: string = runtime.cwd,
  home?: string | null,
  options: ResolveRepoContextOptions = {}
) {
  const [worktreeRoot, gitCommonDir, headRef] = revParse(runtime, cwd, REPO_CONTEXT_QUERIES);

  const currentBranch = headRef.replace(/^refs\/heads\//u, "");
  const sourceRoot = path.dirname(gitCommonDir);
  const isSourceCheckout = path.normalize(worktreeRoot) === path.normalize(sourceRoot);
  const shouldInferSessionName = options.inferSessionName ?? true;
  let sessionName: string | null = null;

  if (!isSourceCheckout && shouldInferSessionName) {
    if (!home) {
      throw new MonkeError("Unable to infer the current Session without a Monke home");
    }

    sessionName = inferSessionNameForContext(home, sourceRoot, worktreeRoot, currentBranch, {
      allowOrdinaryWorktree: options.allowOrdinaryWorktree ?? false,
      allowSessionBranchMismatch: options.allowSessionBranchMismatch ?? false
    });
  }

  return {
    currentBranch,
    cwd,
    gitCommonDir,
    isSourceCheckout,
    sessionName,
    sourceRoot,
    worktreeRoot
  };
}

function inferSessionNameForContext(
  home: string,
  sourceRoot: string,
  worktreeRoot: string,
  branch: string,
  options: {
    allowOrdinaryWorktree: boolean;
    allowSessionBranchMismatch: boolean;
  }
) {
  const expectedRoot = getExpectedSessionRoot(home, sourceRoot);
  const relativeSessionPath = path.relative(expectedRoot, worktreeRoot);
  let sessionName = toSessionPath(relativeSessionPath);

  if (options.allowOrdinaryWorktree || isOutsideExpectedRoot(relativeSessionPath)) {
    const owner = findRecordedSessionOwner(home, sourceRoot, worktreeRoot);

    if (owner !== null) {
      sessionName = owner.session;
    } else if (options.allowOrdinaryWorktree) {
      return null;
    } else {
      throw new MonkeError(
        branch === "HEAD"
          ? `Linked worktree ${worktreeRoot} is not a Session worktree. Check out a branch in it, then run mt materialize there to adopt it.`
          : `Linked worktree ${worktreeRoot} is not a Session worktree. Run mt materialize inside it to adopt it into Session "${branch}".`
      );
    }
  }

  if (sessionName !== branch && !options.allowSessionBranchMismatch) {
    throw new MonkeError(
      `Expected linked worktree Session "${sessionName}" to match current branch "${branch}". Check out branch "${sessionName}" in ${worktreeRoot} before retrying.`
    );
  }

  return sessionName;
}

export function getExpectedSessionRoot(home: string, sourceRoot: string) {
  return path.join(resolvePhysicalPath(home), "worktrees", path.basename(sourceRoot));
}

function isOutsideExpectedRoot(relativeSessionPath: string) {
  return (
    !relativeSessionPath ||
    relativeSessionPath.startsWith("..") ||
    path.isAbsolute(relativeSessionPath)
  );
}

export function resolveGitRepoRoot(runtime: Runtime, checkoutPath: string) {
  return runGit(runtime, checkoutPath, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel"
  ]).trim();
}

export function listWorktrees(runtime: Runtime, sourceRoot: string) {
  const output = runGit(runtime, sourceRoot, worktreeListRead(sourceRoot).args);
  const entries: WorktreeEntry[] = [];
  let current: Partial<WorktreeEntry> = {};

  for (const line of output.split("\n")) {
    if (!line.trim()) {
      appendWorktreeEntry(entries, current);
      current = {};
      continue;
    }

    if (line.startsWith("worktree ")) {
      current.path = line.slice("worktree ".length);
      continue;
    }

    if (line.startsWith("branch refs/heads/")) {
      current.branch = line.slice("branch refs/heads/".length);
      continue;
    }

    if (line.startsWith("prunable")) {
      current.prunable = true;
      continue;
    }

    if (line === "locked" || line.startsWith("locked ")) {
      current.locked = line.slice("locked".length).trim();
    }
  }

  appendWorktreeEntry(entries, current);

  return entries;
}

export function removeWorktree(
  runtime: Runtime,
  sourceRoot: string,
  worktreePath: string,
  options: { force: boolean }
) {
  runtime.exec("git", ["worktree", "remove", ...(options.force ? ["--force"] : []), worktreePath], {
    cwd: sourceRoot
  });
}

function appendWorktreeEntry(entries: WorktreeEntry[], current: Partial<WorktreeEntry>) {
  if (!current.path) {
    return;
  }

  entries.push({
    branch: current.branch ?? null,
    locked: current.locked ?? null,
    path: current.path,
    prunable: current.prunable ?? false
  });
}

export function branchExists(runtime: Runtime, sourceRoot: string, branch: string) {
  const result = runtime.exec("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    allowFailure: true,
    cwd: sourceRoot
  });

  return result.exitCode === 0;
}

/**
 * Resolve main or master for one source repo, preferring origin's refs. With refresh, a failed
 * fetch falls back to local branches only.
 */
export function resolveDefaultBranchRef(
  runtime: Runtime,
  sourceRoot: string,
  options: { refresh?: boolean } = {}
) {
  const shouldRefresh = options.refresh ?? true;

  const localCandidates: DefaultBranchRef[] = [
    { branch: "main", ref: "refs/heads/main", source: "local" },
    { branch: "master", ref: "refs/heads/master", source: "local" }
  ];

  const originCandidates: DefaultBranchRef[] = [
    { branch: "main", ref: "refs/remotes/origin/main", source: "origin" },
    { branch: "master", ref: "refs/remotes/origin/master", source: "origin" }
  ];

  let candidates = localCandidates;

  if (shouldRefresh) {
    const fetchResult = runtime.exec("git", ["fetch", "--prune", "origin"], {
      allowFailure: true,
      cwd: sourceRoot
    });

    if (fetchResult.exitCode === 0) {
      candidates = [...originCandidates, ...localCandidates];
    }
  } else {
    candidates = [...originCandidates, ...localCandidates];
  }

  for (const candidate of candidates) {
    if (refExists(runtime, sourceRoot, candidate.ref)) {
      return candidate;
    }
  }

  throw new MonkeError(
    `No main or master branch found for ${sourceRoot}. Check the local branches and the origin remote.`
  );
}

export interface PinnedStartRef {
  /** Commit the Session branch starts from. */
  pinnedRef: string;
  /** Full name of a shared ref that resolves to `pinnedRef`; otherwise `pinnedRef` itself. */
  ref: string;
}

/** Shared refs that resolve the same way inside every worktree of the repository. */
const SHARED_REF_PATTERN = /^refs\/(?:heads|remotes|tags)\//u;

/**
 * Fixed scratch ref for a targeted start-ref fetch. A fixed name is safe because Spawn runs under
 * the Monke global lock.
 */
const START_REF_FETCH_REF = "refs/monke/spawn-start";

/**
 * A local name wins over a same-named origin branch. Fetch the requested ref directly when the
 * normal origin fetch misses it. Throws if neither lookup resolves.
 */
export function resolveStartRef(
  runtime: Runtime,
  sourceRoot: string,
  name: string
): PinnedStartRef {
  if (name.startsWith("-")) {
    throw new MonkeError(`--from ref "${name}" must not begin with "-"`);
  }

  runtime.exec("git", ["fetch", "--prune", "origin"], { allowFailure: true, cwd: sourceRoot });

  for (const candidate of [name, `refs/remotes/origin/${name}`]) {
    const pinnedRef = resolveCommit(runtime, sourceRoot, candidate);

    if (pinnedRef !== undefined) {
      const fullName = runtime.exec("git", ["rev-parse", "--symbolic-full-name", candidate], {
        allowFailure: true,
        cwd: sourceRoot
      });

      const ref = fullName.stdout.trim();

      // Record the name only if every worktree shares it and it still resolves to the pinned
      // commit. HEAD and refs/bisect/* are per-worktree, and a branch named like another
      // commit's full SHA resolves elsewhere.
      const portable =
        SHARED_REF_PATTERN.test(ref) && resolveCommit(runtime, sourceRoot, ref) === pinnedRef;

      return { pinnedRef, ref: portable ? ref : pinnedRef };
    }
  }

  const pinnedRef = fetchStartCommit(runtime, sourceRoot, name);

  if (pinnedRef === undefined) {
    throw new MonkeError(
      `Could not resolve --from ref "${name}" locally or on origin for ${sourceRoot}. Check the ref name or fetch it first.`
    );
  }

  return { pinnedRef, ref: pinnedRef };
}

function fetchStartCommit(runtime: Runtime, sourceRoot: string, name: string) {
  const fetched = runtime.exec(
    "git",
    [
      "fetch",
      "--no-tags",
      "origin",
      "--end-of-options",
      // Fetch origin/<branch> as origin's refs/heads/<branch> so a same-named tag cannot match.
      `+${name.replace(/^(?:refs\/remotes\/)?origin\//u, "refs/heads/")}:${START_REF_FETCH_REF}`
    ],
    { allowFailure: true, cwd: sourceRoot }
  );

  try {
    return fetched.exitCode === 0
      ? resolveCommit(runtime, sourceRoot, START_REF_FETCH_REF)
      : undefined;
  } finally {
    runtime.exec("git", ["update-ref", "-d", START_REF_FETCH_REF], {
      allowFailure: true,
      cwd: sourceRoot
    });
  }
}

/** Resolve a revision to its commit SHA, or undefined when it names no commit. */
export function resolveCommit(runtime: Runtime, sourceRoot: string, revision: string) {
  const commit = runtime.exec(
    "git",
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`],
    { allowFailure: true, cwd: sourceRoot }
  );

  return commit.exitCode === 0 ? commit.stdout.trim() : undefined;
}

export function getExpectedWorktreePath(home: string, sourceRoot: string, session: string) {
  return path.join(getExpectedSessionRoot(home, sourceRoot), session);
}

/** Return a repo's recorded Session worktree path, or its expected path when none is recorded. */
export function getSessionWorktreePath(
  home: string,
  sourceRoot: string,
  session: string,
  state: SessionState | undefined
) {
  return (
    state?.repos.find((repo) => samePath(repo.sourceRoot, sourceRoot))?.worktreePath ??
    getExpectedWorktreePath(home, sourceRoot, session)
  );
}

export function assertAdoptedWorktreePresent(
  home: string,
  sourceRoot: string,
  session: string,
  worktreePath: string
) {
  if (
    !samePath(worktreePath, getExpectedWorktreePath(home, sourceRoot, session)) &&
    !existsSync(worktreePath)
  ) {
    throw new MonkeError(
      `Adopted Session worktree ${worktreePath} is missing; run mt chop ${shellQuote(session)} from ${sourceRoot} to remove the Session`
    );
  }
}

/**
 * Validate that an existing linked worktree belongs to `sourceRoot` and, unless
 * `allowBranchMismatch` is set, is on the Session branch.
 */
export function validateWorktreeForSession(
  runtime: Runtime,
  sourceRoot: string,
  worktreePath: string,
  session: string,
  options: { allowBranchMismatch?: boolean } = {}
) {
  if (!existsSync(worktreePath)) {
    throw new MonkeError(`Expected worktree to exist at ${worktreePath}`);
  }

  const context = resolveRepoContext(runtime, worktreePath, null, { inferSessionName: false });

  if (context.isSourceCheckout) {
    throw new MonkeError(`Expected ${worktreePath} to be a linked Session worktree`);
  }

  if (path.normalize(context.sourceRoot) !== path.normalize(sourceRoot)) {
    throw new MonkeError(
      `Expected worktree ${worktreePath} to belong to ${sourceRoot}, found ${context.sourceRoot}`
    );
  }

  if (context.currentBranch !== session && options.allowBranchMismatch !== true) {
    throw new MonkeError(
      `Expected worktree ${worktreePath} to be on branch ${session}, found ${context.currentBranch}. Check out branch "${session}" in ${worktreePath} before retrying.`
    );
  }

  return context;
}

/** `rev-parse` echoes this flag. Git's normalized paths never contain `//`, so none can imitate it. */
const REV_PARSE_SEPARATOR = "--//";

export function revParseRead(cwd: string, queries: readonly (readonly string[])[]): GitRead {
  return {
    args: [
      "rev-parse",
      "--path-format=absolute",
      ...queries.flatMap((query, index) => (index === 0 ? query : [REV_PARSE_SEPARATOR, ...query]))
    ],
    cwd
  };
}

/**
 * Answer several `git rev-parse` queries in one process, with absolute paths. Mode flags such as
 * `--abbrev-ref` also apply to later queries, so put those queries last.
 */
export function revParse<const Queries extends readonly (readonly string[])[]>(
  runtime: Runtime,
  cwd: string,
  queries: Queries
) {
  const answers = runGit(runtime, cwd, revParseRead(cwd, queries).args)
    .replace(/\n$/u, "")
    .split(`\n${REV_PARSE_SEPARATOR}\n`);

  if (answers.length !== queries.length) {
    throw new MonkeError(`Git returned an unexpected rev-parse result in ${cwd}`);
  }

  // SAFETY: The length check proves there is one answer per query.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- TypeScript cannot relate an array length to a mapped tuple.
  return answers as { [Index in keyof Queries]: string };
}

export function runGit(runtime: Runtime, cwd: string, args: string[]) {
  return runtime.exec("git", args, { cwd }).stdout;
}

function refExists(runtime: Runtime, sourceRoot: string, ref: string) {
  const result = runtime.exec("git", ["show-ref", "--verify", "--quiet", ref], {
    allowFailure: true,
    cwd: sourceRoot
  });

  return result.exitCode === 0;
}

function toSessionPath(targetPath: string) {
  return targetPath.split(path.sep).join("/");
}
