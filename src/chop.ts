import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import { requireSafeStaleRegistration } from "./cleanup-stale-registration.ts";
import { MonkeError } from "./errors.ts";
import {
  branchExists,
  getExpectedSessionRoot,
  listWorktrees,
  removeWorktree,
  resolveRepoContext
} from "./git.ts";
import { createLogger } from "./logger.ts";
import { containsPath, resolvePhysicalPath, samePath } from "./path-identity.ts";
import { getMonkeHome, withGlobalLock } from "./runtime.ts";
import { removeSession } from "./session-removal.ts";
import { assertOrdinaryWorktreeRemovable } from "./session-safety.ts";
import {
  assertNoSessionRecordsDirectory,
  findSessionOwner,
  getSessionStateFilePath,
  listSessionStates,
  listSessionStatesRelevantToRemoval,
  listSessionStatesRelevantToWorktrees,
  loadSessionState
} from "./session-state-store.ts";
import { requestShellDirectoryAfterRemoval } from "./shell.ts";
import { assertNoBlockingT3Threads } from "./t3-threads.ts";
import type { Runtime, SessionState } from "./types.ts";
import { removeWorktreeContainers } from "./worktree-containers.ts";
import {
  assertCanonicalSourceCheckout,
  assertNoOverlappingCheckouts,
  assertWorktreeUnlocked,
  preflightWorktreeRemoval
} from "./worktree-safety.ts";

interface OrdinaryChopTarget {
  kind: "ordinary";
  worktreePath: string;
}

interface SessionChopTarget {
  allStates: SessionState[];
  kind: "session";
  state: SessionState;
}

type ChopTarget = OrdinaryChopTarget | SessionChopTarget;

interface ChopOptions {
  cleanupFromSource?: boolean;
  force: boolean;
}

/** Remove one selected Session or Ordinary worktree while preserving local branches. */
export function runChop(runtime: Runtime, target: string | undefined, options: ChopOptions) {
  const home = getMonkeHome(runtime);

  const removed = withGlobalLock(home, () => {
    const invocation = resolveRepoContext(runtime, runtime.cwd, null);

    const selected = resolveChopTarget(runtime, home, invocation, target);

    if (!options.force) {
      assertNoBlockingT3Threads(
        runtime,
        selected.kind === "session"
          ? selected.state.repos.map((repo) => ({
              sourceRoot: repo.sourceRoot,
              worktreePath: repo.worktreePath
            }))
          : [{ sourceRoot: invocation.sourceRoot, worktreePath: selected.worktreePath }]
      );
    }

    if (selected.kind === "session") {
      assertNoOverlappingCheckouts(
        runtime,
        listKnownSourceRoots(selected.allStates, invocation.sourceRoot),
        selected.state.repos.map((repo) => repo.worktreePath)
      );

      const result = removeSession(runtime, home, selected, {
        ...options,
        invocationPath: invocation.worktreeRoot
      });

      if (result.outcome !== "removed") {
        throw result.cause;
      }

      return { kind: "session" as const, session: selected.state.session };
    }

    const states = listSessionStatesRelevantToRemoval(home, [selected.worktreePath]);
    assertNoSessionRecordsDirectory(states, selected.worktreePath);
    assertOrdinaryWorktreeRemovable(runtime, home, {
      sourceRoot: invocation.sourceRoot,
      sources: listKnownSourceRoots(states, invocation.sourceRoot),
      states,
      worktreePath: selected.worktreePath
    });

    const preflight = inspectOrdinaryWorktree(
      runtime,
      invocation.sourceRoot,
      selected.worktreePath,
      options
    );

    // Stop containers before the recheck so files they write on shutdown block removal instead of
    // being force-deleted.
    removeWorktreeContainers(runtime, preflight.worktree.path);

    const current = inspectOrdinaryWorktree(
      runtime,
      invocation.sourceRoot,
      selected.worktreePath,
      options
    );

    if (current.mode !== preflight.mode) {
      throw new MonkeError(
        `Ordinary worktree presence changed during chop at ${current.worktree.path}. Retry mt chop once the worktree settles.`
      );
    }

    if (current.worktree.branch !== preflight.worktree.branch) {
      throw new MonkeError(
        `Ordinary worktree HEAD changed from ${preflight.worktree.branch ?? "detached"} to ${current.worktree.branch ?? "detached"} at ${current.worktree.path}. Retry mt chop once the worktree settles.`
      );
    }

    removeWorktree(runtime, invocation.sourceRoot, current.worktree.path, {
      force: current.forceGitRemoval
    });

    return {
      kind: "ordinary" as const,
      removedInvocation: samePath(invocation.worktreeRoot, current.worktree.path),
      sourceRoot: invocation.sourceRoot,
      worktreePath: current.worktree.path
    };
  });

  if (removed.kind === "session") {
    createLogger(runtime).success(`Chopped Session ${removed.session}`);
  } else {
    createLogger(runtime).success(`Chopped Ordinary worktree ${removed.worktreePath}`);

    if (removed.removedInvocation) {
      requestShellDirectoryAfterRemoval(runtime, removed.sourceRoot);
    }
  }
}

/**
 * Source checkouts whose registered worktrees Chop must not reach. A deleted repository has none,
 * and an old record can name a path that another Session's worktree now uses.
 */
function listKnownSourceRoots(states: SessionState[], sourceRoot: string) {
  const recorded = states.flatMap((state) => state.repos);
  const sources = new Set([sourceRoot, ...recorded.map((repo) => repo.sourceRoot)]);

  return [...sources].filter(
    (source) =>
      existsSync(path.join(source, ".git")) &&
      !recorded.some((repo) => samePath(repo.worktreePath, source))
  );
}

function inspectOrdinaryWorktree(
  runtime: Runtime,
  sourceRoot: string,
  worktreePath: string,
  options: ChopOptions
) {
  assertCanonicalSourceCheckout(runtime, sourceRoot);

  if (existsSync(worktreePath)) {
    const checked = preflightWorktreeRemoval(runtime, sourceRoot, worktreePath, options);

    return {
      forceGitRemoval: checked.forceGitRemoval,
      mode: "live",
      worktree: checked.worktree
    };
  }

  const exact = listWorktrees(runtime, sourceRoot).find((entry) =>
    samePath(entry.path, worktreePath)
  );

  if (exact === undefined) {
    throw new MonkeError(`Chop target not found: ${worktreePath}`);
  }

  assertWorktreeUnlocked(exact);

  if (!options.force) {
    requireSafeStaleRegistration(runtime, sourceRoot, worktreePath);
  }

  return {
    forceGitRemoval: options.force,
    mode: "stale",
    worktree: exact
  };
}

function resolveChopTarget(
  runtime: Runtime,
  home: string,
  invocation: ReturnType<typeof resolveRepoContext>,
  target: string | undefined
): ChopTarget {
  let invocationOwner: SessionState | null = null;

  // Session state decides ownership, so an adopted worktree outside Monke home selects its Session.
  if (!invocation.isSourceCheckout) {
    invocationOwner = findSessionOwner(
      listSessionStatesRelevantToWorktrees(home, [invocation.worktreeRoot]),
      invocation.worktreeRoot,
      invocation.sourceRoot
    );

    if (
      invocationOwner === null &&
      isManagedWorktreePath(home, invocation.sourceRoot, invocation.worktreeRoot)
    ) {
      // Preserve fail-closed behavior when invalid state may be the missing owner.
      listSessionStates(home);
      throw new MonkeError(
        `Worktree ${invocation.worktreeRoot} is inside Monke home but has no valid owning Session state. Inspect Session state under Monke home or remove the worktree with Git.`
      );
    }

    if (invocationOwner !== null) {
      assertCanonicalSourceCheckout(runtime, invocationOwner.rootSourceRoot);
    }
  }

  if (target === undefined) {
    if (invocation.isSourceCheckout) {
      throw new MonkeError(
        "Choose a Session or worktree to remove. Run mt chop <target> from the Source checkout."
      );
    }

    if (invocationOwner !== null) {
      return validateSessionChopTarget(home, invocationOwner);
    }

    return { kind: "ordinary", worktreePath: invocation.worktreeRoot };
  }

  const rootScope = invocationOwner?.rootSourceRoot ?? invocation.sourceRoot;

  if (existsSync(getSessionStateFilePath(home, rootScope, target))) {
    return validateSessionChopTarget(home, loadSessionState(home, rootScope, target));
  }

  if (invocation.isSourceCheckout) {
    const retained = findRetainedSessionForSource(
      listSessionStatesRelevantToWorktrees(home, []),
      target,
      invocation.sourceRoot
    );

    if (retained !== null) {
      return validateSessionChopTarget(home, retained);
    }
  }

  const ordinaryCandidate = resolveOrdinaryTarget(runtime, invocation, target);

  const selectedOwner = findSessionOwner(
    listSessionStatesRelevantToWorktrees(home, [ordinaryCandidate.path]),
    ordinaryCandidate.path
  );

  if (selectedOwner !== null) {
    if (!samePath(selectedOwner.rootSourceRoot, rootScope)) {
      throw new MonkeError(
        `Session ${selectedOwner.session} is outside the current Root repo scope ${rootScope}. Retry mt chop from ${selectedOwner.rootSourceRoot}.`
      );
    }

    return validateSessionChopTarget(home, selectedOwner);
  }

  if (isManagedWorktreePath(home, invocation.sourceRoot, ordinaryCandidate.path)) {
    // Preserve fail-closed behavior when invalid state may be the missing owner.
    listSessionStates(home);
    throw new MonkeError(
      `Cannot Chop ${ordinaryCandidate.path} as an Ordinary worktree because it is inside Monke home. Target its owning Session, or inspect Session state if the record is missing.`
    );
  }

  if (!ordinaryCandidate.registered) {
    throw new MonkeError(
      `Chop target not found: No registered worktree in ${invocation.sourceRoot} matches target "${target}"`
    );
  }

  return { kind: "ordinary", worktreePath: ordinaryCandidate.path };
}

function validateSessionChopTarget(home: string, state: SessionState): SessionChopTarget {
  return {
    allStates: listSessionStatesRelevantToRemoval(
      home,
      state.repos.map((repo) => repo.worktreePath)
    ),
    kind: "session",
    state
  };
}

function findRetainedSessionForSource(states: SessionState[], session: string, sourceRoot: string) {
  const matches = states.filter(
    (state) =>
      state.session === session &&
      state.repos.some((repo) => samePath(repo.sourceRoot, sourceRoot)) &&
      state.repos.every((repo) => !existsSync(repo.worktreePath))
  );

  if (matches.length > 1) {
    throw new MonkeError(
      `Session ${session} is ambiguous for Source checkout ${sourceRoot}; retry from its Root repo Source checkout`
    );
  }

  return matches[0] ?? null;
}

function resolveOrdinaryTarget(
  runtime: Runtime,
  invocation: ReturnType<typeof resolveRepoContext>,
  target: string
) {
  const worktrees = listWorktrees(runtime, invocation.sourceRoot);
  const branchMatches = worktrees.filter((worktree) => worktree.branch === target);
  const unresolvedTargetPath = path.isAbsolute(target) ? target : path.resolve(runtime.cwd, target);

  // Missing worktrees intentionally stay lexical: stale recovery requires the
  // exact registered path so an alias cannot authorize pruning Git metadata.
  const targetPath = existsSync(unresolvedTargetPath)
    ? realpathSync.native(unresolvedTargetPath)
    : unresolvedTargetPath;

  const pathMatches = worktrees.filter((worktree) => samePath(worktree.path, targetPath));
  const matches = [...new Set([...branchMatches, ...pathMatches])];

  if (matches.length > 1) {
    throw new MonkeError(
      `Chop target "${target}" matches multiple registered worktrees: ${matches
        .map((worktree) => worktree.path)
        .join(", ")}. Pass the exact worktree path to select one.`
    );
  }

  const [match] = matches;

  if (match !== undefined) {
    return { path: match.path, registered: true };
  }

  if (branchExists(runtime, invocation.sourceRoot, target)) {
    throw new MonkeError(
      `Chop target not found: Local branch "${target}" has no registered worktree to Chop`
    );
  }

  return {
    path: targetPath,
    registered: false
  };
}

function isManagedWorktreePath(home: string, sourceRoot: string, worktreePath: string) {
  const managedRoot = path.join(home, "worktrees");
  const candidates = [worktreePath, resolvePhysicalPath(worktreePath)];

  // Symlinks above or below the managed root can hide a managed worktree from either path form.
  return [
    managedRoot,
    resolvePhysicalPath(managedRoot),
    resolvePhysicalPath(getExpectedSessionRoot(home, sourceRoot))
  ].some((root) => candidates.some((candidate) => containsPath(root, candidate)));
}
