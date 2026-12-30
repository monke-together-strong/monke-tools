import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import { errorMessage, MonkeError, ThrownValueSchema } from "./errors.ts";
import { listWorktrees, resolveRepoContext } from "./git.ts";
import type { GitRead, WorktreeEntry } from "./git.ts";
import {
  containsPath,
  physicalPathsOverlap,
  resolvePhysicalPath,
  samePath,
  worktreePathsOverlap
} from "./path-identity.ts";
import type { Runtime } from "./types.ts";

/**
 * Removing a worktree deletes every checkout below it, and its Git status hides those it ignores.
 * Applies even with explicit force.
 */
export function assertNoOverlappingCheckouts(
  runtime: Runtime,
  sources: string[],
  worktreePaths: string[]
) {
  for (const source of sources) {
    const registered = listWorktrees(runtime, source).filter(
      (worktree) => !samePath(worktree.path, source)
    );

    for (const worktreePath of worktreePaths) {
      const physicalPath = resolvePhysicalPath(worktreePath);

      if (
        containsPath(worktreePath, source) ||
        containsPath(physicalPath, resolvePhysicalPath(source))
      ) {
        throw new MonkeError(`Worktree ${worktreePath} contains Source checkout ${source}`);
      }

      const overlap = registered.find(
        (worktree) =>
          !samePath(worktree.path, worktreePath) &&
          !samePath(resolvePhysicalPath(worktree.path), physicalPath) &&
          physicalPathsOverlap(worktree.path, worktreePath)
      );

      if (overlap) {
        throw new MonkeError(
          `Worktree ${worktreePath} overlaps registered worktree ${overlap.path} of ${source}. Remove that worktree first.`
        );
      }
    }
  }
}

export function assertWorktreeUnlocked(entry: WorktreeEntry) {
  if (entry.locked === null) {
    return;
  }

  const reason = entry.locked === "" ? "" : `: ${entry.locked}`;
  throw new MonkeError(
    `Cannot remove locked worktree ${entry.path}${reason}. Check why it was locked. If the lock is no longer needed, run git worktree unlock <path>.`
  );
}

export function assertCanonicalSourceCheckout(runtime: Runtime, sourceRoot: string) {
  if (!path.isAbsolute(sourceRoot) || !existsSync(sourceRoot)) {
    throw new MonkeError(`Recorded Source checkout does not exist at canonical path ${sourceRoot}`);
  }

  if (!samePath(realpathSync.native(sourceRoot), sourceRoot)) {
    throw new MonkeError(`Recorded Source checkout path is not canonical: ${sourceRoot}`);
  }

  let context: ReturnType<typeof resolveRepoContext>;

  try {
    context = resolveRepoContext(runtime, sourceRoot, null);
  } catch (cause) {
    throw new MonkeError(
      `Cannot verify Source checkout ${sourceRoot}: ${errorMessage(ThrownValueSchema.parse(cause))}`
    );
  }

  if (
    !context.isSourceCheckout ||
    !samePath(context.sourceRoot, sourceRoot) ||
    !samePath(context.worktreeRoot, sourceRoot)
  ) {
    throw new MonkeError(`Recorded path ${sourceRoot} is not a repository's Source checkout.`);
  }
}

/**
 * A caller can authorize preserved edits. Hidden index entries still block removal without explicit
 * force.
 */
export function preflightWorktreeRemoval(
  runtime: Runtime,
  sourceRoot: string,
  targetPath: string,
  options: { force: boolean },
  authorizePreservedWork?: () => boolean
) {
  const worktree = validateRegisteredWorktreeForRemoval(runtime, sourceRoot, targetPath);

  if (options.force) {
    return { forceGitRemoval: true, worktree };
  }

  if (authorizePreservedWork?.()) {
    if (inspectWorktreeIndex(runtime, worktree.path).hasHiddenEntries) {
      throw new MonkeError(
        `Cannot remove preserved worktree with hidden index entries: ${worktree.path}`
      );
    }

    return { forceGitRemoval: true, worktree };
  }

  const { hasGitlinks } = assertCleanWorktree(runtime, worktree.path);
  const forceGitRemoval = hasGitlinks && hasInitializedSubmodules(runtime, worktree.path);

  if (forceGitRemoval) {
    // Git requires --force for initialized submodules. Recheck cleanliness before granting
    // that flag so it cannot discard changes found during the submodule check.
    assertCleanWorktree(runtime, worktree.path);
  }

  return { forceGitRemoval, worktree };
}

/** Validate one registered linked worktree before inspection or removal. */
export function validateRegisteredWorktreeForRemoval(
  runtime: Runtime,
  sourceRoot: string,
  targetPath: string
) {
  const target = path.normalize(targetPath);
  const worktrees = listWorktrees(runtime, sourceRoot);
  const entry = worktrees.find((worktree) => path.normalize(worktree.path) === target);

  if (entry === undefined || entry.prunable || !existsSync(entry.path)) {
    throw new MonkeError(`No removable registered worktree exists at ${targetPath}`);
  }

  assertWorktreeUnlocked(entry);

  if (samePath(entry.path, sourceRoot)) {
    throw new MonkeError(`Cannot remove the Source checkout at ${sourceRoot}.`);
  }

  const nested = worktrees.find(
    (other) =>
      !samePath(other.path, entry.path) &&
      !samePath(other.path, sourceRoot) &&
      worktreePathsOverlap(other.path, entry.path)
  );

  if (nested) {
    throw new MonkeError(
      `Worktree ${entry.path} overlaps another registered worktree ${nested.path}`
    );
  }

  assertWorktreeIdentity(runtime, sourceRoot, entry.path);

  return entry;
}

function assertCleanWorktree(runtime: Runtime, worktreePath: string) {
  const status = runtime.exec(
    "git",
    ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"],
    {
      cwd: worktreePath
    }
  ).stdout;

  if (status.trim() !== "") {
    throw new MonkeError(
      `Cannot remove dirty worktree ${worktreePath}. Commit or stash staged, modified, and untracked files first.`
    );
  }

  const index = inspectWorktreeIndex(runtime, worktreePath);

  if (index.hasHiddenEntries) {
    throw new MonkeError(
      `Cannot prove clean worktree ${worktreePath}: hidden index entries may conceal edits, including in submodules.`
    );
  }

  return index;
}

/** The first Git read behind {@link inspectWorktreeIndex}. */
export function indexEntriesRead(worktreePath: string): GitRead {
  return { args: ["ls-files", "-v", "--stage", "-z"], cwd: worktreePath };
}

/** Status cannot prove cleanliness for assume-unchanged or skip-worktree entries. */
export function inspectWorktreeIndex(runtime: Runtime, worktreePath: string) {
  const entries = runtime
    .exec("git", indexEntriesRead(worktreePath).args, { cwd: worktreePath })
    .stdout.split("\0");

  const hasHiddenEntries = entries.some((entry) => /^[a-zS] /u.test(entry));
  const hasGitlinks = entries.some((entry) => /^[A-Za-z] 160000 /u.test(entry));

  if (hasHiddenEntries || !hasGitlinks) {
    return { hasGitlinks, hasHiddenEntries };
  }

  const submodules = runtime.exec(
    "git",
    ["submodule", "foreach", "--quiet", "--recursive", "git ls-files -v -z"],
    { cwd: worktreePath }
  ).stdout;

  return {
    hasGitlinks,
    hasHiddenEntries: submodules.split("\0").some((entry) => /^[a-zS] /u.test(entry))
  };
}

function hasInitializedSubmodules(runtime: Runtime, worktreePath: string) {
  const status = runtime.exec("git", ["submodule", "status", "--recursive"], {
    cwd: worktreePath
  }).stdout;

  return status.split("\n").some((line) => line !== "" && !line.startsWith("-"));
}

function assertWorktreeIdentity(runtime: Runtime, sourceRoot: string, worktreePath: string) {
  let context: ReturnType<typeof resolveRepoContext>;

  try {
    context = resolveRepoContext(runtime, worktreePath, null);
  } catch (cause) {
    throw new MonkeError(
      `Cannot verify registered worktree ${worktreePath}: ${errorMessage(ThrownValueSchema.parse(cause))}`
    );
  }

  if (!samePath(context.sourceRoot, sourceRoot)) {
    throw new MonkeError(
      `Worktree ${worktreePath} belongs to ${context.sourceRoot}; expected ${sourceRoot}`
    );
  }

  if (context.isSourceCheckout || !samePath(context.worktreeRoot, worktreePath)) {
    throw new MonkeError(`Registered path ${worktreePath} is not that linked worktree's root`);
  }
}
