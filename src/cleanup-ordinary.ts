import pLimit from "p-limit";

import {
  collectCleanupEvidence,
  createCleanupEvidenceCache,
  decideCleanupEligibility,
  revalidateCleanupEvidence
} from "./cleanup-eligibility.ts";
import type { CleanupDecision, CleanupEvidenceCache } from "./cleanup-eligibility.ts";
import { assertRetainedHead, preserveDetachedHead } from "./cleanup-retained-head.ts";
import { inspectStaleRegistration } from "./cleanup-stale-registration.ts";
import { errorMessage, MonkeError, ThrownValueSchema } from "./errors.ts";
import { containsPath, samePath, worktreePathsOverlap } from "./path-identity.ts";
import type { OperationLock } from "./runtime.ts";
import type { UnownedWorktree } from "./session-cleanup-eligibility.ts";
import { listSessionStatesRelevantToWorktrees, scanSessionStates } from "./session-state-store.ts";
import { requestShellDirectoryAfterRemoval } from "./shell.ts";
import type { Runtime } from "./types.ts";
import { inspectWorktreeContainers, removeWorktreeContainers } from "./worktree-containers.ts";
import { scanWorktreeProcesses, stopStaleWorktreeProcesses } from "./worktree-processes.ts";
import {
  assertNoOverlappingCheckouts,
  preflightWorktreeRemoval,
  validateRegisteredWorktreeForRemoval
} from "./worktree-safety.ts";

const MAX_CONCURRENT_WORKTREES = 8;

interface OrdinaryOptions {
  recoveryCommand?: string;
  sourceRoots: string[];
}

/** Report what Cleanup would do. This has no effects, so the worktrees can share `evidence`. */
export async function previewOrdinaryWorktrees(
  runtime: Runtime,
  home: string,
  worktrees: UnownedWorktree[],
  options: OrdinaryOptions,
  evidence: CleanupEvidenceCache
): Promise<UnownedWorktree[]> {
  const settled = worktrees.map((worktree) => {
    try {
      return inspectRegistration(runtime, home, worktree, options.sourceRoots) === null
        ? null
        : staleRow(worktree, "would-clean");
    } catch (cause) {
      return failedRow(worktree, cause, false);
    }
  });

  return await decideRemaining(runtime, worktrees, settled, options, evidence);
}

/**
 * Remove eligible worktrees one at a time. Each removal collects its own evidence just before it
 * acts, because GitHub or an earlier recovery command can change what is safe to remove.
 */
export async function cleanupOrdinaryWorktrees(
  runtime: Runtime,
  home: string,
  worktrees: UnownedWorktree[],
  options: OrdinaryOptions,
  lock: OperationLock
): Promise<UnownedWorktree[]> {
  const settled: (UnownedWorktree | null)[] = [];

  for (const worktree of worktrees) {
    let attempted = false;

    try {
      const stale = inspectRegistration(runtime, home, worktree, options.sourceRoots);

      if (stale !== null) {
        removeStaleRegistration(runtime, home, worktree, options.sourceRoots, stale, lock, () => {
          attempted = true;
        });
        settled.push(staleRow(worktree, "cleaned"));
        continue;
      }

      if (!options.recoveryCommand) {
        // Without a recovery command, this run keeps every live worktree.
        settled.push(null);
        continue;
      }

      // oxlint-disable-next-line no-await-in-loop -- Recovery commands for one worktree can change candidates that follow it.
      const evidence = await collectOrdinaryEvidence(
        runtime,
        worktree,
        createCleanupEvidenceCache()
      );

      const decision = decideCleanupEligibility(evidence);

      if (!decision.eligible) {
        settled.push(skippedRow(worktree, decision));
        continue;
      }

      const { fingerprint } = scanSessionStates(home);

      const guard = () => {
        lock.assertHeld();

        if (scanSessionStates(home).fingerprint !== fingerprint) {
          throw new MonkeError(
            "Session ownership changed during Ordinary worktree cleanup. Inspect again before retrying."
          );
        }

        assertUnowned(runtime, home, worktree, options.sourceRoots);
        validateRegisteredWorktreeForRemoval(runtime, worktree.sourceRoot, worktree.worktreePath);
        const changed = revalidateCleanupEvidence(runtime, evidence);

        if (changed) {
          throw new MonkeError(
            `Ordinary worktree changed during inspection (${changed.code}). Inspect again before retrying.`
          );
        }
      };

      guard();
      const processes = scanWorktreeProcesses(runtime, [worktree.worktreePath]);

      const stopped = stopStaleWorktreeProcesses(runtime, processes, worktree.worktreePath, {
        beforeKill() {
          guard();
          attempted = true;
        }
      });

      if (stopped.recent.length > 0) {
        throw new MonkeError(
          "Ordinary worktree has process trees under a day old. Stop them or wait before retrying."
        );
      }

      if (evidence.branch === null && evidence.head) {
        guard();
        preserveDetachedHead(runtime, worktree.sourceRoot, worktree.worktreePath, evidence.head);
      }

      guard();
      attempted = true;
      runtime.exec("sh", ["-c", options.recoveryCommand], {
        cwd: worktree.sourceRoot,
        env: {
          MONKE_SESSION: evidence.branch ?? "",
          MONKE_SOURCE_ROOT: worktree.sourceRoot,
          MONKE_WORKTREE_PATH: worktree.worktreePath
        },
        timeoutSeconds: 60
      });
      guard();

      // Recovery can start new processes, and older bystanders can still be running.
      if (
        scanWorktreeProcesses(runtime, [worktree.worktreePath]).treesUnder(worktree.worktreePath)
          .length > 0
      ) {
        throw new MonkeError(
          "Ordinary worktree still has running processes after recovery. Stop them and inspect the worktree before retrying."
        );
      }

      removeLiveOrdinaryContainers(runtime, worktree.worktreePath, guard, () => {
        attempted = true;
      });

      const checked = preflightWorktreeRemoval(
        runtime,
        worktree.sourceRoot,
        worktree.worktreePath,
        { force: false }
      );

      if (evidence.branch === null && evidence.head) {
        assertRetainedHead(runtime, worktree.sourceRoot, worktree.worktreePath, evidence.head);
      }

      runtime.exec(
        "git",
        [
          "worktree",
          "remove",
          ...(checked.forceGitRemoval ? ["--force"] : []),
          worktree.worktreePath
        ],
        { cwd: worktree.sourceRoot }
      );

      if (containsPath(worktree.worktreePath, runtime.cwd)) {
        requestShellDirectoryAfterRemoval(runtime, worktree.sourceRoot);
      }

      settled.push({ ...worktree, eligible: true, outcome: "cleaned", reason: decision.code });
    } catch (cause) {
      settled.push(failedRow(worktree, cause, attempted));
    }
  }

  // Every effect is done, so the worktrees this run keeps can share evidence.
  return await decideRemaining(runtime, worktrees, settled, options, createCleanupEvidenceCache());
}

/** Decide the worktrees that have no `settled` row yet, without effects. */
async function decideRemaining(
  runtime: Runtime,
  worktrees: UnownedWorktree[],
  settled: (UnownedWorktree | null)[],
  options: OrdinaryOptions,
  cache: CleanupEvidenceCache
): Promise<UnownedWorktree[]> {
  const limit = pLimit(MAX_CONCURRENT_WORKTREES);

  const decide = async (worktree: UnownedWorktree): Promise<UnownedWorktree> => {
    try {
      const decision = decideCleanupEligibility(
        await collectOrdinaryEvidence(runtime, worktree, cache)
      );

      return decision.eligible && options.recoveryCommand
        ? { ...worktree, eligible: true, outcome: "would-clean", reason: decision.code }
        : skippedRow(worktree, decision);
    } catch (cause) {
      return failedRow(worktree, cause, false);
    }
  };

  return await Promise.all(
    worktrees.map(
      async (worktree, index) => settled[index] ?? (await limit(async () => await decide(worktree)))
    )
  );
}

/** Check ownership and registration. Returns the stale registration's identity, or null if live. */
function inspectRegistration(
  runtime: Runtime,
  home: string,
  worktree: UnownedWorktree,
  sources: string[]
) {
  assertUnowned(runtime, home, worktree, sources);
  const stale = inspectStaleRegistration(runtime, worktree.sourceRoot, worktree.worktreePath);

  if (stale === null) {
    validateRegisteredWorktreeForRemoval(runtime, worktree.sourceRoot, worktree.worktreePath);
  }

  return stale;
}

async function collectOrdinaryEvidence(
  runtime: Runtime,
  { sourceRoot, worktreePath }: UnownedWorktree,
  cache: CleanupEvidenceCache
) {
  return await collectCleanupEvidence(
    runtime,
    { allowDetached: true, sourceRoot, worktreePath },
    cache
  );
}

function staleRow(worktree: UnownedWorktree, outcome: "would-clean" | "cleaned"): UnownedWorktree {
  return { ...worktree, eligible: true, outcome, reason: "stale-registration" };
}

function skippedRow(worktree: UnownedWorktree, decision: CleanupDecision): UnownedWorktree {
  return {
    ...worktree,
    details: decision.evidence,
    eligible: false,
    outcome: "skipped",
    reason: decision.eligible ? "resource-recovery-required" : decision.code
  };
}

function failedRow(worktree: UnownedWorktree, cause: unknown, attempted: boolean): UnownedWorktree {
  return {
    ...worktree,
    eligible: false,
    inspectionFailed: !attempted,
    outcome: attempted ? "failed" : "skipped",
    reason: errorMessage(ThrownValueSchema.parse(cause))
  };
}

function removeLiveOrdinaryContainers(
  runtime: Runtime,
  worktreePath: string,
  guard: () => void,
  onAttempt: () => void
) {
  const containers = inspectWorktreeContainers(runtime, worktreePath);

  if (!containers || containers.stale) {
    return;
  }

  if (containers.matched.length === 0) {
    if (containers.missingDirMatches.length > 0) {
      removeWorktreeContainers(runtime, worktreePath, containers);
    }

    return;
  }

  guard();
  onAttempt();
  removeWorktreeContainers(runtime, worktreePath, containers);
  guard();
}

function assertUnowned(
  runtime: Runtime,
  home: string,
  worktree: UnownedWorktree,
  sources: string[]
) {
  const { records } = scanSessionStates(home);

  if (records.some((record) => record.state === null && record.references.length === 0)) {
    throw new MonkeError(
      "Cannot tell which worktrees are owned: a Session state file is unreadable. Inspect or fix the invalid files under Monke home's sessions directory, then rerun mt cleanup."
    );
  }

  const owners = listSessionStatesRelevantToWorktrees(home, [worktree.worktreePath]);

  if (
    owners.some((state) =>
      state.repos.some((repo) => worktreePathsOverlap(repo.worktreePath, worktree.worktreePath))
    )
  ) {
    throw new MonkeError(`A retained Session owns ${worktree.worktreePath}`);
  }

  if (
    samePath(worktree.sourceRoot, worktree.worktreePath) ||
    containsPath(worktree.worktreePath, home)
  ) {
    throw new MonkeError("Cannot remove a Source checkout or the Monke home");
  }

  assertNoOverlappingCheckouts(runtime, sources, worktree.worktreePath);
}

function removeStaleRegistration(
  runtime: Runtime,
  home: string,
  worktree: UnownedWorktree,
  sources: string[],
  stale: string,
  lock: OperationLock,
  beforeRemove: () => void
) {
  const { fingerprint } = scanSessionStates(home);

  if (
    scanWorktreeProcesses(runtime, [worktree.worktreePath]).treesUnder(worktree.worktreePath)
      .length > 0
  ) {
    throw new MonkeError("Stale registration still has running processes");
  }

  lock.assertHeld();
  assertUnowned(runtime, home, worktree, sources);

  if (
    scanSessionStates(home).fingerprint !== fingerprint ||
    inspectStaleRegistration(runtime, worktree.sourceRoot, worktree.worktreePath) !== stale
  ) {
    throw new MonkeError("Stale registration changed before removal");
  }

  const staleContainers = inspectWorktreeContainers(runtime, worktree.worktreePath);

  if (staleContainers?.stale) {
    removeWorktreeContainers(runtime, worktree.worktreePath, staleContainers);
  }

  beforeRemove();
  runtime.exec("git", ["worktree", "remove", worktree.worktreePath], {
    cwd: worktree.sourceRoot
  });
}
