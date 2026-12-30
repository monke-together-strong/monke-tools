import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { errorMessage, MonkeError, ThrownValueSchema } from "./errors.ts";
import { listWorktrees, resolveRepoContext } from "./git.ts";
import type { GitRead, WorktreeEntry } from "./git.ts";
import { containsPath, samePath, worktreePathsOverlap } from "./path-identity.ts";
import type { Runtime } from "./types.ts";

export function assertNoOverlappingCheckouts(
  runtime: Runtime,
  sources: string[],
  worktreePath: string
) {
  for (const source of sources) {
    if (containsPath(worktreePath, source)) {
      throw new MonkeError(`Worktree ${worktreePath} contains Source checkout ${source}`);
    }

    for (const worktree of listWorktrees(runtime, source)) {
      if (
        !samePath(worktree.path, source) &&
        !samePath(worktree.path, worktreePath) &&
        worktreePathsOverlap(worktree.path, worktreePath)
      ) {
        throw new MonkeError(
          `Worktree ${worktreePath} overlaps registered worktree ${worktree.path}`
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
  assertNoNestedLinkedWorktree(worktree.path);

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

/**
 * Git status hides worktrees in ignored directories, and removal deletes them with their edits.
 * Even explicit force covers only the target's own work.
 */
function assertNoNestedLinkedWorktree(worktreePath: string) {
  // A worktree that disappeared after validation has nothing left to protect.
  if (!existsSync(worktreePath)) {
    return;
  }

  const gitFiles = new Bun.Glob("**/.git").scanSync({ cwd: worktreePath, dot: true });

  for (const gitFile of gitFiles) {
    const nestedPath = path.join(worktreePath, path.dirname(gitFile));

    if (!samePath(nestedPath, worktreePath) && isLinkedWorktree(nestedPath)) {
      throw new MonkeError(
        `Cannot remove ${worktreePath}: it contains the worktree ${nestedPath}. Remove that worktree or move it with git worktree move first.`
      );
    }
  }
}

/** A submodule also has a `.git` file, but only a linked worktree's Git directory has `commondir`. */
function isLinkedWorktree(checkoutPath: string) {
  const gitDirectory = /^gitdir: (?<target>.+)$/mu.exec(
    readFileSync(path.join(checkoutPath, ".git"), "utf-8")
  )?.groups?.target;

  return (
    gitDirectory !== undefined &&
    existsSync(path.join(path.resolve(checkoutPath, gitDirectory), "commondir"))
  );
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
