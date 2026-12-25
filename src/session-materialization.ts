import { ok, fail } from "node:assert/strict";

import pLimit from "p-limit";
import type { LimitFunction } from "p-limit";

import { errorMessage, MonkeError, ThrownValueSchema } from "./errors.ts";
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
  nodes: SessionMaterializationNode[];
  retryCommand: string;
  rootSourceRoot: string;
  state: SessionState;
  store: SessionStateStore;
}

export async function runSessionMaterialization(options: RunSessionMaterializationOptions) {
  const owner = new SessionStateOwner(options.store, beginGeneration(options.state, options.nodes));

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
        node,
        owner,
        preparation,
        reuse: reusableRoots.has(node.sourceRoot),
        runRepoMaterialization
      })
    );
  }

  const tasks = [...preparationPromises.values(), ...materializationPromises.values()];

  try {
    await Promise.all(tasks);
  } finally {
    // A task rejects only when the Session cannot be recorded. The caller then releases the global
    // lock, so first let the other repos finish: they still choose ports and write state.
    await Promise.allSettled(tasks);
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
    options.owner.replaceRepo(
      transitionRepo(options.owner.repo(options.node.sourceRoot), { blockedBy, phase: "blocked" })
    );

    return "blocked";
  }

  if (options.reuse) {
    return "materialized";
  }

  return await options.runRepoMaterialization(async () => {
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
  });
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
    state: SessionState
  ) {
    this.#state = state;
    this.store.checkpoint(state);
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
    repos[index] = repo;
    this.replaceState({ ...this.#state, repos });
  }

  replaceState(state: SessionState) {
    this.store.checkpoint(state);
    this.#state = state;
  }
}
