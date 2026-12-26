import { existsSync } from "node:fs";
import path from "node:path";

import { MonkeError } from "./errors.ts";
import { getExpectedSessionRoot, listWorktrees } from "./git.ts";
import {
  containsPath,
  physicalPathsOverlap,
  resolvePhysicalPath,
  samePath,
  worktreePathsOverlap
} from "./path-identity.ts";
import type { SessionStateStore } from "./session-state-store.ts";
import type { Runtime, SessionRepoState, SessionState } from "./types.ts";
import {
  assertCanonicalSourceCheckout,
  assertNoOverlappingCheckouts,
  assertWorktreeUnlocked
} from "./worktree-safety.ts";

/**
 * Callers verify live checkout identity separately. Without explicit force, they must also check
 * live worktrees for edits and stale registrations for recoverable work.
 */
export function inspectSessionRepoRegistration(
  runtime: Runtime,
  home: string,
  state: SessionState,
  repo: SessionRepoState
) {
  assertCanonicalSourceCheckout(runtime, repo.sourceRoot);
  assertRecordedWorktreePath(home, state, repo);

  const worktrees = listWorktrees(runtime, repo.sourceRoot);
  const exact = worktrees.find((entry) => samePath(entry.path, repo.worktreePath));

  const conflicts = worktrees.filter(
    (entry) => entry.branch === state.session && !samePath(entry.path, repo.worktreePath)
  );

  if (conflicts.length > 0) {
    throw new MonkeError(
      `Session branch ${state.session} is registered at unexpected path${conflicts.length === 1 ? "" : "s"} ${conflicts
        .map((entry) => entry.path)
        .join(", ")}`
    );
  }

  if (!existsSync(repo.worktreePath)) {
    if (exact !== undefined) {
      assertWorktreeUnlocked(exact);
    }

    return {
      forceGitRemoval: false,
      mode: exact === undefined ? ("gone" as const) : ("stale" as const),
      registeredBranch: exact?.branch,
      repo
    };
  }

  if (exact === undefined) {
    throw new MonkeError(
      `Session worktree path ${repo.worktreePath} exists without a Git registration. Inspect its contents and move the directory aside before retrying.`
    );
  }

  return {
    forceGitRemoval: false,
    mode: "live" as const,
    registeredBranch: exact.branch,
    repo
  };
}

/**
 * A recorded Session worktree sits at its expected path, or, once adopted, outside Monke home and
 * clear of every participating Source checkout, so removing it never reaches shared state or
 * source.
 */
function assertRecordedWorktreePath(home: string, state: SessionState, repo: SessionRepoState) {
  const sessionParent = getExpectedSessionRoot(home, repo.sourceRoot);
  const expectedPath = path.join(sessionParent, state.session);

  // Compare physical paths so a symlinked Monke home or checkout cannot hide an overlap.
  const adoptedPathOverlaps =
    !samePath(repo.worktreePath, expectedPath) &&
    [home, ...state.repos.map((member) => member.sourceRoot)].some((protectedPath) =>
      worktreePathsOverlap(
        resolvePhysicalPath(repo.worktreePath),
        resolvePhysicalPath(protectedPath)
      )
    );

  if (
    !path.relative(sessionParent, expectedPath) ||
    !containsPath(sessionParent, expectedPath) ||
    !path.isAbsolute(repo.worktreePath) ||
    adoptedPathOverlaps
  ) {
    throw new MonkeError(
      `Recorded Session worktree path ${repo.worktreePath} is not a valid Session worktree for ${repo.sourceRoot}; expected ${expectedPath}, or an adopted worktree outside Monke home and every participating Source checkout`
    );
  }
}

/**
 * Refuse to remove an Ordinary worktree that overlaps a recorded Session worktree, a worktree
 * registered in `sources`, a Source checkout, or Monke home. Applies even with explicit force.
 */
export function assertOrdinaryWorktreeRemovable(
  runtime: Runtime,
  home: string,
  target: {
    sourceRoot: string;
    sources: string[];
    states: SessionState[];
    worktreePath: string;
  }
) {
  const { sourceRoot, sources, states, worktreePath } = target;

  for (const state of states) {
    const recorded = state.repos.find((repo) =>
      physicalPathsOverlap(repo.worktreePath, worktreePath)
    );

    if (recorded) {
      throw new MonkeError(
        `Cannot remove ${worktreePath}: it overlaps ${recorded.worktreePath}, which belongs to Session ${state.session} at ${state.rootSourceRoot}. Remove that Session first.`
      );
    }
  }

  if (samePath(sourceRoot, worktreePath)) {
    throw new MonkeError(`Cannot remove the Source checkout at ${sourceRoot}.`);
  }

  if (containsPath(resolvePhysicalPath(worktreePath), resolvePhysicalPath(home))) {
    throw new MonkeError(`Cannot remove ${worktreePath}: it contains Monke home ${home}.`);
  }

  assertNoOverlappingCheckouts(runtime, sources, [worktreePath]);
}

/** Check the entire planned graph before recording any Session worktree or changing its files. */
export function assertSessionWorktreeClaim(store: SessionStateStore, state: SessionState) {
  const ownerByPath = new Map<string, string>();

  for (const repo of state.repos) {
    assertRecordedWorktreePath(store.home, state, repo);
    const physicalPath = resolvePhysicalPath(repo.worktreePath);
    const owner = ownerByPath.get(physicalPath);

    if (owner !== undefined) {
      throw new MonkeError(
        `Session worktree path collision at ${repo.worktreePath}. Both ${owner} and ${repo.sourceRoot} resolve to this path.`
      );
    }

    ownerByPath.set(physicalPath, repo.sourceRoot);
  }

  assertNoOtherStateOwnsSessionRepos(state, store.list());
}

/**
 * Allow one matching record for `state` in `allStates`. A shared Dependency repo does not make two
 * Sessions the same.
 */
export function assertNoOtherStateOwnsSessionRepos(state: SessionState, allStates: SessionState[]) {
  const sameSession = (other: SessionState) =>
    samePath(other.rootSourceRoot, state.rootSourceRoot) && other.session === state.session;

  if (allStates.filter(sameSession).length > 1) {
    throw new MonkeError(
      `Multiple records claim Session ${state.session} at ${state.rootSourceRoot}`
    );
  }

  const paths = state.repos.map(({ worktreePath }) => ({
    physical: resolvePhysicalPath(worktreePath),
    worktreePath
  }));

  for (const other of allStates) {
    if (sameSession(other)) {
      continue;
    }

    for (const { worktreePath } of other.repos) {
      const physical = resolvePhysicalPath(worktreePath);

      const collision = paths.find(
        (candidate) =>
          worktreePathsOverlap(candidate.worktreePath, worktreePath) ||
          worktreePathsOverlap(candidate.physical, physical)
      );

      if (!collision) {
        continue;
      }

      const reason =
        samePath(collision.worktreePath, worktreePath) || samePath(collision.physical, physical)
          ? `Session worktree path collision at ${worktreePath}. This worktree is recorded by Session ${other.session} at ${other.rootSourceRoot}.`
          : `Session ${state.session} overlaps worktree ${worktreePath} recorded by Session ${other.session} at ${other.rootSourceRoot}.`;

      throw new MonkeError(`${reason} Inspect the owning Session before retrying.`);
    }
  }
}
