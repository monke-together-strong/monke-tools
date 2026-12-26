import { ok } from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { openCodexWorkspace } from "./codex.ts";
import { reconcileCodiff } from "./codiff.ts";
import { loadResolvedGraph } from "./config.ts";
import { MonkeError } from "./errors.ts";
import {
  branchExists,
  getExpectedWorktreePath,
  getSessionWorktreePath,
  resolveDefaultBranchRef,
  resolveStartRef,
  resolveRepoContext,
  runGit,
  validateWorktreeForSession
} from "./git.ts";
import type { PinnedStartRef } from "./git.ts";
import {
  INSTALL_MANIFEST_FILENAME,
  loadActiveToolInstall,
  loadToolInstall
} from "./install-manifest.ts";
import { createLogger } from "./logger.ts";
import { MaterializationLock } from "./materialization-lock.ts";
import { physicalPathsOverlap, samePath } from "./path-identity.ts";
import { reconcileProjectSkills } from "./project-skills.ts";
import { createInitialRepoLifecycleState, materializeRepo } from "./repo-materialization.ts";
import { runCheckoutSetup } from "./resource-lifecycle.ts";
import { getMonkeHome, isCheckoutMaterializing } from "./runtime.ts";
import { formatFailureReceipt, runSessionMaterialization } from "./session-materialization.ts";
import type { SessionMaterializationNode } from "./session-materialization.ts";
import { assertSessionWorktreeClaim } from "./session-safety.ts";
import {
  ensureSessionPrefix,
  findSessionOwner,
  getSessionStateFilePath,
  loadSessionState,
  SessionStateStore
} from "./session-state-store.ts";
import { shellQuote } from "./shell-quote.ts";
import { requestShellDirectory } from "./shell.ts";
import type { RepoConfig, Runtime, SessionRepoState, SessionState } from "./types.ts";
import {
  assertFreshSessionWorktreeAvailable,
  planWorktreePreparation,
  prepareWorktree
} from "./worktree-preparation.ts";
import type { WorktreePlan } from "./worktree-preparation.ts";

export type SpawnOptions =
  | {
      /** Whether dirty source state is copied into newly created Session worktrees. */
      copyDirty: boolean;
      /** Spawn from the invoking checkout's current HEAD. */
      mode: "current-head";
    }
  | {
      /** Spawn from an existing branch named after the Session. */
      mode: "session-branch";
    }
  | {
      /** Root repo start ref; defaults to its default branch. */
      from?: string;
      /** Spawn from pinned start refs: `from` for the Root repo, default branches for the rest. */
      mode: "default-branch";
    };

type SpawnSourcePlan =
  | Extract<SpawnOptions, { mode: "current-head" | "session-branch" }>
  | { attempt: "fresh" | "resume"; from?: string; mode: "default-branch" };

export interface SpawnRunOptions {
  codex?: boolean;
}

interface RepoLifecycleNodeContext {
  home: string;
  lock: MaterializationLock;
  retryCommand: string;
  rootSourceRoot: string;
  runtime: Runtime;
  session: string;
  store: SessionStateStore;
}

interface ConfiguredSpawn {
  getStartRef: (sourceRoot: string) => PinnedStartRef;
  home: string;
  reposInOrder: RepoConfig[];
  rootSourceRoot: string;
  rootWorktreePath: string;
  runtime: Runtime;
  session: string;
  sessionState: SessionState;
  sourcePlan: SpawnSourcePlan;
  store: SessionStateStore;
  worktreePlans: Map<string, WorktreePlan>;
}

/**
 * Create or update a Session. Bootstrap commands run outside the global lock; every other step of
 * Worktree preparation and Repo materialization holds it.
 */
export async function runSpawn(
  runtime: Runtime,
  session: string,
  spawnOptions: SpawnOptions,
  runOptions: SpawnRunOptions = {}
) {
  if (!session) {
    throw new MonkeError("mt spawn requires a Session name");
  }

  const home = getMonkeHome(runtime);
  const context = resolveRepoContext(runtime, runtime.cwd, null);

  const rootWorktreePath = await MaterializationLock.use(runtime, home, "patient", (lock) =>
    spawnSessionLocked({
      home,
      lock,
      rootCheckoutRoot: context.worktreeRoot,
      rootSourceRoot: context.sourceRoot,
      runtime,
      session,
      spawnOptions
    })
  );

  createLogger(runtime).success(`Spawned or updated Session ${session}`);
  requestShellDirectory(runtime, rootWorktreePath);

  if (runOptions.codex === true) {
    openCodexWorkspace(runtime, rootWorktreePath);
  }
}

/** Create or update a Session. The global lock is released while bootstrap commands run. */
export async function spawnSessionLocked(request: {
  home: string;
  lock: MaterializationLock;
  rootCheckoutRoot?: string;
  rootSourceRoot: string;
  runtime: Runtime;
  session: string;
  spawnOptions: SpawnOptions;
}) {
  const { home, rootSourceRoot, runtime, session, spawnOptions } = request;
  const store = new SessionStateStore(home);

  const execution = await prepareSpawn(
    runtime,
    store,
    rootSourceRoot,
    session,
    spawnOptions,
    request.rootCheckoutRoot ?? rootSourceRoot
  );

  await runSessionMaterialization({
    lock: request.lock,
    nodes: createSpawnMaterializationNodes(execution, request.lock),
    retryCommand: formatSpawnRetryCommand(execution.session, execution.sourcePlan),
    rootSourceRoot: execution.rootSourceRoot,
    state: execution.sessionState,
    store
  });

  return execution.rootWorktreePath;
}

async function prepareSpawn(
  runtime: Runtime,
  store: SessionStateStore,
  rootSourceRoot: string,
  session: string,
  spawnOptions: SpawnOptions,
  rootCheckoutRoot: string
) {
  const { home } = store;
  const retainedState = store.get(rootSourceRoot, session);
  const sourcePlan = resolveSpawnSourcePlan(retainedState, session, spawnOptions);
  assertSpawnRequest(runtime, rootSourceRoot, session, sourcePlan);
  assertStartIsSettled(store, rootSourceRoot, rootCheckoutRoot, sourcePlan);
  const rootWorktreePath = getSessionWorktreePath(home, rootSourceRoot, session, retainedState);

  const getStartRef = createStartRefResolver(runtime, rootSourceRoot, {
    checkoutRoot: rootCheckoutRoot,
    from: sourcePlan.mode === "default-branch" ? sourcePlan.from : undefined
  });

  const rootStartRef =
    sourcePlan.mode === "default-branch" && sourcePlan.attempt === "fresh"
      ? getStartRef(rootSourceRoot)
      : null;

  const resumedState =
    sourcePlan.mode === "default-branch" && sourcePlan.attempt === "resume"
      ? retainedState
      : undefined;

  let rootConfigRef = rootStartRef?.pinnedRef;

  if (rootConfigRef === undefined && resumedState) {
    rootConfigRef = requirePinnedRef(resumedState, rootSourceRoot);
  } else if (rootConfigRef === undefined && sourcePlan.mode === "session-branch") {
    rootConfigRef = session;
  }

  const rootConfigExists = spawnRootConfigExists(runtime, rootSourceRoot, rootConfigRef);

  if (!rootConfigExists) {
    // Only Spawn without a config records a generation that has not started.
    if (retainedState && retainedState.generation.status !== "not-started") {
      throw new MonkeError(
        [
          `monke.yml is missing for retained configured Session ${session} at ${rootSourceRoot}.`,
          "The retained Session state and Cleanup obligations were preserved.",
          `Retry: ${formatSpawnRetryCommand(session, sourcePlan)}`
        ].join("\n")
      );
    }

    return await spawnWithoutConfig(
      runtime,
      store,
      rootSourceRoot,
      session,
      sourcePlan,
      rootStartRef,
      rootCheckoutRoot
    );
  }

  const graph = loadSpawnGraph(
    runtime,
    rootSourceRoot,
    session,
    sourcePlan,
    getStartRef,
    resumedState
  );

  const prepared = prepareSpawnMaterialization(
    runtime,
    store,
    rootSourceRoot,
    session,
    sourcePlan,
    graph.reposInMaterializationOrder,
    rootCheckoutRoot
  );

  return {
    ...prepared,
    getStartRef,
    home,
    reposInOrder: graph.reposInMaterializationOrder,
    rootSourceRoot,
    rootWorktreePath,
    runtime,
    session,
    sourcePlan,
    store
  } satisfies ConfiguredSpawn;
}

function createSpawnMaterializationNodes(execution: ConfiguredSpawn, lock: MaterializationLock) {
  const { sourcePlan } = execution;

  return execution.reposInOrder.map((repoConfig) => {
    const plan = execution.worktreePlans.get(repoConfig.sourceRoot);
    ok(plan, `Missing Worktree preparation plan for ${repoConfig.sourceRoot}`);

    const recordedState = execution.sessionState.repos.find(
      (repo) => repo.sourceRoot === repoConfig.sourceRoot
    );

    const initialState = {
      ...createInitialRepoLifecycleState(
        repoConfig,
        getExpectedWorktreePath(execution.home, repoConfig.sourceRoot, execution.session),
        recordedState
      ),
      ...plan.pendingDirtyCarry
    };

    if (plan.freshDiffBaseRef !== undefined) {
      initialState.diffBaseRef = plan.freshDiffBaseRef;
    }

    if (sourcePlan.mode === "default-branch" && sourcePlan.attempt === "fresh") {
      const startRef = execution.getStartRef(repoConfig.sourceRoot);
      initialState.diffBaseRef = startRef.ref;
      initialState.pinnedRef = startRef.pinnedRef;
    }

    return createRepoLifecycleNode({
      context: {
        home: execution.home,
        lock,
        retryCommand: formatSpawnRetryCommand(execution.session, sourcePlan),
        rootSourceRoot: execution.rootSourceRoot,
        runtime: execution.runtime,
        session: execution.session,
        store: execution.store
      },
      initialState,
      prepare: async (lifecycleState, checkpoint) =>
        await prepareWorktree(execution.runtime, {
          existingState: lifecycleState,
          home: execution.home,
          onWorktreeReady: checkpoint,
          plan,
          seedPaths: repoConfig.seedPaths,
          session: execution.session
        }),
      repoConfig
    });
  });
}

function createRepoLifecycleNode(options: {
  context: RepoLifecycleNodeContext;
  initialState: SessionRepoState;
  prepare: SessionMaterializationNode["prepare"];
  repoConfig: RepoConfig;
}) {
  const { context, repoConfig } = options;

  return {
    dependencyRoots: repoConfig.externalInOrder.map((dependency) => dependency.absoluteRepoRoot),
    initialState: options.initialState,
    async materialize({ checkpoint, repoState }) {
      const existingState = repoState(repoConfig.sourceRoot);

      return await materializeRepo({
        dependencyState: repoState,
        existingState,
        lock: context.lock,
        persistRepoState: checkpoint,
        repoConfig,
        retryCommand: context.retryCommand,
        rootSourceRoot: context.rootSourceRoot,
        runtime: context.runtime,
        session: context.session,
        store: context.store,
        worktreePath: existingState.worktreePath
      });
    },
    async prepare(existingState, checkpoint) {
      if (existingState.materializationStatus === "materialized") {
        validateWorktreeForSession(
          context.runtime,
          repoConfig.sourceRoot,
          existingState.worktreePath,
          context.session
        );
      }

      return await options.prepare(existingState, checkpoint);
    },
    sourceRoot: repoConfig.sourceRoot
  } satisfies SessionMaterializationNode;
}

function assertSpawnRequest(
  runtime: Runtime,
  rootSourceRoot: string,
  session: string,
  options: SpawnOptions
) {
  if (session === "") {
    throw new MonkeError("mt spawn requires a Session name");
  }

  if (options.mode === "session-branch" && !branchExists(runtime, rootSourceRoot, session)) {
    throw new MonkeError(
      `Session branch "${session}" does not exist for ${rootSourceRoot}; cannot spawn from it`
    );
  }
}

/**
 * A bootstrap command can commit, switch, or edit its checkout until it finishes. Refuse to start
 * from that checkout or its branch. Do not wait: the bootstrap command itself can run this Spawn.
 */
function assertStartIsSettled(
  store: SessionStateStore,
  rootSourceRoot: string,
  checkoutRoot: string,
  sourcePlan: SpawnSourcePlan
) {
  const from =
    sourcePlan.mode === "default-branch" && sourcePlan.attempt === "fresh"
      ? sourcePlan.from
      : undefined;

  if (sourcePlan.mode !== "current-head" && from === undefined) {
    return;
  }

  // `topic~2` and `topic^{commit}` still start from the branch.
  const branch = from?.replace(/(?:[~^:]|@\{).*$/su, "").replace(/^(?:refs\/)?heads\//u, "");

  for (const state of store.list()) {
    const unsettled = state.repos.find(
      (repo) =>
        isCheckoutMaterializing(store.home, repo.worktreePath) &&
        (physicalPathsOverlap(repo.worktreePath, checkoutRoot) ||
          (branch === state.session && samePath(repo.sourceRoot, rootSourceRoot)))
    );

    if (unsettled) {
      throw new MonkeError(
        `Session ${state.session} is still being materialized, so ${unsettled.worktreePath} can hold temporary commits or edits. Wait for it to finish, then retry.`
      );
    }
  }
}

function resolveSpawnSourcePlan(
  state: SessionState | undefined,
  session: string,
  spawnOptions: SpawnOptions
): SpawnSourcePlan {
  if (state && state.generation.status === "complete") {
    const retainedOptions = retainedSpawnOptions(state);

    // A completed Session pins its source identity only. Dirty-carry policy is not part of that
    // identity, so changing it alone re-spawns the same Session rather than failing.
    if (spawnOptions.mode === "default-branch" || spawnOptions.mode !== retainedOptions.mode) {
      throw new MonkeError(
        `Session ${session} is a completed Session using ${formatSpawnPolicy(retainedOptions)}; use a new Session name to change or refresh its source identity`
      );
    }
  }

  if (state && state.generation.status !== "complete") {
    const retainedOptions = retainedSpawnOptions(state);

    if (!isImplicitSpawnRequest(spawnOptions) && !sameSpawnOptions(spawnOptions, retainedOptions)) {
      throw new MonkeError(
        `Session ${session} has an incomplete Spawn using ${formatSpawnPolicy(retainedOptions)}; retry with ${formatSpawnRetryCommand(session, retainedOptions)}`
      );
    }

    if (retainedOptions.mode === "default-branch") {
      return { ...retainedOptions, attempt: "resume" };
    }

    return retainedOptions;
  }

  if (spawnOptions.mode !== "default-branch") {
    return spawnOptions;
  }

  if (!state) {
    return { ...spawnOptions, attempt: "fresh" };
  }

  throw new MonkeError(
    `Session state already exists for "${session}"; -m and --from require a fresh Session. Choose a new Session name, or run mt chop ${shellQuote(session)} first.`
  );
}

export function assertSpawnSourcePolicy(
  home: string,
  rootSourceRoot: string,
  session: string,
  spawnOptions: SpawnOptions
) {
  const state = existsSync(getSessionStateFilePath(home, rootSourceRoot, session))
    ? loadSessionState(home, rootSourceRoot, session)
    : undefined;

  resolveSpawnSourcePlan(state, session, spawnOptions);
}

function retainedSpawnOptions(state: SessionState): SpawnOptions {
  if (state.spawnSource === "default-branch") {
    return { from: state.spawnFrom, mode: "default-branch" };
  }

  if (state.spawnSource === "session-branch") {
    return { mode: "session-branch" };
  }

  return { copyDirty: state.copyDirty ?? true, mode: "current-head" };
}

function isImplicitSpawnRequest(options: SpawnOptions) {
  return options.mode === "current-head" && options.copyDirty;
}

function sameSpawnOptions(left: SpawnOptions, right: SpawnOptions) {
  if (left.mode === "current-head") {
    return right.mode === "current-head" && left.copyDirty === right.copyDirty;
  }

  if (left.mode === "default-branch") {
    return right.mode === "default-branch" && left.from === right.from;
  }

  return left.mode === right.mode;
}

function formatSpawnPolicy(options: SpawnOptions) {
  if (options.mode === "default-branch") {
    return options.from === undefined
      ? "the pinned default branch"
      : `the pinned start ref ${options.from}`;
  }

  if (options.mode === "session-branch") {
    return "the retained Session branch";
  }

  return options.copyDirty ? "current HEAD with dirty carry" : "clean current HEAD";
}

function formatSpawnRetryCommand(session: string, options: SpawnOptions) {
  const command = `mt spawn ${shellQuote(session)}`;

  if (options.mode === "default-branch") {
    return options.from === undefined
      ? `${command} -m`
      : `${command} --from ${shellQuote(options.from)}`;
  }

  if (options.mode === "current-head" && !options.copyDirty) {
    return `${command} --no-dirty`;
  }

  return command;
}

/** Memoize start refs so graph loading and worktree creation use the same pinned commit. */
function createStartRefResolver(
  runtime: Runtime,
  rootSourceRoot: string,
  root: { checkoutRoot: string; from: string | undefined }
): (sourceRoot: string) => PinnedStartRef {
  const startRefs = new Map<string, PinnedStartRef>();

  return (sourceRoot) => {
    const cached = startRefs.get(sourceRoot);

    if (cached !== undefined) {
      return cached;
    }

    // Resolve --from in the invoking checkout so per-worktree refs such as HEAD mean that
    // checkout's; other refs resolve the same in every worktree.
    const resolved =
      root.from !== undefined && sourceRoot === rootSourceRoot
        ? resolveStartRef(runtime, root.checkoutRoot, root.from)
        : resolveDefaultStartRef(runtime, sourceRoot);

    startRefs.set(sourceRoot, resolved);

    return resolved;
  };
}

function resolveDefaultStartRef(runtime: Runtime, sourceRoot: string) {
  const ref = resolveDefaultBranchRef(runtime, sourceRoot);

  return { pinnedRef: runGit(runtime, sourceRoot, ["rev-parse", `${ref}^{commit}`]).trim(), ref };
}

function spawnRootConfigExists(
  runtime: Runtime,
  rootSourceRoot: string,
  configRef: string | undefined
) {
  const ref = configRefOrLocal(runtime, rootSourceRoot, configRef);

  if (ref !== undefined) {
    return gitPathExistsAtRef(runtime, rootSourceRoot, ref, "monke.yml");
  }

  return existsSync(path.join(rootSourceRoot, "monke.yml"));
}

/** A gitignored Source checkout monke.yml stands in for a ref that has none. */
function configRefOrLocal(runtime: Runtime, sourceRoot: string, ref: string | undefined) {
  if (ref === undefined || gitPathExistsAtRef(runtime, sourceRoot, ref, "monke.yml")) {
    return ref;
  }

  const ignored = runtime.exec("git", ["check-ignore", "-q", "monke.yml"], {
    allowFailure: true,
    cwd: sourceRoot
  });

  return ignored.exitCode === 0 ? undefined : ref;
}

/**
 * Run Worktree preparation for the Root repo only, skip Repo materialization, and fail with the
 * generation-0 receipt.
 */
async function spawnWithoutConfig(
  runtime: Runtime,
  store: SessionStateStore,
  rootSourceRoot: string,
  session: string,
  sourcePlan: SpawnSourcePlan,
  rootStartRef: PinnedStartRef | null,
  rootCheckoutRoot: string
): Promise<never> {
  const { home } = store;
  const priorSessionState = store.get(rootSourceRoot, session);

  const existingRepoState = priorSessionState?.repos.find(
    (repo) => repo.sourceRoot === rootSourceRoot
  );

  const plan = planWorktreePreparation(runtime, {
    home,
    repos: [{ checkoutRoot: rootCheckoutRoot, sourceRoot: rootSourceRoot }],
    retainedState: priorSessionState,
    session,
    source: sourcePlan
  }).get(rootSourceRoot);

  ok(plan, `Missing Worktree preparation plan for ${rootSourceRoot}`);
  const worktreePath = getSessionWorktreePath(home, rootSourceRoot, session, priorSessionState);

  // Record the Diff base before creating the worktree, so a retry keeps it after the Session branch exists.
  const pendingRepoState = createInitialRepoLifecycleState(
    { cleanupCommand: undefined, sourceRoot: rootSourceRoot },
    worktreePath,
    {
      ...existingRepoState,
      ...plan.pendingDirtyCarry,
      assignedPorts: [],
      cleanupObligated: false,
      diffBaseRef: rootStartRef?.ref ?? plan.freshDiffBaseRef ?? existingRepoState?.diffBaseRef,
      materializationStatus: "pending",
      pinnedRef:
        sourcePlan.mode === "default-branch"
          ? (rootStartRef?.pinnedRef ?? existingRepoState?.pinnedRef)
          : undefined,
      preparationStatus: "pending",
      sourceRoot: rootSourceRoot,
      worktreePath
    }
  );

  const pendingState: SessionState = {
    ...priorSessionState,
    ...spawnSourceState(sourcePlan),
    generation: { number: 0, status: "not-started" },
    repos: [pendingRepoState],
    rootSourceRoot,
    session,
    version: 3
  };

  assertSessionWorktreeClaim(store, pendingState);

  if (sourcePlan.mode === "default-branch" && sourcePlan.attempt === "fresh") {
    assertFreshSessionWorktreeAvailable(runtime, home, rootSourceRoot, session);
  }

  store.checkpoint(pendingState);

  const prepared = await prepareWorktree(runtime, {
    existingState: pendingRepoState,
    home,
    plan,
    seedPaths: [],
    session
  });

  const preparedState: SessionState = {
    ...pendingState,
    repos: [{ ...prepared.state, preparationStatus: "prepared" }]
  };

  store.checkpoint(preparedState);
  runtime.writeStderr(
    `Warning: no monke.yml found for ${rootSourceRoot}; prepared the Session worktree without materializing it.\n`
  );
  throw new MonkeError(
    formatFailureReceipt(preparedState, {
      retryCommand: formatSpawnRetryCommand(session, sourcePlan),
      rootSourceRoot
    })
  );
}

function spawnSourceState(sourcePlan: SpawnSourcePlan) {
  return {
    copyDirty: sourcePlan.mode === "current-head" ? sourcePlan.copyDirty : undefined,
    graphSource: sourcePlan.mode === "current-head" ? undefined : ("session-branch" as const),
    spawnFrom: sourcePlan.mode === "default-branch" ? sourcePlan.from : undefined,
    spawnSource: sourcePlan.mode === "current-head" ? undefined : sourcePlan.mode
  };
}

function loadSpawnGraph(
  runtime: Runtime,
  rootSourceRoot: string,
  session: string,
  sourcePlan: SpawnSourcePlan,
  getStartRef: (sourceRoot: string) => PinnedStartRef,
  resumedState: SessionState | undefined
) {
  if (sourcePlan.mode === "default-branch") {
    if (sourcePlan.attempt === "resume") {
      if (!resumedState) {
        throw new MonkeError(`Missing retained Session state for ${session}`);
      }

      return loadGraphAtRefs(runtime, rootSourceRoot, (sourceRoot) =>
        requirePinnedRef(resumedState, sourceRoot)
      );
    }

    return loadGraphAtRefs(
      runtime,
      rootSourceRoot,
      (sourceRoot) => getStartRef(sourceRoot).pinnedRef
    );
  }

  if (sourcePlan.mode === "session-branch") {
    return loadGraphAtRefs(runtime, rootSourceRoot, (sourceRoot) =>
      sourceRoot === rootSourceRoot ? session : undefined
    );
  }

  return loadResolvedGraph(runtime, rootSourceRoot);
}

/** Without a pinned ref, read configuration and files from the Source checkout. */
function loadGraphAtRefs(
  runtime: Runtime,
  rootSourceRoot: string,
  refForRepo: (sourceRoot: string) => string | undefined
) {
  return loadResolvedGraph(runtime, rootSourceRoot, {
    pathExists(sourceRoot, relativePath) {
      const ref = configRefOrLocal(runtime, sourceRoot, refForRepo(sourceRoot));

      return ref === undefined
        ? existsSync(path.join(sourceRoot, relativePath))
        : gitPathExistsAtRef(runtime, sourceRoot, ref, relativePath);
    },
    readRepoConfig(sourceRoot) {
      const ref = configRefOrLocal(runtime, sourceRoot, refForRepo(sourceRoot));

      return ref === undefined
        ? readFileSync(path.join(sourceRoot, "monke.yml"), "utf-8")
        : readGitPathAtRef(runtime, sourceRoot, ref, "monke.yml");
    }
  });
}

function requirePinnedRef(state: SessionState, sourceRoot: string) {
  const pinnedRef = state.repos.find((repo) => repo.sourceRoot === sourceRoot)?.pinnedRef;

  if (!pinnedRef) {
    throw new MonkeError(`Missing pinned start commit for ${sourceRoot}`);
  }

  return pinnedRef;
}

function prepareSpawnMaterialization(
  runtime: Runtime,
  store: SessionStateStore,
  rootSourceRoot: string,
  session: string,
  sourcePlan: SpawnSourcePlan,
  reposInOrder: RepoConfig[],
  rootCheckoutRoot: string
) {
  const { home } = store;
  const retainedState = store.get(rootSourceRoot, session);

  const worktreePlans = planWorktreePreparation(runtime, {
    home,
    repos: reposInOrder.map(({ sourceRoot }) => ({
      checkoutRoot: sourceRoot === rootSourceRoot ? rootCheckoutRoot : sourceRoot,
      sourceRoot
    })),
    retainedState,
    session,
    source: sourcePlan
  });

  const sessionState = {
    ...planSessionState(store, rootSourceRoot, session, reposInOrder, { retainedState }),
    ...spawnSourceState(sourcePlan)
  };

  if (sourcePlan.mode === "default-branch" && sourcePlan.attempt === "fresh") {
    for (const repoConfig of reposInOrder) {
      assertFreshSessionWorktreeAvailable(runtime, home, repoConfig.sourceRoot, session);
    }
  }

  return { sessionState, worktreePlans };
}

function planSessionState(
  store: SessionStateStore,
  rootSourceRoot: string,
  session: string,
  reposInOrder: RepoConfig[],
  options: { retainedState?: SessionState; rootWorktreePath?: string }
): SessionState {
  const { retainedState, rootWorktreePath } = options;

  if (retainedState) {
    ensureSessionPrefix(
      retainedState,
      reposInOrder.map((repo) => repo.sourceRoot)
    );
  }

  const state: SessionState = retainedState ?? {
    generation: { number: 0, status: "not-started" },
    repos: reposInOrder.map((repo) =>
      createInitialRepoLifecycleState(
        repo,
        samePath(repo.sourceRoot, rootSourceRoot) && rootWorktreePath !== undefined
          ? rootWorktreePath
          : getExpectedWorktreePath(store.home, repo.sourceRoot, session)
      )
    ),
    rootSourceRoot,
    session,
    version: 3
  };

  assertSessionWorktreeClaim(store, state);

  return state;
}

export function loadResolvedGraphForSession(
  runtime: Runtime,
  rootSourceRoot: string,
  sessionState: SessionState | undefined
) {
  if (sessionState?.graphSource !== "session-branch") {
    return loadResolvedGraph(runtime, rootSourceRoot);
  }

  const sessionRepoRoots = new Set(sessionState.repos.map((repo) => repo.sourceRoot));

  return loadGraphAtRefs(runtime, rootSourceRoot, (sourceRoot) =>
    sessionRepoRoots.has(sourceRoot) ? sessionState.session : undefined
  );
}

export function runInstallDependencies(runtime: Runtime) {
  reconcileCodiff(runtime, minimumCodiffVersionForRuntime(runtime));
  createLogger(runtime).success(
    "Dependency setup complete. Codiff verification is skipped outside macOS arm64."
  );
}

function minimumCodiffVersionForRuntime(runtime: Runtime) {
  const fixedManifest = path.join(runtime.toolInstallRoot, INSTALL_MANIFEST_FILENAME);

  if (existsSync(fixedManifest)) {
    return loadToolInstall(runtime.toolInstallRoot).manifest.minimumCodiffVersion;
  }

  return loadActiveToolInstall(getMonkeHome(runtime))?.manifest.minimumCodiffVersion;
}

const ADOPTION_CONSEQUENCES =
  "mt chop now removes this worktree with its Session. Default mt cleanup can remove it when the Session is eligible and stop attached process trees at least a day old, including younger children. Later materialization failure does not undo recorded ownership.";

export async function runMaterialize(runtime: Runtime) {
  const home = getMonkeHome(runtime);
  let session = "";

  await MaterializationLock.use(runtime, home, "patient", async (lock) => {
    const request = resolveMaterializeRequest(runtime, home);
    ({ session } = request);
    const store = new SessionStateStore(home);
    const execution = initializeMaterialization(runtime, request, store);

    // Warn before materialization records ownership. Later failure does not undo adoption.
    if (execution.adopting) {
      createLogger(runtime).warning(
        `Adopting ${request.context.worktreeRoot}: ${ADOPTION_CONSEQUENCES}`
      );
    }

    await runSessionMaterialization({
      lock,
      nodes: createMaterializeNodes(execution, lock),
      retryCommand: "mt materialize",
      rootSourceRoot: execution.context.sourceRoot,
      state: execution.sessionState,
      store
    });
  });

  createLogger(runtime).success(`Materialized Session ${session}`);
}

function resolveMaterializeRequest(runtime: Runtime, home: string) {
  const context = resolveRepoContext(runtime, runtime.cwd, home, {
    allowOrdinaryWorktree: true
  });

  if (context.isSourceCheckout) {
    throw new MonkeError(
      "mt materialize must run inside a Session or Ordinary worktree, not the Source checkout. Run mt setup in the Source checkout, or mt spawn to create a Session."
    );
  }

  if (context.sessionName !== null) {
    return { context, home, session: context.sessionName };
  }

  if (context.currentBranch === "HEAD") {
    throw new MonkeError(
      `Cannot adopt detached worktree ${context.worktreeRoot}; check out a branch first, then rerun mt materialize`
    );
  }

  return { context, home, session: context.currentBranch };
}

function initializeMaterialization(
  runtime: Runtime,
  request: ReturnType<typeof resolveMaterializeRequest>,
  store: SessionStateStore
) {
  const { context, home, session } = request;
  const retainedState = store.get(context.sourceRoot, session);

  if (retainedState === undefined) {
    const existingOwner = findSessionOwner(store.list(), context.worktreeRoot, context.sourceRoot);

    if (existingOwner !== null && !samePath(existingOwner.rootSourceRoot, context.sourceRoot)) {
      const rootMember = existingOwner.repos.find((repo) =>
        samePath(repo.sourceRoot, existingOwner.rootSourceRoot)
      );

      throw new MonkeError(
        `Worktree ${context.worktreeRoot} belongs to Session ${existingOwner.session} as a dependency of ${existingOwner.rootSourceRoot}; run mt materialize from ${rootMember?.worktreePath ?? existingOwner.rootSourceRoot} instead.`
      );
    }
  }

  const recordedRootPath =
    retainedState && getSessionWorktreePath(home, context.sourceRoot, session, retainedState);

  if (recordedRootPath !== undefined && !samePath(recordedRootPath, context.worktreeRoot)) {
    throw new MonkeError(
      `Session ${session} is already bound to ${recordedRootPath}; run mt materialize there, or mt chop ${shellQuote(session)} to remove the Session`
    );
  }

  const pendingDirtyCarryRepos =
    retainedState?.repos.filter((repo) => repo.dirtyCarryStatus === "pending") ?? [];

  const [pendingDirtyCarryRepo] = pendingDirtyCarryRepos;

  if (pendingDirtyCarryRepo !== undefined) {
    const carryOrigin =
      pendingDirtyCarryRepo.dirtyCarrySource?.checkoutRoot ?? pendingDirtyCarryRepo.sourceRoot;

    // Spawn from a dependency checkout would start a different Session.
    const retryRoot =
      pendingDirtyCarryRepos.find((repo) => samePath(repo.sourceRoot, context.sourceRoot))
        ?.dirtyCarrySource?.checkoutRoot ?? context.sourceRoot;

    throw new MonkeError(
      `Session ${session} has a pending dirty carry from ${carryOrigin}; retry mt spawn ${shellQuote(session)} from ${retryRoot} instead of mt materialize.`
    );
  }

  const graph = loadResolvedGraphForSession(runtime, context.sourceRoot, retainedState);

  const sessionState = planSessionState(
    store,
    context.sourceRoot,
    session,
    graph.reposInMaterializationOrder,
    { retainedState, rootWorktreePath: context.worktreeRoot }
  );

  const adopting =
    retainedState === undefined &&
    !samePath(context.worktreeRoot, getExpectedWorktreePath(home, context.sourceRoot, session));

  return {
    ...request,
    adopting,
    reposInOrder: graph.reposInMaterializationOrder,
    runtime,
    sessionState,
    store
  };
}

function createMaterializeNodes(
  execution: ReturnType<typeof initializeMaterialization>,
  lock: MaterializationLock
) {
  const worktreePlans = planWorktreePreparation(execution.runtime, {
    home: execution.home,
    repos: execution.reposInOrder.map(({ sourceRoot }) => ({
      checkoutRoot: sourceRoot,
      sourceRoot
    })),
    session: execution.session,
    source: { mode: "session-branch" }
  });

  return execution.reposInOrder.map((repoConfig) => {
    const plan = worktreePlans.get(repoConfig.sourceRoot);
    ok(plan, `Missing Worktree preparation plan for ${repoConfig.sourceRoot}`);

    const recordedState = execution.sessionState.repos.find(
      (repo) => repo.sourceRoot === repoConfig.sourceRoot
    );

    return createRepoLifecycleNode({
      context: {
        home: execution.home,
        lock,
        retryCommand: "mt materialize",
        rootSourceRoot: execution.context.sourceRoot,
        runtime: execution.runtime,
        session: execution.session,
        store: execution.store
      },
      initialState: createInitialRepoLifecycleState(
        repoConfig,
        getExpectedWorktreePath(execution.home, repoConfig.sourceRoot, execution.session),
        recordedState
      ),
      prepare: async (lifecycleState, checkpoint) => {
        if (repoConfig.sourceRoot === execution.context.sourceRoot) {
          validateWorktreeForSession(
            execution.runtime,
            repoConfig.sourceRoot,
            execution.context.worktreeRoot,
            execution.session
          );
        }

        return await prepareWorktree(execution.runtime, {
          existingState: lifecycleState,
          home: execution.home,
          onWorktreeReady: checkpoint,
          plan,
          seedPaths: repoConfig.seedPaths,
          session: execution.session
        });
      },
      repoConfig
    });
  });
}

export async function runSetup(runtime: Runtime) {
  const checkoutRoot = runGit(runtime, runtime.cwd, ["rev-parse", "--show-toplevel"]).trim();

  if (existsSync(path.join(checkoutRoot, "monke.yml"))) {
    runCheckoutSetup(runtime);
  }

  await reconcileProjectSkills(runtime);
}

function readGitPathAtRef(runtime: Runtime, sourceRoot: string, ref: string, relativePath: string) {
  return runtime.exec("git", ["show", `${ref}:${relativePath}`], { cwd: sourceRoot }).stdout;
}

function gitPathExistsAtRef(
  runtime: Runtime,
  sourceRoot: string,
  ref: string,
  relativePath: string
) {
  const result = runtime.exec("git", ["cat-file", "-e", `${ref}:${relativePath}`], {
    allowFailure: true,
    cwd: sourceRoot
  });

  return result.exitCode === 0;
}
