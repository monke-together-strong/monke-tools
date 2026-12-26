import { ok, fail } from "node:assert/strict";

import pLimit from "p-limit";
import type { LimitFunction } from "p-limit";

import { errorMessage, MonkeError, ThrownValueSchema } from "./errors.ts";
import type { MaterializationLock } from "./materialization-lock.ts";
import { acquireCheckoutResourceLock, tryAcquireCheckoutResourceLock } from "./runtime.ts";
import { loadSessionState } from "./session-state-store.ts";
import type { SessionStateStore } from "./session-state-store.ts";
import type { SessionRepoState, SessionState } from "./types.ts";

// Use separate limits so Repo materialization can run while other worktrees are prepared.
const MAX_CONCURRENT_WORKTREE_PREPARATIONS = 4;
const MAX_CONCURRENT_REPO_MATERIALIZATIONS = 4;

export interface PreparedRepo {
  state: SessionRepoState;
  warnings: string[];
}

export interface SessionMaterializationNode {
  dependencyRoots: string[];
  initialState: SessionRepoState;
  materialize: (options: {
    checkpoint: (state: SessionRepoState) => void;
    /** The recorded state of a repo in this Session, by its Source checkout. */
    repoState: (sourceRoot: string) => SessionRepoState;
  }) => Promise<SessionRepoState>;
  prepare: (
    existingState: SessionRepoState,
    checkpoint: (state: SessionRepoState) => void
  ) => Promise<PreparedRepo>;
  sourceRoot: string;
}

export interface RunSessionMaterializationOptions {
  lock: MaterializationLock;
  nodes: SessionMaterializationNode[];
  retryCommand: string;
  rootSourceRoot: string;
  state: SessionState;
  store: SessionStateStore;
}

export async function runSessionMaterialization(options: RunSessionMaterializationOptions) {
  const state = beginGeneration(options.state, options.nodes);
  const unlocks: (() => void)[] = [];

  try {
    // Hold these until every repo is done. They keep Chop, Cleanup, resource commands, and a second
    // Spawn off this Session while the global lock is free, including in older mt versions.
    for (const repo of state.repos) {
      const acquire =
        repo.materializationStatus === "materialized"
          ? tryAcquireCheckoutResourceLock
          : acquireCheckoutResourceLock;

      const unlock = acquire(options.store.home, repo.worktreePath, { materializing: true });

      if (unlock) {
        unlocks.push(unlock);
      } else {
        // A finished dependency is running a command. That must not block a retry of the others,
        // but once it ends nothing else keeps resource commands off the dependency.
        options.lock.holdThroughout();
      }
    }

    await materializeSession(options, state);
  } finally {
    for (const unlock of unlocks.toReversed()) {
      unlock();
    }
  }
}

async function materializeSession(
  options: RunSessionMaterializationOptions,
  initialState: SessionState
) {
  const { lock } = options;
  const owner = new SessionStateOwner(options.store, lock, initialState);

  lock.onRegained = () => {
    options.store.invalidate();
    owner.adoptRecordedDiffBases();
  };

  const reusableRoots = new Set(
    options.nodes
      .filter((node) => owner.repo(node.sourceRoot).materializationStatus === "materialized")
      .map((node) => node.sourceRoot)
  );

  const runPreparation = pLimit(MAX_CONCURRENT_WORKTREE_PREPARATIONS);

  const preparationPromises = new Map(
    options.nodes.map((node) => [
      node.sourceRoot,
      runPreparation(async () => {
        try {
          const completed = await node.prepare(owner.repo(node.sourceRoot), (state) => {
            owner.replaceRepo(state);
          });

          owner.replaceRepo(
            transitionRepo(completed.state, {
              phase: "prepared",
              reused: reusableRoots.has(node.sourceRoot),
              warnings: completed.warnings
            })
          );

          return true;
        } catch (cause) {
          owner.replaceRepo(
            transitionRepo(owner.repo(node.sourceRoot), {
              message: errorMessage(ThrownValueSchema.parse(cause)),
              phase: "preparation-failed",
              reused: reusableRoots.has(node.sourceRoot)
            })
          );

          return false;
        }
      })
    ])
  );

  // Keep the lock until every worktree exists. Their plans describe the repos as they were when it
  // was taken, and another command could move a branch or create one with this Session's name.
  const preparing = lock.hold(() => Promise.allSettled(preparationPromises.values()));

  const runRepoMaterialization = pLimit(MAX_CONCURRENT_REPO_MATERIALIZATIONS);

  const materializationPromises = new Map<
    string,
    Promise<SessionRepoState["materializationStatus"]>
  >();

  for (const node of options.nodes) {
    const dependencyPromises = node.dependencyRoots.map((dependencyRoot) => {
      const dependency = materializationPromises.get(dependencyRoot);
      ok(
        dependency,
        `Dependency ${dependencyRoot} must precede ${node.sourceRoot} in materialization order`
      );

      return dependency;
    });

    const preparation = preparationPromises.get(node.sourceRoot);
    ok(preparation, `Missing Worktree preparation task for ${node.sourceRoot}`);
    materializationPromises.set(
      node.sourceRoot,
      materializeAfterPrerequisites({
        dependencyPromises,
        lock,
        node,
        owner,
        preparation,
        reuse: reusableRoots.has(node.sourceRoot),
        runRepoMaterialization
      })
    );
  }

  const tasks = [preparing, ...preparationPromises.values(), ...materializationPromises.values()];

  try {
    await Promise.all(tasks);
  } catch (cause) {
    // A task rejects only when the Session cannot be recorded, such as when the global lock does not
    // come back. Let the others finish first: they still choose ports and write state, and this
    // Session's checkouts are unlocked next.
    await Promise.allSettled(tasks);

    throw new MonkeError(
      `${errorMessage(ThrownValueSchema.parse(cause))}
Retry: ${options.retryCommand}`,
      { cause }
    );
  }

  const complete = owner.state.repos.every(
    (repo) =>
      repo.materializationStatus === "materialized" &&
      (repo.preparationStatus === "prepared" || repo.preparationStatus === "warning")
  );

  owner.replaceState({
    ...owner.state,
    generation: { ...owner.state.generation, status: complete ? "complete" : "incomplete" }
  });

  if (!complete) {
    throw new MonkeError(formatFailureReceipt(owner.state, options));
  }
}

async function materializeAfterPrerequisites(options: {
  dependencyPromises: Promise<SessionRepoState["materializationStatus"]>[];
  lock: MaterializationLock;
  node: SessionMaterializationNode;
  owner: SessionStateOwner;
  preparation: Promise<boolean>;
  reuse: boolean;
  runRepoMaterialization: LimitFunction;
}): Promise<SessionRepoState["materializationStatus"]> {
  const [preparationComplete, dependencyStatuses] = await Promise.all([
    options.preparation,
    Promise.all(options.dependencyPromises)
  ]);

  if (!preparationComplete) {
    return "failed";
  }

  const blockingIndex = dependencyStatuses.findIndex((status) => status !== "materialized");

  if (blockingIndex !== -1) {
    if (options.reuse) {
      return "blocked";
    }

    const blockedBy = options.node.dependencyRoots[blockingIndex];
    ok(blockedBy, "A blocked repo must identify its dependency");
    await options.lock.hold(() => {
      options.owner.replaceRepo(
        transitionRepo(options.owner.repo(options.node.sourceRoot), { blockedBy, phase: "blocked" })
      );
    });

    return "blocked";
  }

  if (options.reuse) {
    return "materialized";
  }

  return await options.runRepoMaterialization(() =>
    options.lock.hold(async () => {
      try {
        const completed = await options.node.materialize({
          checkpoint: (state) => {
            options.owner.replaceRepo(state);
          },
          repoState: (sourceRoot) => options.owner.repo(sourceRoot)
        });

        options.owner.replaceRepo(transitionRepo(completed, { phase: "materialized" }));

        return "materialized";
      } catch (cause) {
        options.owner.replaceRepo(
          transitionRepo(options.owner.repo(options.node.sourceRoot), {
            message: errorMessage(ThrownValueSchema.parse(cause)),
            phase: "materialization-failed"
          })
        );

        return "failed";
      }
    })
  );
}

type RepoTransition =
  | { phase: "pending" }
  | { phase: "prepared"; reused: boolean; warnings: string[] }
  | { message: string; phase: "preparation-failed"; reused: boolean }
  | { blockedBy: string; phase: "blocked" }
  | { phase: "materialized" }
  | { message: string; phase: "materialization-failed" };

/** Lifecycle fields change together; callers cannot submit an arbitrary patch bag. */
function transitionRepo(state: SessionRepoState, transition: RepoTransition): SessionRepoState {
  const cleared = { ...state, blockedBy: undefined, failure: undefined };

  switch (transition.phase) {
    case "pending": {
      return {
        ...cleared,
        materializationStatus: "pending",
        preparationStatus: "pending",
        preparationWarnings: undefined
      };
    }

    case "prepared": {
      return {
        ...cleared,
        materializationStatus: transition.reused ? "materialized" : "pending",
        preparationStatus: transition.warnings.length > 0 ? "warning" : "prepared",
        preparationWarnings: transition.warnings.length > 0 ? transition.warnings : undefined
      };
    }

    case "preparation-failed": {
      return {
        ...cleared,
        failure: { message: transition.message, phase: "worktree-preparation" },
        materializationStatus: transition.reused ? "materialized" : "failed",
        preparationStatus: "failed",
        preparationWarnings: undefined
      };
    }

    case "blocked": {
      return { ...cleared, blockedBy: transition.blockedBy, materializationStatus: "blocked" };
    }

    case "materialized": {
      return { ...cleared, materializationStatus: "materialized" };
    }

    case "materialization-failed": {
      return {
        ...cleared,
        failure: { message: transition.message, phase: "repo-materialization" },
        materializationStatus: "failed"
      };
    }

    default: {
      return fail(transition satisfies never);
    }
  }
}

function beginGeneration(state: SessionState, nodes: SessionMaterializationNode[]) {
  const startFresh = state.generation.status === "complete";

  const repos = nodes.map((node) => {
    const existing = node.initialState;

    if (!startFresh && existing.materializationStatus === "materialized") {
      return existing;
    }

    return transitionRepo(existing, { phase: "pending" });
  });

  return {
    ...state,
    generation: {
      number: state.generation.number + (state.generation.status === "incomplete" ? 0 : 1),
      status: "incomplete" as const
    },
    repos
  };
}

export function formatFailureReceipt(
  state: SessionState,
  options: { retryCommand: string; rootSourceRoot: string }
) {
  const lines = ["Session materialization incomplete.", "Receipt:"];

  for (const repo of state.repos) {
    lines.push(`  ${repo.sourceRoot}: ${formatRepoOutcome(repo)}`);
  }

  const root = state.repos.find((repo) => repo.sourceRoot === options.rootSourceRoot);

  if (root && (root.preparationStatus === "prepared" || root.preparationStatus === "warning")) {
    lines.push(`Prepared Root repo Session worktree: ${root.worktreePath}`);
  }

  lines.push(`Retry: ${options.retryCommand}`);

  return lines.join("\n");
}

function formatRepoOutcome(repo: SessionRepoState) {
  if (repo.preparationStatus === "failed" && repo.failure?.phase === "worktree-preparation") {
    return `failed (worktree preparation)\n    ${repo.failure.message}`;
  }

  if (repo.materializationStatus === "materialized") {
    return `materialized (${formatPreparationOutcome(repo)})`;
  }

  if (repo.materializationStatus === "blocked") {
    return `blocked by ${repo.blockedBy ?? "unknown dependency"} (${formatPreparationOutcome(repo)})`;
  }

  if (repo.failure) {
    return `failed (repo materialization; ${formatPreparationOutcome(repo)})\n    ${repo.failure.message}`;
  }

  return "prepared";
}

function formatPreparationOutcome(repo: SessionRepoState) {
  const warning = repo.preparationWarnings?.join("; ");

  return warning ? `warning: ${warning}` : "prepared";
}

/** The sole owner of serialized Session-state mutation during concurrent graph work. */
class SessionStateOwner {
  #state: SessionState;

  constructor(
    private readonly store: SessionStateStore,
    private readonly lock: MaterializationLock,
    state: SessionState
  ) {
    this.#state = state;
    this.replaceState(state);
  }

  /** The Diff base is the only Session state another command changes during materialization. */
  adoptRecordedDiffBases() {
    const { rootSourceRoot, session } = this.#state;
    const recorded = loadSessionState(this.store.home, rootSourceRoot, session);

    this.#state = {
      ...this.#state,
      repos: this.#state.repos.map((repo) => ({
        ...repo,
        diffBaseRef:
          recorded.repos.find((candidate) => candidate.sourceRoot === repo.sourceRoot)
            ?.diffBaseRef ?? repo.diffBaseRef
      }))
    };
  }

  get state() {
    return this.#state;
  }

  repo(sourceRoot: string) {
    const repo = this.#state.repos.find((candidate) => candidate.sourceRoot === sourceRoot);
    ok(repo, `Missing Session lifecycle state for ${sourceRoot}`);

    return repo;
  }

  replaceRepo(repo: SessionRepoState) {
    const index = this.#state.repos.findIndex(
      (candidate) => candidate.sourceRoot === repo.sourceRoot
    );

    ok(index !== -1, `Missing Session lifecycle state for ${repo.sourceRoot}`);
    const repos = [...this.#state.repos];
    // The caller's copy can predate a Diff base recorded during its bootstrap command.
    repos[index] = { ...repo, diffBaseRef: repos[index]?.diffBaseRef };
    this.replaceState({ ...this.#state, repos });
  }

  replaceState(state: SessionState) {
    this.lock.assertHeld();
    this.store.checkpoint(state);
    this.#state = state;
  }
}
