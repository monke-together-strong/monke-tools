import path from "node:path";

import { CheckoutResourceStore, resourceOwner } from "./checkout-resource-store.ts";
import type { CheckoutResources } from "./checkout-resource-store.ts";
import {
  collectBaselinePorts,
  rewriteManagedEnvFiles,
  syncRootEnvFileWithRemovals
} from "./env.ts";
import { errorMessage, MonkeError, ThrownValueSchema } from "./errors.ts";
import { createLogger } from "./logger.ts";
import { resolveResourceCommands, resolveResourceValues } from "./resources.ts";
import { acquireCheckoutResourceLock } from "./runtime.ts";
import {
  allocateLocalPorts,
  getOrCreateReservation,
  toAssignedPorts
} from "./session-state-store.ts";
import type { SessionStateStore } from "./session-state-store.ts";
import type { AssignedPort, RepoConfig, Runtime, SessionRepoState } from "./types.ts";

interface MaterializeRepoOptions {
  dependencyState: (sourceRoot: string) => SessionRepoState;
  existingState: SessionRepoState;
  persistRepoState: (repoState: SessionRepoState) => void;
  repoConfig: RepoConfig;
  retryCommand: string;
  rootSourceRoot: string;
  runtime: Runtime;
  session: string;
  store: SessionStateStore;
  worktreePath: string;
}

interface RepoMaterializationContext extends MaterializeRepoOptions {
  replacementCleanupAuthorityEstablished: boolean;
  resolvedResourceValues: ReturnType<typeof resolveResourceValues>;
  resources: CheckoutResources;
  resourceStore: CheckoutResourceStore;
}

interface RepoMaterializationAssignments {
  externalAssignments: AssignedPort[];
  externalPathAssignments: { env: string; value: string }[];
  localAssignedPorts: AssignedPort[];
}

interface RepoMaterializationCheckpoint {
  assignedPorts: AssignedPort[];
  cleanupObligated: boolean;
}

export async function materializeRepo(options: MaterializeRepoOptions) {
  const unlock = acquireCheckoutResourceLock(options.store.home, options.worktreePath);

  try {
    return await materializeRepoLocked(options);
  } finally {
    unlock();
  }
}

async function materializeRepoLocked(options: MaterializeRepoOptions) {
  const context = beginRepoMaterialization(options);
  const commandsBeforeAssignments = await resolveCommandsBeforeAssignments(context);
  const assignments = resolveRepoAssignments(context);
  await runRepoMaterializationCommands(context, assignments, commandsBeforeAssignments);

  return createRepoMaterializationState(context, {
    assignedPorts: assignments.localAssignedPorts,
    cleanupObligated:
      context.existingState.cleanupObligated || repoHasMaterializationExternalEffect(context),
    materializationStatus: "materialized"
  });
}

function beginRepoMaterialization(options: MaterializeRepoOptions): RepoMaterializationContext {
  const resourceStore = new CheckoutResourceStore(options.store.home, options.store.list());

  const resources = resourceStore.get(
    resourceOwner(options.repoConfig.sourceRoot, options.worktreePath, options.session)
  );

  const context = {
    ...options,
    replacementCleanupAuthorityEstablished: false,
    resolvedResourceValues: resolveResourceValues({
      env: options.runtime.env,
      existingRepoState: resources,
      preserveValues: Boolean(
        resources.legacyCleanupCommand ||
        (options.existingState.cleanupObligated && options.existingState.cleanupCommand)
      ),
      repoConfig: options.repoConfig,
      rootSourceRoot: options.rootSourceRoot,
      session: options.session,
      store: resourceStore,
      worktreePath: options.worktreePath
    }),
    resources,
    resourceStore
  };

  resources.resourceValues = context.resolvedResourceValues.values;
  resourceStore.save(resources);
  persistRepoMaterializationState(context, {
    assignedPorts: options.existingState.assignedPorts,
    cleanupObligated: options.existingState.cleanupObligated
  });

  return context;
}

async function resolveCommandsBeforeAssignments(context: RepoMaterializationContext) {
  if (context.repoConfig.bootstrapCommand) {
    return;
  }

  return await resolveRepoResourceCommands(context, context.existingState.assignedPorts);
}

function resolveRepoAssignments(
  context: RepoMaterializationContext
): RepoMaterializationAssignments {
  const { dependencyState, existingState, repoConfig, store } = context;

  const reservation = getOrCreateReservation(
    store.home,
    repoConfig.sourceRoot,
    repoConfig.localPortOrder.length
  );

  const localAssignments = allocateLocalPorts({
    baselinePorts: collectBaselinePorts(repoConfig),
    existingRepoState: existingState,
    repoConfig,
    reservation,
    rootSourceRoot: context.rootSourceRoot,
    session: context.session,
    store
  });

  const externalAssignments = resolveExternalAssignments(repoConfig, dependencyState);
  rewriteManagedEnvFiles(repoConfig, context.worktreePath, localAssignments, externalAssignments);

  return {
    externalAssignments,
    externalPathAssignments: resolveExternalPathAssignments(
      repoConfig,
      context.worktreePath,
      dependencyState
    ),
    localAssignedPorts: toAssignedPorts(repoConfig, localAssignments)
  };
}

async function runRepoMaterializationCommands(
  context: RepoMaterializationContext,
  assignments: RepoMaterializationAssignments,
  resolvedCommands: Awaited<ReturnType<typeof resolveResourceCommands>> | undefined
) {
  const { repoConfig, resolvedResourceValues, worktreePath } = context;
  let commands = resolvedCommands;

  const rootEnvAssignmentsBeforeCommands = [
    ...assignments.externalPathAssignments,
    ...toRootEnvAssignments(assignments.localAssignedPorts),
    ...toRootEnvAssignments(assignments.externalAssignments),
    ...resolvedResourceValues.values
  ];

  const existingResourceCommandEnvNames = [
    ...context.resources.resourceCommandOutputs.flatMap((command) =>
      command.outputs.map((output) => output.env)
    ),
    ...repoConfig.resourceCommandsInOrder.flatMap((command) => command.outputs)
  ];

  if (repoConfig.bootstrapCommand) {
    syncRootEnvFileWithRemovals(worktreePath, rootEnvAssignmentsBeforeCommands, [
      ...resolvedResourceValues.removedEnvNames,
      ...existingResourceCommandEnvNames
    ]);
    establishReplacementCleanupAuthority(context, assignments.localAssignedPorts);
    delete context.resources.releasedLegacyCleanup;
    context.resourceStore.save(context.resources);
    await runBootstrapCommand(
      context,
      repoConfig.bootstrapCommand,
      assignments.externalPathAssignments,
      existingResourceCommandEnvNames
    );
    commands = await resolveRepoResourceCommands(context, assignments.localAssignedPorts);
  }

  if (!commands) {
    throw new MonkeError(`Resource commands were not resolved for ${repoConfig.sourceRoot}`);
  }

  syncRootEnvFileWithRemovals(worktreePath, rootEnvAssignmentsBeforeCommands, [
    ...resolvedResourceValues.removedEnvNames,
    ...commands.removedEnvNames,
    ...repoConfig.resourceCommandsInOrder.flatMap((command) => command.outputs)
  ]);
}

function resolveRepoResourceCommands(
  context: RepoMaterializationContext,
  assignedPorts: AssignedPort[]
) {
  return resolveResourceCommands({
    existingRepoState: context.resources,
    onCommandExecutionStarting() {
      establishReplacementCleanupAuthority(context, assignedPorts);
    },
    onResolvedCommandOutputs(resourceCommandOutputs) {
      context.resources.resourceCommandOutputs = resourceCommandOutputs;
      delete context.resources.releasedLegacyCleanup;

      if (
        resourceCommandOutputs.some((command) => command.legacy) &&
        context.repoConfig.cleanupCommand
      ) {
        context.resources.legacyCleanupCommand ??= context.repoConfig.cleanupCommand;
      }

      context.resourceStore.save(context.resources);
      persistRepoMaterializationState(context, {
        assignedPorts,
        cleanupObligated: true
      });
    },
    repoConfig: context.repoConfig,
    resourceValues: context.resolvedResourceValues.values,
    rootSourceRoot: context.rootSourceRoot,
    runtime: context.runtime,
    session: context.session,
    store: context.resourceStore,
    worktreePath: context.worktreePath
  });
}

function establishReplacementCleanupAuthority(
  context: RepoMaterializationContext,
  assignedPorts: AssignedPort[]
) {
  if (context.replacementCleanupAuthorityEstablished) {
    return;
  }

  context.replacementCleanupAuthorityEstablished = true;
  persistRepoMaterializationState(context, {
    assignedPorts,
    cleanupObligated: true
  });
}

function persistRepoMaterializationState(
  context: RepoMaterializationContext,
  state: RepoMaterializationCheckpoint
) {
  context.persistRepoState(
    createRepoMaterializationState(context, {
      ...state,
      materializationStatus: "pending"
    })
  );
}

function createRepoMaterializationState(
  context: RepoMaterializationContext,
  checkpoint: RepoMaterializationCheckpoint & Pick<SessionRepoState, "materializationStatus">
) {
  const { existingState, repoConfig } = context;

  const retainExistingCleanupCommand =
    existingState.cleanupObligated && !context.replacementCleanupAuthorityEstablished;

  const state: SessionRepoState = {
    ...existingState,
    ...checkpoint,
    cleanupCommand: retainExistingCleanupCommand
      ? existingState.cleanupCommand
      : (repoConfig.cleanupCommand ?? existingState.cleanupCommand)
  };

  // Resource records are authoritative; never copy legacy arrays back into Session state.
  delete state.resourceValues;
  delete state.resourceCommandOutputs;

  return state;
}

function repoHasMaterializationExternalEffect(context: RepoMaterializationContext) {
  return (
    context.repoConfig.bootstrapCommand !== undefined ||
    context.repoConfig.resourceCommandsInOrder.some((command) => command.acquire !== "explicit")
  );
}

function resolveExternalAssignments(
  repoConfig: RepoConfig,
  dependencyState: MaterializeRepoOptions["dependencyState"]
) {
  const assignments: AssignedPort[] = [];

  for (const { absoluteRepoRoot, mappings } of repoConfig.externalInOrder) {
    const { assignedPorts } = dependencyState(absoluteRepoRoot);

    for (const { portKey } of mappings) {
      const assigned = assignedPorts.find((port) => port.key === portKey);

      if (assigned === undefined) {
        throw new MonkeError(
          `Dependency ${absoluteRepoRoot} did not materialize local port ${portKey}`
        );
      }

      assignments.push(assigned);
    }
  }

  return assignments;
}

function resolveExternalPathAssignments(
  repoConfig: RepoConfig,
  worktreePath: string,
  dependencyState: MaterializeRepoOptions["dependencyState"]
) {
  return repoConfig.externalInOrder.map(({ absoluteRepoRoot, pathEnv }) => ({
    env: pathEnv,
    value: path.relative(worktreePath, dependencyState(absoluteRepoRoot).worktreePath) || "."
  }));
}

function toRootEnvAssignments(assignments: AssignedPort[]) {
  return assignments.map((assignment) => ({
    env: assignment.key,
    value: String(assignment.value)
  }));
}

export function createInitialRepoLifecycleState(
  repoConfig: Pick<RepoConfig, "cleanupCommand" | "sourceRoot">,
  worktreePath: string,
  existingState?: SessionRepoState
): SessionRepoState {
  return {
    ...existingState,
    assignedPorts: existingState?.assignedPorts ?? [],
    cleanupCommand: existingState?.cleanupObligated
      ? existingState.cleanupCommand
      : repoConfig.cleanupCommand,
    cleanupObligated: existingState?.cleanupObligated ?? false,
    materializationStatus: existingState?.materializationStatus ?? "pending",
    preparationStatus: existingState?.preparationStatus ?? "pending",
    sourceRoot: repoConfig.sourceRoot,
    worktreePath: existingState?.worktreePath ?? worktreePath
  };
}

async function runBootstrapCommand(
  { repoConfig, retryCommand, runtime, worktreePath }: RepoMaterializationContext,
  bootstrapCommand: string,
  externalPathAssignments: { env: string; value: string }[],
  unsetEnvNames: string[]
) {
  createLogger(runtime).info(`Bootstrapping ${repoConfig.sourceRoot} in ${worktreePath}`);

  try {
    await runtime.execAsync("sh", ["-c", bootstrapCommand], {
      cwd: worktreePath,
      env: Object.fromEntries([
        ...externalPathAssignments.map((assignment) => [assignment.env, assignment.value] as const),
        ...unsetEnvNames.map((env) => [env, undefined] as const)
      ])
    });
  } catch (cause) {
    const detail = errorMessage(ThrownValueSchema.parse(cause));
    throw new MonkeError(
      `Bootstrap command failed for ${repoConfig.sourceRoot}: ${bootstrapCommand}\n${detail}\nPartial Session state was kept; fix the command and re-run ${retryCommand} to resume from this repo.`
    );
  }
}
