import { existsSync, statSync } from "node:fs";
import path from "node:path";

import * as z from "zod";

import { inspectMatchingMergeDiff } from "./cleanup-diff-evidence.ts";
import type { MatchingMergeDiff } from "./cleanup-diff-evidence.ts";
import {
  hasCompleteHistory,
  inspectDefaultTree,
  inspectPendingWork,
  pendingWorkReads,
  provePendingWork,
  readDefaultHistory
} from "./cleanup-pending-work.ts";
import type { DefaultHistory, PendingWork, PendingWorkProof } from "./cleanup-pending-work.ts";
import { prefetchGitReads, readOnlyCleanupRuntime } from "./cleanup-reads.ts";
import { repoContextRead, revParse, revParseRead, worktreeListRead } from "./git.ts";
import type { GitRead } from "./git.ts";
import { samePath } from "./path-identity.ts";
import type { ExecResult, Runtime } from "./types.ts";
import {
  assertCanonicalSourceCheckout,
  hasHiddenWorktreeIndexEntries,
  indexEntriesRead,
  validateRegisteredWorktreeForRemoval
} from "./worktree-safety.ts";

const OidSchema = z.string().regex(/^[\da-f]{40}$/u);

const RepositorySchema = z.object({
  default_branch: z.string().min(1),
  full_name: z.string().min(1)
});

const RefSchema = z.object({ object: z.object({ sha: OidSchema }) });
const PrRepositorySchema = z.object({ full_name: z.string().min(1) }).nullable();

const PullRequestSchema = z.object({
  base: z.object({ ref: z.string(), repo: PrRepositorySchema }),
  head: z.object({ ref: z.string(), repo: PrRepositorySchema, sha: OidSchema }),
  html_url: z.string(),
  merged_at: z.iso.datetime().nullable(),
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"])
});

const CommitPullRequestSchema = PullRequestSchema.extend({
  merge_commit_sha: OidSchema.nullable()
});

const ComparisonSchema = z.object({
  behind_by: z.number().int().nonnegative(),
  merge_base_commit: z.object({ sha: OidSchema }),
  status: z.enum(["ahead", "behind", "diverged", "identical"])
});

/** Input to one member-level check. A passing dependency still requires whole-Session preflight. */
export interface CleanupCandidate {
  allowDetached?: boolean;
  archiveUntracked?: boolean;
  /** Retained Session identity; never inferred from a directory name. */
  sessionBranch?: string;
  sourceRoot: string;
  worktreePath: string;
}

export type CleanupCode =
  | "source-checkout"
  | "missing-worktree"
  | "identity-unverified"
  | "detached-head"
  | "dirty-worktree"
  | "local-evidence-unavailable"
  | "hidden-index-entries"
  | "repository-unavailable"
  | "default-branch"
  | "open-pr"
  | "closed-unmerged-pr"
  | "ambiguous-pr"
  | "head-mismatch"
  | "no-merged-pr"
  | "commit-pr-unavailable"
  | "recent-worktree"
  | "ancestry-unavailable"
  | "changed-during-inspection"
  | "repository-changed-during-inspection"
  | "exact-merged-pr"
  | "merged-pr-head"
  | "merged-pr-ancestor"
  | "matching-merged-diff"
  | "diff-unavailable"
  | "matching-default-tree"
  | "unchanged-branch";

export interface CleanupDecision {
  code: CleanupCode;
  eligible: boolean;
  evidence: string[];
  status: "eligible" | "ineligible" | "unknown";
}

/** Collected facts, kept separate from the boolean policy for replay and reporting. */
export interface CleanupEvidence {
  ancestorOfDefault: boolean | null;
  archiveCandidate?: PendingWorkProof;
  /** Full decision with archival enabled, used only to explain the required next action. */
  archiveReadiness?: CleanupDecision;
  branch: string | null;
  candidate: CleanupCandidate;
  /** Qualifying merged commit-associated PRs; null means the lookup failed. */
  commitPullRequests?: CommitPullRequestEvidence[] | null;
  /** True once inspection attempts committed-work checks. */
  committedWorkAttempted?: boolean;
  defaultTree?: { tree: string; witness: string } | false | null;
  head: string | null;
  localBlock: CleanupDecision | null;
  pendingWork?: PendingWorkProof;
  repository: CleanupRepositoryEvidence | null;
  /** Why the repository could not be verified; never contains raw command output or credentials. */
  repositoryFailure?: RepositoryFailure;
  /**
   * Age in milliseconds estimated from `.git` timestamps. Null when unknown and absent in older
   * evidence.
   */
  worktreeAgeMs?: number | null;
}

export interface CommitPullRequestEvidence {
  ancestorOfDefault: boolean | null;
  headContainsCurrent?: boolean;
  /** Only attempted for non-exact heads with a verified landed merge. */
  matchingDiff?: MatchingMergeDiff | false | null;
  /** Exact PR heads may survive a rewrite as an identical complete merge tree. */
  mergeTree?: { tree: string; witness: string } | false | null;
  pullRequest: z.output<typeof CommitPullRequestSchema>;
}

export interface CleanupRepositoryEvidence {
  defaultBranch: string;
  defaultHead: string;
  name: string;
  pullRequests: z.output<typeof PullRequestSchema>[];
}

interface GitHubFailure {
  httpStatus?: number;
  kind: "authentication" | "http" | "timeout" | "unavailable";
}

type RepositoryFailure =
  | (GitHubFailure & { repository: string })
  | { currentName: string; kind: "renamed"; repository: string }
  | { kind: "unrecognized-origin" };

interface RepositoryInspection {
  failure?: RepositoryFailure;
  repository: CleanupRepositoryEvidence | null;
}

/**
 * Proofs wait this long after worktree creation, so a just-spawned Session is not removed before
 * work starts. Only a clean branch whose HEAD equals its own merged PR's head skips the wait.
 * Process trees younger than this also block removal.
 */
export const RECENT_WORKTREE_MS = 24 * 60 * 60 * 1000;

/**
 * One audit's remote snapshots and immutable history; never cache local identity, HEAD, or
 * cleanliness.
 */
export function createCleanupEvidenceCache() {
  return {
    commitPullRequests: new Map<string, Promise<CommitPullRequestEvidence[] | null>>(),
    defaultHistories: new Map<string, Promise<DefaultHistory | null>>(),
    /** Source checkouts with a failed GitHub request. A decision can hide the failure. */
    failedSources: new Set<string>(),
    repositories: new Map<string, Promise<RepositoryInspection>>()
  };
}

export type CleanupEvidenceCache = ReturnType<typeof createCleanupEvidenceCache>;

function allowsDetached(candidate: CleanupCandidate) {
  return Boolean(candidate.sessionBranch || candidate.allowDetached);
}

/** Missing proof remains unknown; both unknown and ineligible map to false. */
export function decideCleanupEligibility(snapshot: CleanupEvidence): CleanupDecision {
  if (snapshot.localBlock) {
    return {
      ...snapshot.localBlock,
      evidence: [
        ...snapshot.localBlock.evidence,
        ...repositoryFailureDetails(snapshot.repositoryFailure)
      ]
    };
  }

  const { branch, head, repository } = snapshot;

  if (!head || (!branch && !allowsDetached(snapshot.candidate))) {
    return decision("unknown", "local-evidence-unavailable");
  }

  if (!repository) {
    return decision(
      "unknown",
      "repository-unavailable",
      repositoryFailureDetails(snapshot.repositoryFailure)
    );
  }

  if (branch === repository.defaultBranch) {
    return decision("ineligible", "default-branch");
  }

  const branchPrs = relevantPullRequests(snapshot, repository);

  if (branchPrs.some((pr) => pr.state === "open")) {
    return decision("ineligible", "open-pr");
  }

  if (snapshot.pendingWork || !branch) {
    const ageBlock = recentWorktreeDecision(snapshot.worktreeAgeMs);

    if (ageBlock) {
      return ageBlock;
    }
  }

  if (!branch) {
    return decideDetached(snapshot, repository, head);
  }

  const merged = branchPrs.filter(
    (pr) =>
      pr.merged_at !== null &&
      pr.state === "closed" &&
      pr.base.ref === repository.defaultBranch &&
      pr.base.repo?.full_name === repository.name
  );

  const exact = merged.filter((pr) => pr.head.sha === head);

  if (exact.length > 1) {
    return decision("unknown", "ambiguous-pr");
  }

  const [match] = exact;

  if (match) {
    return decision("eligible", "exact-merged-pr", [
      localWorkDescription(snapshot),
      `${repository.name}#${match.number}: ${branch} -> ${repository.defaultBranch}`,
      `HEAD equals merged PR head: ${head}`
    ]);
  }

  if (snapshot.ancestorOfDefault) {
    const ageBlock = recentWorktreeDecision(snapshot.worktreeAgeMs);

    if (ageBlock) {
      return ageBlock;
    }

    return decision("eligible", "unchanged-branch", [
      localWorkDescription(snapshot),
      `${head} is an ancestor of verified ${repository.name}:${repository.defaultBranch} at ${repository.defaultHead}`,
      "worktree is at least one day old",
      "member proof only; whole-Session eligibility is still required"
    ]);
  }

  const alternate = decideAlternateCommittedWork(snapshot, repository, head);

  if (alternate) {
    return alternate;
  }

  if (branchPrs.some((pr) => !pr.merged_at && pr.head.sha === head)) {
    return decision("ineligible", "closed-unmerged-pr");
  }

  if (merged.length > 0) {
    return decision("ineligible", "head-mismatch");
  }

  if (snapshot.ancestorOfDefault === null) {
    return decision("unknown", "ancestry-unavailable");
  }

  return decision("ineligible", "no-merged-pr");
}

function decideAlternateCommittedWork(
  snapshot: CleanupEvidence,
  repository: CleanupRepositoryEvidence,
  head: string
) {
  return (
    decideDefaultTree(snapshot, repository) ??
    decideCommitPullRequests(snapshot, repository, head) ??
    decideMatchingDiff(snapshot, repository)
  );
}

/** The repository pull requests a member decision can depend on. */
function relevantPullRequests(snapshot: CleanupEvidence, repository: CleanupRepositoryEvidence) {
  return repository.pullRequests.filter(
    (pr) =>
      pr.head.repo?.full_name === repository.name &&
      (pr.head.ref === (snapshot.branch ?? snapshot.candidate.sessionBranch) ||
        (snapshot.branch === null && pr.head.sha === snapshot.head))
  );
}

function decideDetached(
  snapshot: CleanupEvidence,
  repository: CleanupRepositoryEvidence,
  head: string
) {
  if (snapshot.ancestorOfDefault) {
    return decision("eligible", "unchanged-branch", [
      localWorkDescription(snapshot),
      `${head} is an ancestor of verified default HEAD ${repository.defaultHead}`,
      "detached HEAD requires a durable preservation ref before removal; worktree is at least one day old"
    ]);
  }

  return decideDefaultTree(snapshot, repository) ?? decision("ineligible", "detached-head");
}

export function localWorkDescription(snapshot: CleanupEvidence): string {
  const proof = snapshot.pendingWork;

  if (!proof) {
    return "registered linked worktree; clean including submodules and untracked files";
  }

  if (proof.kind === "untracked-archive") {
    return `untracked files require archival before removal; fingerprint ${proof.fingerprint}`;
  }

  return `entire pending bundle preserved together at descendant ${proof.witness}; fingerprint ${proof.fingerprint}`;
}

function decideDefaultTree(
  snapshot: CleanupEvidence,
  repository: CleanupRepositoryEvidence
): CleanupDecision | null {
  if (
    snapshot.defaultTree === undefined ||
    snapshot.defaultTree === null ||
    snapshot.defaultTree === false
  ) {
    return null;
  }

  const ageBlock = recentWorktreeDecision(snapshot.worktreeAgeMs);

  if (ageBlock) {
    return ageBlock;
  }

  return decision("eligible", "matching-default-tree", [
    localWorkDescription(snapshot),
    `complete HEAD tree ${snapshot.defaultTree.tree} matches the tree of commit ${snapshot.defaultTree.witness} reachable from verified default HEAD ${repository.defaultHead}`,
    "worktree is at least one day old; member proof only, whole-Session eligibility required",
    ...(snapshot.branch ? [] : ["detached HEAD requires a durable preservation ref before removal"])
  ]);
}

function decideCommitPullRequests(
  snapshot: CleanupEvidence,
  repository: CleanupRepositoryEvidence,
  head: string
): CleanupDecision | null {
  if (snapshot.commitPullRequests === null) {
    return decision("unknown", "commit-pr-unavailable");
  }

  const matches =
    snapshot.commitPullRequests?.filter(
      ({ headContainsCurrent, pullRequest: pr }) =>
        isMergedToDefault(pr, repository) &&
        (pr.head.sha === head || (pr.head.ref === snapshot.branch && headContainsCurrent === true))
    ) ?? [];

  if (matches.length > 1) {
    return decision("unknown", "ambiguous-pr");
  }

  const [match] = matches;

  if (!match) {
    return null;
  }

  const mergeTree =
    match.pullRequest.head.sha === head &&
    match.mergeTree !== undefined &&
    match.mergeTree !== false
      ? match.mergeTree
      : null;

  if (match.ancestorOfDefault !== true && mergeTree === null) {
    return match.ancestorOfDefault === null || match.mergeTree === null
      ? decision("unknown", "ancestry-unavailable")
      : null;
  }

  const ageBlock = recentWorktreeDecision(snapshot.worktreeAgeMs);

  if (ageBlock) {
    return ageBlock;
  }

  const pr = match.pullRequest;

  return decision("eligible", pr.head.sha === head ? "merged-pr-head" : "merged-pr-ancestor", [
    localWorkDescription(snapshot),
    `${repository.name}#${pr.number}: ${pr.head.ref} -> ${repository.defaultBranch}`,
    pr.head.sha === head
      ? `HEAD equals merged PR head: ${head}`
      : `HEAD ${head} is an ancestor of merged PR head ${pr.head.sha}`,
    mergeTree === null
      ? `merge commit ${pr.merge_commit_sha} is an ancestor of verified default HEAD ${repository.defaultHead}`
      : `complete merge tree ${mergeTree.tree} matches the tree of commit ${mergeTree.witness} reachable from verified default HEAD ${repository.defaultHead}`,
    "worktree is at least one day old",
    "member proof only; whole-Session eligibility is still required"
  ]);
}

function decideMatchingDiff(
  snapshot: CleanupEvidence,
  repository: CleanupRepositoryEvidence
): CleanupDecision | null {
  const candidates =
    snapshot.commitPullRequests?.filter(({ pullRequest }) =>
      isMergedToDefault(pullRequest, repository)
    ) ?? [];

  const matches = candidates.filter(
    (pr) => pr.ancestorOfDefault === true && Boolean(pr.matchingDiff)
  );

  if (matches.length > 1) {
    return decision("unknown", "ambiguous-pr");
  }

  const [match] = matches;

  if (
    !match ||
    match.matchingDiff === undefined ||
    match.matchingDiff === null ||
    match.matchingDiff === false
  ) {
    if (candidates.some((pr) => pr.ancestorOfDefault === null)) {
      return decision("unknown", "ancestry-unavailable");
    }

    return candidates.some((pr) => pr.matchingDiff === null)
      ? decision("unknown", "diff-unavailable")
      : null;
  }

  const ageBlock = recentWorktreeDecision(snapshot.worktreeAgeMs);

  if (ageBlock) {
    return ageBlock;
  }

  const { matchingDiff: diff, pullRequest: pr } = match;

  return decision("eligible", "matching-merged-diff", [
    localWorkDescription(snapshot),
    `${repository.name}#${pr.number}: ${pr.head.ref} -> ${repository.defaultBranch}`,
    `complete change ${diff.mergeBase}..${snapshot.head} exactly matches ${diff.mergeParent}..${pr.merge_commit_sha}`,
    `all paths, file modes and full before/after object IDs match; change SHA-256: ${diff.changeHash}`,
    `merge commit ${pr.merge_commit_sha} is an ancestor of verified default HEAD ${repository.defaultHead}`,
    "no divergent merge commits; worktree is at least one day old",
    "member proof only; whole-Session eligibility is still required"
  ]);
}

function recentWorktreeDecision(ageMs: number | null | undefined): CleanupDecision | null {
  if (ageMs === undefined || ageMs === null) {
    return decision("unknown", "recent-worktree");
  }

  return ageMs < RECENT_WORKTREE_MS ? decision("ineligible", "recent-worktree") : null;
}

function isMergedToDefault(
  pr: z.output<typeof CommitPullRequestSchema>,
  repository: CleanupRepositoryEvidence
) {
  return (
    pr.head.repo?.full_name === repository.name &&
    pr.state === "closed" &&
    pr.merged_at !== null &&
    pr.merge_commit_sha !== null &&
    pr.base.ref === repository.defaultBranch &&
    pr.base.repo?.full_name === repository.name
  );
}

/**
 * Estimate worktree age from its `.git` file. Copies and restores can reset birth time, so use the
 * earlier timestamp when both are available.
 */
function worktreeAge(worktreePath: string): number | null {
  try {
    const stat = statSync(path.join(worktreePath, ".git"));
    const created = stat.birthtimeMs > 0 ? Math.min(stat.birthtimeMs, stat.mtimeMs) : stat.mtimeMs;

    return Math.max(0, Date.now() - created);
  } catch {
    return null;
  }
}

/** Collect evidence without fetching, taking a lock, or allowing optional Git writes. */
export async function collectCleanupEvidence(
  runtime: Runtime,
  candidate: CleanupCandidate,
  cache: CleanupEvidenceCache = createCleanupEvidenceCache()
): Promise<CleanupEvidence> {
  const readOnly = readOnlyCleanupRuntime(runtime);
  const prefetched = readOnlyCleanupRuntime(await prefetchLocalReads(runtime, candidate));

  const local = inspectLocal(prefetched, candidate);

  const snapshot: CleanupEvidence = {
    ...local,
    ancestorOfDefault: null,
    candidate,
    committedWorkAttempted: false,
    repository: null,
    worktreeAgeMs: worktreeAge(candidate.worktreePath)
  };

  const pending = await inspectCandidatePending(runtime, candidate, local);
  acceptArchiveCandidate(snapshot, pending);

  if (local.localBlock && !pending) {
    return snapshot;
  }

  snapshot.committedWorkAttempted = snapshot.localBlock === null;
  const repositoryName = readRepositoryName(prefetched, candidate.sourceRoot);

  if (!repositoryName) {
    snapshot.repositoryFailure = { kind: "unrecognized-origin" };

    return snapshot;
  }

  const cacheKey = `${candidate.sourceRoot}\0${repositoryName.toLowerCase()}`;
  let repository = cache.repositories.get(cacheKey);

  if (!repository) {
    repository = inspectRepository(readOnly, candidate.sourceRoot, repositoryName, cache);
    cache.repositories.set(cacheKey, repository);
  }

  const inspection = await repository;
  snapshot.repository = inspection.repository;

  if (inspection.failure) {
    snapshot.repositoryFailure = inspection.failure;
  }

  if (snapshot.repository && snapshot.head) {
    acceptPendingProof(readOnly, snapshot, pending, snapshot.head, snapshot.repository.defaultHead);

    if (snapshot.localBlock) {
      snapshot.localBlock =
        revalidateCleanupEvidence(await prefetchRevalidation(runtime, snapshot), snapshot) ??
        snapshot.localBlock;
      await inspectArchiveReadiness(runtime, snapshot, cache);

      return snapshot;
    }

    snapshot.committedWorkAttempted = true;
    snapshot.ancestorOfDefault = await inspectAncestry(
      readOnly,
      candidate.sourceRoot,
      snapshot.head,
      snapshot.repository,
      cache
    );

    if (allowsDetached(candidate) && snapshot.ancestorOfDefault !== true) {
      snapshot.defaultTree = await inspectDefaultTree(
        readOnly,
        candidate.sourceRoot,
        snapshot.head,
        await defaultHistory(readOnly, candidate.sourceRoot, snapshot.repository, cache)
      );
    }

    const currentDecision = decideCleanupEligibility(snapshot);

    if (
      ["no-merged-pr", "head-mismatch", "closed-unmerged-pr", "ancestry-unavailable"].includes(
        currentDecision.code
      )
    ) {
      const commitKey = `${cacheKey}\0${snapshot.head}\0${snapshot.repository.defaultHead}`;
      let commitPullRequests = cache.commitPullRequests.get(commitKey);

      if (!commitPullRequests) {
        commitPullRequests = inspectCommitPullRequests(
          readOnly,
          candidate.sourceRoot,
          snapshot.head,
          snapshot.repository,
          cache
        );
        cache.commitPullRequests.set(commitKey, commitPullRequests);
      }

      snapshot.commitPullRequests = await commitPullRequests;
    }
  }

  // Provider lookups can take seconds. Never attach old proof to a changed checkout.
  const current = await prefetchRevalidation(runtime, snapshot);
  snapshot.localBlock = revalidateCleanupEvidence(current, snapshot) ?? snapshot.localBlock;

  if (
    readRepositoryName(readOnlyCleanupRuntime(current), candidate.sourceRoot)?.toLowerCase() !==
    repositoryName.toLowerCase()
  ) {
    snapshot.localBlock ??= decision("unknown", "repository-changed-during-inspection");
  }

  return snapshot;
}

function defaultHistory(
  readOnly: Runtime,
  sourceRoot: string,
  { defaultHead }: CleanupRepositoryEvidence,
  cache: CleanupEvidenceCache
) {
  const key = `${sourceRoot}\0${defaultHead}`;
  let history = cache.defaultHistories.get(key);

  if (!history) {
    history = readDefaultHistory(readOnly, sourceRoot, defaultHead);
    cache.defaultHistories.set(key, history);
  }

  return history;
}

async function inspectArchiveReadiness(
  runtime: Runtime,
  snapshot: CleanupEvidence,
  cache: CleanupEvidenceCache
) {
  if (
    snapshot.localBlock?.code === "dirty-worktree" &&
    snapshot.archiveCandidate &&
    !snapshot.candidate.archiveUntracked
  ) {
    const archived = await collectCleanupEvidence(
      runtime,
      { ...snapshot.candidate, archiveUntracked: true },
      cache
    );

    snapshot.archiveReadiness = decideCleanupEligibility(archived);
  }
}

function acceptArchiveCandidate(snapshot: CleanupEvidence, pending: PendingWork | null) {
  if (
    pending &&
    pending.paths.length > 0 &&
    pending.paths.every(
      (entry) => entry.head === null && entry.index === null && entry.disk !== null
    )
  ) {
    snapshot.archiveCandidate = {
      fingerprint: pending.fingerprint,
      kind: "untracked-archive",
      paths: pending.paths.map((entry) => entry.path),
      witness: null
    };

    if (snapshot.candidate.archiveUntracked) {
      snapshot.pendingWork = snapshot.archiveCandidate;
      snapshot.localBlock = null;
    }
  }
}

function acceptPendingProof(
  runtime: Runtime,
  snapshot: CleanupEvidence,
  pending: PendingWork | null,
  head: string,
  defaultHead: string
) {
  if (!pending || snapshot.pendingWork?.kind === "untracked-archive") {
    return;
  }

  const proof = provePendingWork(
    runtime,
    snapshot.candidate.sourceRoot,
    head,
    defaultHead,
    pending
  );

  if (proof !== null && proof !== false) {
    snapshot.pendingWork = proof;
    snapshot.localBlock = null;
  }
}

async function inspectCandidatePending(
  runtime: Runtime,
  { sessionBranch, worktreePath }: CleanupCandidate,
  { head, localBlock }: Pick<CleanupEvidence, "head" | "localBlock">
) {
  if (localBlock?.code !== "dirty-worktree" || !sessionBranch || !head) {
    return null;
  }

  const prefetched = await prefetchGitReads(runtime, pendingWorkReads(worktreePath, head));

  return inspectPendingWork(readOnlyCleanupRuntime(prefetched), worktreePath, head);
}

/** Git reads that verify a Source checkout and list its worktrees. */
export function sourceReads(sourceRoot: string): GitRead[] {
  return [repoContextRead(sourceRoot), worktreeListRead(sourceRoot)];
}

/**
 * Take the Git reads of one local inspection concurrently, in two steps. Status can run a
 * repository's filters, so first make every check that comes before it.
 */
async function prefetchLocalReads(
  runtime: Runtime,
  candidate: CleanupCandidate,
  pendingReads: GitRead[] = []
) {
  const { sourceRoot, worktreePath } = candidate;

  const identified = await prefetchGitReads(runtime, [
    ...sourceReads(sourceRoot),
    repoContextRead(worktreePath),
    revParseRead(worktreePath, LOCAL_IDENTITY_QUERIES),
    { args: ORIGIN_URL, cwd: sourceRoot }
  ]);

  if (inspectCheckout(readOnlyCleanupRuntime(identified), candidate).localBlock !== null) {
    return identified;
  }

  return await prefetchGitReads(identified, [
    { args: LOCAL_STATUS, cwd: worktreePath },
    indexEntriesRead(worktreePath),
    ...pendingReads
  ]);
}

/** Take the Git reads of {@link revalidateCleanupEvidence} concurrently, for one call to it. */
export async function prefetchRevalidation(runtime: Runtime, snapshot: CleanupEvidence) {
  const { candidate, head, localBlock, pendingWork } = snapshot;

  return await prefetchLocalReads(
    runtime,
    candidate,
    pendingWork && !localBlock && head ? pendingWorkReads(candidate.worktreePath, head) : []
  );
}

/**
 * Recheck local evidence synchronously, after slow provider reads and before acting. Returns a
 * blocking decision when the checkout changed since collection; otherwise null.
 */
export function revalidateCleanupEvidence(
  runtime: Runtime,
  snapshot: CleanupEvidence
): CleanupDecision | null {
  const readOnly = readOnlyCleanupRuntime(runtime);
  const current = inspectLocal(readOnly, snapshot.candidate);

  if (current.head !== snapshot.head || current.branch !== snapshot.branch) {
    return decision("unknown", "changed-during-inspection");
  }

  if (snapshot.pendingWork && !snapshot.localBlock) {
    if (current.localBlock?.code !== "dirty-worktree" || !current.head) {
      return current.localBlock ?? decision("unknown", "changed-during-inspection");
    }

    const pending = inspectPendingWork(readOnly, snapshot.candidate.worktreePath, current.head);

    if (pending?.fingerprint !== snapshot.pendingWork.fingerprint) {
      return decision("unknown", "changed-during-inspection");
    }
  } else if (current.localBlock?.code !== snapshot.localBlock?.code) {
    return current.localBlock ?? decision("unknown", "changed-during-inspection");
  }

  // An unchanged local blocker still explains a skipped member. No remote
  // identity was established for that member, so do not invent a remote change.
  if (snapshot.localBlock) {
    return null;
  }

  if (
    snapshot.repository &&
    readRepositoryName(readOnly, snapshot.candidate.sourceRoot)?.toLowerCase() !==
      snapshot.repository.name.toLowerCase()
  ) {
    return decision("unknown", "repository-changed-during-inspection");
  }

  return null;
}

const LOCAL_IDENTITY_QUERIES = [
  ["--git-path", "info/grafts"],
  ["HEAD"],
  ["--abbrev-ref", "HEAD"]
] as const;

const LOCAL_STATUS = [
  "status",
  "--porcelain=v1",
  "--untracked-files=all",
  "--ignore-submodules=none"
];

const ORIGIN_URL = ["remote", "get-url", "origin"];

/** Check that the path holds the registered checkout. Returns a blocking decision or null. */
function checkIdentity(runtime: Runtime, candidate: CleanupCandidate) {
  if (samePath(candidate.sourceRoot, candidate.worktreePath)) {
    return decision("ineligible", "source-checkout");
  }

  if (!existsSync(candidate.worktreePath)) {
    return decision("unknown", "missing-worktree");
  }

  try {
    assertCanonicalSourceCheckout(runtime, candidate.sourceRoot);
    validateRegisteredWorktreeForRemoval(runtime, candidate.sourceRoot, candidate.worktreePath);
  } catch {
    return decision("unknown", "identity-unverified");
  }

  return null;
}

type LocalInspection = Pick<CleanupEvidence, "branch" | "head" | "localBlock">;

/** Everything a local inspection must establish before it may run status. */
function inspectCheckout(runtime: Runtime, candidate: CleanupCandidate) {
  const local: LocalInspection = {
    branch: null,
    head: null,
    localBlock: checkIdentity(runtime, candidate)
  };

  if (local.localBlock) {
    return local;
  }

  try {
    const [grafts, head, branch] = revParse(
      runtime,
      candidate.worktreePath,
      LOCAL_IDENTITY_QUERIES
    );

    if (existsSync(grafts)) {
      throw new Error("Grafted history cannot prove cleanup eligibility");
    }

    local.branch = branch === "HEAD" ? null : branch;
    local.head = OidSchema.parse(head);

    if (!local.branch && !allowsDetached(candidate)) {
      local.localBlock = decision("ineligible", "detached-head");
    }
  } catch {
    local.localBlock = decision("unknown", "local-evidence-unavailable");
  }

  return local;
}

function inspectLocal(runtime: Runtime, candidate: CleanupCandidate) {
  const local = inspectCheckout(runtime, candidate);

  if (local.localBlock) {
    return local;
  }

  try {
    // Keep leading status columns; trimming would corrupt " M path" entries.
    const changes = runtime
      .exec("git", LOCAL_STATUS, { cwd: candidate.worktreePath })
      .stdout.split("\n")
      .filter(Boolean);

    if (hasHiddenWorktreeIndexEntries(runtime, candidate.worktreePath)) {
      local.localBlock = decision("unknown", "hidden-index-entries");
    } else if (changes.length > 0) {
      local.localBlock = decision("ineligible", "dirty-worktree", summarizeChanges(changes));
    }
  } catch {
    local.localBlock = decision("unknown", "local-evidence-unavailable");
  }

  return local;
}

const DIRTY_PATH_LIMIT = 5;

function summarizeChanges(lines: string[]) {
  const shown = lines.slice(0, DIRTY_PATH_LIMIT);

  return lines.length > shown.length
    ? [...shown, `and ${lines.length - shown.length} more`]
    : shown;
}

export function repositoryFailureDetails(failure: CleanupEvidence["repositoryFailure"]) {
  if (!failure) {
    return [];
  }

  if (failure.kind === "authentication") {
    return [
      "GitHub authentication failed or is unavailable; run gh auth status --hostname github.com in the same environment."
    ];
  }

  if (failure.kind === "renamed") {
    return [
      `GitHub reports that ${failure.repository} is now ${failure.currentName}; update the Source checkout's origin with git remote set-url origin.`
    ];
  }

  if (failure.kind === "unrecognized-origin") {
    // Do not print the URL: it can contain credentials.
    return [
      "The Source checkout's origin is missing or is not a plain github.com HTTPS or SSH URL (SSH host aliases and embedded credentials are not supported); check it with git remote get-url origin."
    ];
  }

  let message = "GitHub evidence unavailable";

  if (failure.kind === "timeout") {
    message = "GitHub request timed out";
  } else if (failure.kind === "http") {
    message = `GitHub returned HTTP ${failure.httpStatus}`;
  }

  return [`${message}; diagnose with gh api --hostname github.com repos/${failure.repository}.`];
}

function githubFailure(result: ExecResult): GitHubFailure {
  const status = /\bHTTP (?<status>[45]\d{2})\b/u.exec(result.stderr)?.groups?.status;
  const httpStatus = status ? Number(status) : undefined;

  if (result.timedOut === true || /\b(?:timed out|timeout)\b/iu.test(result.stderr)) {
    return { kind: "timeout" };
  }

  if (
    result.exitCode === 4 ||
    httpStatus === 401 ||
    /\b(?:gh auth login|authentication (?:required|failed)|not logged in|bad credentials|keyring)\b/iu.test(
      result.stderr
    )
  ) {
    return { kind: "authentication", ...(httpStatus !== undefined ? { httpStatus } : {}) };
  }

  return httpStatus !== undefined ? { httpStatus, kind: "http" } : { kind: "unavailable" };
}

class GitHubEvidenceError extends Error {
  readonly failure: GitHubFailure;

  constructor(result: ExecResult) {
    super("GitHub evidence unavailable");
    this.name = "GitHubEvidenceError";
    this.failure = githubFailure(result);
  }
}

class GitHubNotFoundError extends GitHubEvidenceError {
  constructor(result: ExecResult) {
    super(result);
    this.name = "GitHubNotFoundError";
  }
}

async function github(
  runtime: Runtime,
  sourceRoot: string,
  cache: CleanupEvidenceCache,
  endpoint: string,
  paginate = false
) {
  try {
    return await requestGitHub(runtime, sourceRoot, endpoint, paginate);
  } catch (cause) {
    // A missing result is an answer; asking again cannot improve it.
    if (!(cause instanceof GitHubNotFoundError)) {
      cache.failedSources.add(sourceRoot);
    }

    throw cause;
  }
}

async function requestGitHub(
  runtime: Runtime,
  sourceRoot: string,
  endpoint: string,
  paginate: boolean
) {
  const result = await runtime.execAsync(
    "gh",
    ["api", endpoint, "--hostname", "github.com", ...(paginate ? ["--paginate", "--slurp"] : [])],
    { allowFailure: true, cwd: sourceRoot, timeoutSeconds: 30 }
  );

  if (result.exitCode !== 0) {
    const commit = /\/commits\/(?<sha>[\da-f]{40})\/pulls(?:\?|$)/u.exec(endpoint)?.groups?.sha;

    if (
      result.timedOut !== true &&
      (/\bHTTP 404\b/u.test(result.stderr) ||
        (commit !== undefined &&
          /\bHTTP 422\b/u.test(result.stderr) &&
          result.stderr.includes(`No commit found for SHA: ${commit}`)))
    ) {
      throw new GitHubNotFoundError(result);
    }

    throw new GitHubEvidenceError(result);
  }

  const parsed: unknown = JSON.parse(result.stdout);

  return parsed;
}

export function readRepositoryName(runtime: Runtime, sourceRoot: string) {
  try {
    const remote = runtime.exec("git", ORIGIN_URL, { cwd: sourceRoot }).stdout.trim();

    // Bind API calls to this checkout's remote, never gh's default repo or GH_REPO.
    const match =
      /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)(?<repository>[\w.-]+\/[\w.-]+?)(?:\.git)?$/u.exec(
        remote
      );

    return match?.groups?.repository ?? null;
  } catch {
    return null;
  }
}

async function inspectRepository(
  runtime: Runtime,
  sourceRoot: string,
  name: string,
  cache: CleanupEvidenceCache
): Promise<RepositoryInspection> {
  try {
    const metadata = RepositorySchema.parse(
      await github(runtime, sourceRoot, cache, `repos/${name}`)
    );

    if (metadata.full_name.toLowerCase() !== name.toLowerCase()) {
      return {
        failure: { currentName: metadata.full_name, kind: "renamed", repository: name },
        repository: null
      };
    }

    const [ref, pages] = await Promise.all([
      github(
        runtime,
        sourceRoot,
        cache,
        `repos/${name}/git/ref/heads/${encodeURIComponent(metadata.default_branch)}`
      ),
      github(runtime, sourceRoot, cache, `repos/${name}/pulls?state=all&per_page=100`, true)
    ]);

    return {
      repository: {
        defaultBranch: metadata.default_branch,
        defaultHead: RefSchema.parse(ref).object.sha,
        name: metadata.full_name,
        pullRequests: z.array(z.array(PullRequestSchema)).parse(pages).flat()
      }
    };
  } catch (cause) {
    const failure: GitHubFailure =
      cause instanceof GitHubEvidenceError ? cause.failure : { kind: "unavailable" };

    return { failure: { ...failure, repository: name }, repository: null };
  }
}

async function inspectAncestry(
  runtime: Runtime,
  sourceRoot: string,
  head: string,
  repository: CleanupRepositoryEvidence,
  cache: CleanupEvidenceCache
): Promise<boolean | null> {
  try {
    const result = await runtime.execAsync(
      "git",
      ["merge-base", "--is-ancestor", head, repository.defaultHead],
      {
        allowFailure: true,
        cwd: sourceRoot
      }
    );

    if (result.exitCode === 0) {
      return true;
    }

    // Exit 1 means both commits are present and head is not an ancestor. Trust it unless
    // history is shallow, where a cut-off could hide the ancestry.
    if (result.exitCode === 1 && (await hasCompleteHistory(runtime, sourceRoot))) {
      return false;
    }

    // Remote comparison handles a missing default commit or shallow history without fetching.
    try {
      const comparison = ComparisonSchema.parse(
        await github(
          runtime,
          sourceRoot,
          cache,
          `repos/${repository.name}/compare/${head}...${repository.defaultHead}`
        )
      );

      return comparison.behind_by === 0 && comparison.merge_base_commit.sha === head;
    } catch (cause) {
      // With the default HEAD resolved, treat a missing comparison as no ancestry match.
      if (cause instanceof GitHubNotFoundError) {
        return false;
      }

      throw cause;
    }
  } catch {
    return null;
  }
}

async function inspectCommitPullRequests(
  runtime: Runtime,
  sourceRoot: string,
  head: string,
  repository: CleanupRepositoryEvidence,
  cache: CleanupEvidenceCache
): Promise<CommitPullRequestEvidence[] | null> {
  try {
    const pages = await github(
      runtime,
      sourceRoot,
      cache,
      `repos/${repository.name}/commits/${head}/pulls?per_page=100`,
      true
    );

    const matches = z
      .array(z.array(CommitPullRequestSchema))
      .parse(pages)
      .flat()
      .filter((pr) => isMergedToDefault(pr, repository));

    return await Promise.all(
      matches.map(async (pr) => {
        const ancestorOfDefault =
          pr.merge_commit_sha === null
            ? null
            : await inspectAncestry(runtime, sourceRoot, pr.merge_commit_sha, repository, cache);

        const headContainsCurrent =
          ancestorOfDefault === true && pr.head.sha !== head
            ? (await inspectAncestry(
                runtime,
                sourceRoot,
                head,
                { ...repository, defaultHead: pr.head.sha },
                cache
              )) === true
            : false;

        const mergeTree =
          ancestorOfDefault !== true && pr.head.sha === head && pr.merge_commit_sha !== null
            ? await inspectDefaultTree(
                runtime,
                sourceRoot,
                pr.merge_commit_sha,
                await defaultHistory(runtime, sourceRoot, repository, cache)
              )
            : undefined;

        const matchingDiff =
          ancestorOfDefault === true && pr.head.sha !== head && pr.merge_commit_sha !== null
            ? inspectMatchingMergeDiff(
                runtime,
                sourceRoot,
                head,
                repository.defaultHead,
                pr.merge_commit_sha
              )
            : undefined;

        return { ancestorOfDefault, headContainsCurrent, matchingDiff, mergeTree, pullRequest: pr };
      })
    );
  } catch (cause) {
    // Only a missing result counts as no PR evidence. Other failures leave the lookup unresolved.
    return cause instanceof GitHubNotFoundError ? [] : null;
  }
}

function decision(
  status: CleanupDecision["status"],
  code: CleanupCode,
  evidence: string[] = []
): CleanupDecision {
  return { code, eligible: status === "eligible", evidence, status };
}
