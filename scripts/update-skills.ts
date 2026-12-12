import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { confirm, isCancel } from "@clack/prompts";
import pLimit from "p-limit";

import { MonkeError } from "../src/errors.ts";
import { resolveGitRepoRoot } from "../src/git.ts";
import { loadGlobalMonkeConfig } from "../src/global-config.ts";
import { loadActiveToolInstall } from "../src/install-manifest.ts";
import { withInstallMutationLockAsync } from "../src/install-recovery.ts";
import { updateLocalSkillSource } from "../src/local-skill-source.ts";
import {
  initializeProjectSkillRegistry,
  projectSkillRegistry,
  withProjectSkillPublicationTransaction,
  withProjectSkillsLock
} from "../src/project-skills.ts";
import { getMonkeHome } from "../src/runtime.ts";
import { sha256 } from "../src/sha256.ts";
import { resolveSkillPath } from "../src/skill-path.ts";
import {
  activeGuidanceRoot,
  distributeRegistry,
  followBundledImports,
  initializeSkillRegistry,
  preflightRegistryChange
} from "../src/skill-registry-publication.ts";
import { retireAdoptedSkillLinks } from "../src/skills.ts";
import type { SkillPublicationScope } from "../src/skills.ts";
import type { Runtime } from "../src/types.ts";
import {
  assertManagedGuidanceRoots,
  bundledReferenceFallbacks,
  copyStagedGuidanceToManagedRoots,
  importedGuidancePath,
  IMPORTED_REFERENCES_ROOT,
  IMPORTED_SKILLS_ROOT
} from "./import-guidance.ts";
import type {
  SkillImportRecipe,
  SkillImportRecipeSkill,
  SkillImportRecipeStore
} from "./skill-import-recipes.ts";
import {
  normalizeImportRecipeStore,
  readImportRecipeStore,
  readRepoImportRecipeStore,
  writeImportRecipeStore,
  writeRepoImportRecipeStore
} from "./skill-import-recipes.ts";
import {
  assertSkillSelectorSlugMappingsMatchStagedSlugs,
  reportSecurityRiskAssessment,
  resolveSkillSelectorSlugMappings
} from "./skill-import.ts";
import {
  assertSkillRestoreMarker,
  describeSkillSource,
  guidanceDigest,
  ignoreRepoImports,
  isSkillRecipeRestored,
  pruneImportedGuidance,
  rememberRestoredRecipe,
  stageGitSkillSource,
  SKILL_RESTORE_MARKER,
  stagedSkillGuidance,
  resolveSkillRevision,
  restoreLockedRecipe,
  withSkillImportMutation,
  withSkillImportUpdate
} from "./skill-lock.ts";
import {
  openSkillComparison,
  rememberSkillGuidance,
  saveSkillComparison,
  snapshotSkillGuidance,
  snapshotSkillUpdateBaseline
} from "./skill-review.ts";
import { summarizeSkillChanges } from "./skill-summary.ts";
import { listStagedSkillSlugs } from "./skills-cli.ts";

interface SlugReplacementRequest {
  /** Local Skill slug currently recorded in the recipe store. */
  recordedSlug: string;
  /** Upstream-facing selector that produced the staged slug. */
  selector: string;
  source: string;
  /** Newly staged Skill slug produced by the upstream import. */
  stagedSlug: string;
}

interface SkillUpdateOptions {
  adapter?: string;
  interactive?: boolean;
  scope: "global" | "project" | "repo";
}

type SkillUpdateCollection =
  | { kind: "repo"; root: string }
  | { guidance: string; kind: "global"; root: string }
  | {
      kind: "project";
      project: ReturnType<typeof projectSkillRegistry>;
      root: string;
      scope: SkillPublicationScope;
    };

export async function runUpdateSkills(runtime: Runtime, options: SkillUpdateOptions) {
  if (options.scope === "repo") {
    await updateSkillCollections(runtime, options, {
      kind: "repo",
      root: resolveGitRepoRoot(runtime, runtime.cwd)
    });

    return;
  }

  if (options.scope === "project") {
    const project = projectSkillRegistry(runtime);

    await withProjectSkillsLock(runtime, project, () =>
      updateSkillCollections(runtime, options, {
        kind: "project",
        project,
        root: project.root,
        scope: initializeProjectSkillRegistry(runtime, project)
      })
    );

    return;
  }

  await withInstallMutationLockAsync(getMonkeHome(runtime), () => {
    const guidance = activeGuidanceRoot(runtime);

    if (!loadGlobalMonkeConfig(getMonkeHome(runtime)).skillInstallPreference) {
      throw new MonkeError(
        "No Skill install targets are configured. Run mt skills configure first."
      );
    }

    return updateSkillCollections(runtime, options, {
      guidance,
      kind: "global",
      root: initializeSkillRegistry(runtime, guidance)
    });
  });
}

async function updateSkillCollections(
  runtime: Runtime,
  options: SkillUpdateOptions,
  collection: SkillUpdateCollection
) {
  const repoRoot = collection.root;
  const writeMessage = runtime.writeStdout;
  const store = collection.kind === "repo" ? undefined : readImportRecipeStore(repoRoot);

  const repositories = store
    ? localSkillRepositories(runtime, store, collection.kind === "global")
    : { connected: [], publishers: [] };

  const reviewDirectory = mkdtempSync(path.join(tmpdir(), "monke-skills-review-"));
  const before = path.join(reviewDirectory, "before");
  const after = path.join(reviewDirectory, "after");

  // Snapshots contain imports only. Pair each with the source of its own workflows.
  const guidanceRoot =
    collection.kind === "global"
      ? collection.guidance
      : collection.kind === "project"
        ? collection.project.checkoutRoot
        : repoRoot;

  const collections = new Map([["", guidanceRoot]]);
  const updatedCollections: Awaited<ReturnType<typeof updateSkills>>[] = [];
  const revisions = new Map<string, ReturnType<typeof resolveSkillRevision>>();
  const failures: string[] = [];
  let comparison: Awaited<ReturnType<typeof saveSkillComparison>>;
  const connected = new Set<string>();
  const connectedDirectories = new Set(repositories.connected);
  const registryRoot = realpathSync.native(repoRoot);
  const lockedRepositories = new Set([registryRoot]);

  for (const directory of [...connectedDirectories, ...repositories.publishers]) {
    try {
      const root = resolveSkillPath(directory).resolved;
      lockedRepositories.add(root);

      if (connectedDirectories.has(directory) && root !== registryRoot) {
        connected.add(root);
      }
    } catch (cause) {
      failures.push(`${directory}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  try {
    const roots = [...lockedRepositories].toSorted();
    await withSkillLocks([registryRoot, ...connected].toSorted(), runtime, async () => {
      for (const root of connected) {
        const comparisonFolder = path.join(
          "repositories",
          `${path.basename(root)}-${sha256(root).slice(0, 8)}`
        );

        collections.set(comparisonFolder, root);

        try {
          if (
            readRepoImportRecipeStore(root).recipes.length === 0 &&
            !existsSync(path.join(root, SKILL_RESTORE_MARKER))
          ) {
            collections.delete(comparisonFolder);
            continue;
          }

          writeMessage(`Updating repo imports: ${root}\n`);

          // oxlint-disable-next-line no-await-in-loop -- Update one linked repository at a time so stdout and interactive prompts never overlap.
          const result = await withSkillImportMutation(
            root,
            () =>
              updateSkills(
                runtime,
                options.interactive === true,
                { kind: "repo", root },
                path.join(before, comparisonFolder),
                path.join(after, comparisonFolder),
                revisions,
                registryRoot
              ),
            runtime
          );

          if (result.failure) {
            failures.push(`${root}: ${result.failure.message}`);
          }

          updatedCollections.push(result);
        } catch (cause) {
          failures.push(`${root}: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }

      try {
        const publish = async () => {
          try {
            const result = await withSkillImportMutation(
              repoRoot,
              () =>
                updateSkills(
                  runtime,
                  options.interactive === true,
                  collection,
                  before,
                  after,
                  revisions,
                  registryRoot
                ),
              runtime
            );

            updatedCollections.push(result);

            if (result.failure) {
              failures.push(result.failure.message);
            }
          } finally {
            if (store) {
              retireAdoptedSkillLinks(repoRoot, store);
              distributeRegistry(
                runtime,
                repoRoot,
                collection.kind === "project" ? collection.scope : undefined
              );
            }
          }
        };

        // Agent roots can overlap publishers: snapshot recovery only after their updates.
        await (collection.kind === "project"
          ? withProjectSkillPublicationTransaction(
              runtime,
              collection.project,
              collection.scope,
              publish,
              (recover) => withSkillLocks(roots, runtime, recover, withSkillImportMutation)
            )
          : publish());
      } catch (cause) {
        failures.push(cause instanceof Error ? cause.message : String(cause));
      }

      // Consumer restoration can change publisher files, so capture final bytes last.
      let capturedCollections = 0;

      for (const updated of updatedCollections) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- Captures run one at a time because each takes its collection's mutation lock before reading its published files.
          await updated.snapshotAfter();
          capturedCollections += 1;
        } catch (cause) {
          failures.push(cause instanceof Error ? cause.message : String(cause));
        }
      }

      // Include every publisher and the consumer before saving or accepting baselines.
      if (capturedCollections !== collections.size) {
        return;
      }

      try {
        await summarizeSkillChanges({ after, before, collections, runtime });
        comparison = await saveSkillComparison(before, after, runtime);

        // A failed save must leave prior baselines available for the next review.
        for (const updated of updatedCollections) {
          try {
            updated.rememberBaseline();
          } catch (cause) {
            failures.push(cause instanceof Error ? cause.message : String(cause));
          }
        }
      } catch (cause) {
        failures.push(cause instanceof Error ? cause.message : String(cause));
      }
    });

    try {
      if (comparison) {
        await openSkillComparison(comparison, runtime, options.adapter);
      } else if (failures.length === 0) {
        writeMessage("No skill changes.\n");
      }
    } catch (cause) {
      failures.push(cause instanceof Error ? cause.message : String(cause));
    }
  } finally {
    rmSync(reviewDirectory, { force: true, recursive: true });
  }

  if (failures.length > 0) {
    throw new MonkeError(failures.join("\n"));
  }
}

// Reserve accepted declarations for the update; materialization locks also protect snapshots.
async function withSkillLocks(
  roots: string[],
  runtime: Runtime,
  update: () => Promise<void>,
  lock = withSkillImportUpdate
): Promise<void> {
  const [root, ...remaining] = roots;

  if (root === undefined) {
    await update();

    return;
  }

  await lock(root, () => withSkillLocks(remaining, runtime, update, lock), runtime);
}

async function updateSkills(
  runtime: Runtime,
  interactive: boolean,
  collection: SkillUpdateCollection,
  before: string,
  after: string,
  revisions: Map<string, ReturnType<typeof resolveSkillRevision>>,
  reviewOwner: string
) {
  const repoRoot = collection.root;
  const repo = collection.kind === "repo";
  assertManagedGuidanceRoots(repoRoot);
  const readStore = repo ? readRepoImportRecipeStore : readImportRecipeStore;
  let store = readStore(repoRoot);

  if (store.recipes.some((recipe) => !recipe.localSource)) {
    assertSkillRestoreMarker(repoRoot);
  }

  const writeMessage = runtime.writeStdout;

  const failures: string[] = [];
  const acceptedGuidance: SkillImportRecipeSkill[] = [];
  const pendingMarkers: SkillImportRecipe[] = [];

  if (!repo) {
    validateImportedGuidanceDirectoriesAreTracked(repoRoot, store, collection.kind === "project");
  } else {
    ignoreRepoImports(repoRoot, runtime);
  }

  const migrating = store.recipes.some((recipe) => !recipe.localSource && !recipe.commit);

  const forgetBefore = snapshotUpdateBefore({
    before,
    migrating,
    repo,
    repoRoot,
    reviewOwner,
    runtime,
    store
  });

  let reconciled: SkillImportRecipeSkill[] = [];

  if (collection.kind === "global") {
    // Live owned guidance can change an Import kind between installations.
    reconciled = followBundledImports(runtime, repoRoot, collection.guidance);
    acceptedGuidance.push(...reconciled);
    store = readStore(repoRoot);
  }

  const { recipes } = store;

  const prepare = createGitSkillPreparer({
    before,
    recipes,
    reconciled,
    repo,
    repoRoot,
    revisions,
    runtime
  });

  for (const [index, recipe] of recipes.entries()) {
    let stagingDirectory: string | undefined;

    try {
      if (recipe.localSource) {
        // oxlint-disable-next-line no-await-in-loop -- Installer commands and recipe store writes must run sequentially in recipe order.
        store = await updateLocalSkillSource({
          recipe,
          repoRoot,
          runtime,
          store,
          validatePrepared: (prepared, nextRecipe) => {
            validateUpdatedRecipe(runtime, collection, prepared, nextRecipe);
          }
        });
        acceptedGuidance.push(
          ...recipe.skills,
          ...store.recipes
            .filter((item) => item.source === recipe.source)
            .flatMap((item) => item.skills)
        );
        continue;
      }

      // oxlint-disable-next-line no-await-in-loop -- Preparation overlaps across remote sources, but publication must proceed in recipe order.
      const prepared = await prepare(recipe, index);

      if (!prepared) {
        acceptedGuidance.push(...recipe.skills);
        continue;
      }

      const {
        assessmentOutput,
        installOutput,
        normalizedSource,
        revision,
        stagingDirectory: preparedDirectory
      } = prepared;

      stagingDirectory = preparedDirectory;
      reportSecurityRiskAssessment(assessmentOutput, writeMessage);

      // oxlint-disable-next-line no-await-in-loop -- Interactive slug-replacement prompts must complete before publishing the recipe.
      const stagedGuidance = await resolveUpdatedGuidance({
        confirmSlugReplacement: promptForSlugReplacement,
        declaredGuidance: installOutput.declaredGuidance,
        interactive,
        preserveImportKinds: repo,
        recipe,
        source: normalizedSource,
        stagingDirectory
      });

      const nextStore = applySlugReplacementsToStore(
        store,
        recipe.source,
        stagedGuidance,
        installOutput.selection
      );

      const nextRecipe = nextStore.recipes.find((item) => item.source === recipe.source);

      if (!nextRecipe) {
        throw new MonkeError(`Missing recipe for ${recipe.source}`);
      }

      assertSkillRestoreMarker(repoRoot);
      copyStagedGuidanceToManagedRoots({
        commitState() {
          (repo ? writeRepoImportRecipeStore : writeImportRecipeStore)(repoRoot, nextStore);
        },
        defaultDisableModelInvocation: recipe.disableModelInvocation,
        guidance: stagedGuidance,
        obsoleteGuidance: recipe.skills.filter(
          (item) =>
            !stagedGuidance.some((next) => next.kind === item.kind && next.slug === item.slug)
        ),
        repoRoot,
        stagingDirectory,
        validatePrepared(preparedRoot) {
          guidanceDigest(preparedRoot, nextRecipe.skills, true);
          validateUpdatedRecipe(runtime, collection, preparedRoot, nextRecipe);
          nextRecipe.commit = revision.commit;
          nextRecipe.source = revision.source;
        }
      });

      if (isDeepStrictEqual(recipe, nextRecipe)) {
        pendingMarkers.push(nextRecipe);
      } else {
        rememberRestoredRecipe(repoRoot, nextRecipe);
      }

      store = nextStore;
      acceptedGuidance.push(...recipe.skills, ...nextRecipe.skills);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      failures.push(`${recipe.source}: ${message}`);
    } finally {
      if (stagingDirectory) {
        rmSync(stagingDirectory, { force: true, recursive: true });
      }
    }
  }

  const finalizationFailure = finalizeUpdatedImports({
    failedRecipes: failures.length > 0,
    pendingMarkers,
    repo,
    repoRoot,
    store
  });

  for (const failure of failures) {
    writeMessage(`Skill source failed: ${failure}\n`);
  }

  if (finalizationFailure) {
    writeMessage(`${finalizationFailure}\n`);
  }

  let reviewedStore: SkillImportRecipeStore | undefined;

  return {
    failure: skillUpdateFailure(failures, finalizationFailure),
    rememberBaseline: () => {
      if (reviewedStore) {
        if (existsSync(path.join(repoRoot, ".monke-skill-baseline"))) {
          rememberSkillGuidance(repoRoot, acceptedGuidance, reviewedStore);
        }

        forgetBefore?.();
      }
    },
    snapshotAfter: () =>
      withSkillImportMutation(
        repoRoot,
        () => {
          // Publication recovery may have restored the installed collection's store.
          const currentStore = readStore(repoRoot);
          snapshotSkillGuidance(repoRoot, after, currentStore);
          snapshotRepoDeclaration(repoRoot, after, repo);
          reviewedStore = currentStore;
        },
        runtime
      )
  };
}

function snapshotUpdateBefore(options: {
  before: string;
  migrating: boolean;
  repo?: boolean;
  repoRoot: string;
  reviewOwner: string;
  runtime: Runtime;
  store: SkillImportRecipeStore;
}) {
  const { before, migrating, repoRoot, runtime, store } = options;

  if (!options.repo) {
    snapshotSkillUpdateBaseline(repoRoot, before, migrating, store);

    return;
  }

  const home = getMonkeHome(runtime);
  const key = sha256(realpathSync.native(repoRoot));
  const retained = path.join(home, "skill-update-baselines", key, sha256(options.reviewOwner));

  // Each consumer owns its retry baseline, even if another consumer saves a review.
  // The lock on accepted declarations covers this snapshot until the review is saved.
  if (!existsSync(retained)) {
    mkdirSync(path.dirname(retained), { mode: 0o700, recursive: true });
    const staging = mkdtempSync(`${retained}-`);

    try {
      snapshotSkillUpdateBaseline(repoRoot, staging, migrating, store);
      snapshotRepoDeclaration(repoRoot, staging, true);
      renameSync(staging, retained);
    } finally {
      rmSync(staging, { force: true, recursive: true });
    }
  }

  cpSync(retained, before, { recursive: true, verbatimSymlinks: true });

  return () => {
    rmSync(retained, { force: true, recursive: true });
  };
}

function snapshotRepoDeclaration(repoRoot: string, destination: string, repo = false) {
  const file = path.join(repoRoot, "monke.yml");

  if (repo && existsSync(file)) {
    cpSync(file, path.join(destination, "monke.yml"));
  }
}

function finalizeUpdatedImports(options: {
  failedRecipes: boolean;
  pendingMarkers: SkillImportRecipe[];
  repo: boolean;
  repoRoot: string;
  store: SkillImportRecipeStore;
}) {
  const { failedRecipes, pendingMarkers, repo, repoRoot, store } = options;
  let failure: string | undefined;

  try {
    if (repo && !failedRecipes) {
      // A rejected hand-edited selection may omit the last accepted files.
      pruneImportedGuidance(
        repoRoot,
        store.recipes.flatMap((recipe) => recipe.skills)
      );
    }

    if (!repo || !failedRecipes) {
      for (const recipe of pendingMarkers) {
        rememberRestoredRecipe(repoRoot, recipe);
      }
    }

    if (
      store.recipes.every(
        (recipe) => recipe.localSource !== undefined || recipe.commit !== undefined
      )
    ) {
      rmSync(path.join(repoRoot, IMPORTED_SKILLS_ROOT, ".monke-imports.json"), { force: true });
    }
  } catch (cause) {
    failure = `Skill update finalization failed: ${cause instanceof Error ? cause.message : String(cause)}`;
  }

  return failure;
}

function skillUpdateFailure(failures: string[], ...otherFailures: (string | undefined)[]) {
  const messages = [
    ...(failures.length > 0
      ? [
          `Skill update failed for ${failures.length} ${failures.length === 1 ? "recipe" : "recipes"}:\n${failures.join("\n")}`
        ]
      : []),
    ...otherFailures.filter((message) => message !== undefined)
  ];

  return messages.length > 0 ? new MonkeError(messages.join("\n")) : undefined;
}

function createGitSkillPreparer(options: {
  before: string;
  recipes: SkillImportRecipe[];
  reconciled: readonly SkillImportRecipeSkill[];
  repo?: boolean;
  repoRoot: string;
  revisions: Map<string, ReturnType<typeof resolveSkillRevision>>;
  runtime: Runtime;
}) {
  const { before, recipes, repoRoot, runtime } = options;
  const limit = pLimit(8);

  const prepared = new Map<
    string,
    Promise<PromiseSettledResult<Awaited<ReturnType<typeof prepareGitSkillUpdate>>>[]>
  >();

  // Settle each preparation so its failure surfaces when publication reaches its recipe.
  const start = (recipe: SkillImportRecipe) => {
    prepared.set(
      recipe.source,
      Promise.allSettled([
        limit(() =>
          prepareGitSkillUpdate(
            repoRoot,
            recipe,
            before,
            runtime,
            options.revisions,
            options.reconciled,
            options.repo
          )
        )
      ])
    );
  };

  // Start remote sources early. Local sources may depend on an earlier installer command.
  for (const recipe of recipes) {
    if (!recipe.localSource && isRemoteSkillSource(recipe, repoRoot)) {
      start(recipe);
    }
  }

  return async (recipe: SkillImportRecipe, index: number) => {
    if (!prepared.has(recipe.source)) {
      for (const candidate of recipes.slice(index)) {
        if (candidate.localSource) {
          break;
        }

        if (!prepared.has(candidate.source)) {
          start(candidate);
        }
      }
    }

    const [result] = (await prepared.get(recipe.source)) ?? [];
    prepared.delete(recipe.source);

    if (!result) {
      throw new MonkeError(`Missing prepared source: ${recipe.source}`);
    }

    if (result.status === "rejected") {
      throw result.reason;
    }

    return result.value;
  };
}

function isRemoteSkillSource(recipe: SkillImportRecipe, repoRoot: string) {
  try {
    return !path.isAbsolute(describeSkillSource(recipe.source, repoRoot).repository);
  } catch {
    // An earlier installer command may create this local path.
    return false;
  }
}

async function prepareGitSkillUpdate(
  repoRoot: string,
  recipe: SkillImportRecipe,
  before: string,
  runtime: Runtime,
  revisions: Map<string, ReturnType<typeof resolveSkillRevision>>,
  reconciled: readonly SkillImportRecipeSkill[],
  repo?: boolean
) {
  const stagingDirectory = mkdtempSync(path.join(tmpdir(), "monke-skills-update-"));

  try {
    // Hand-edited repo selections may not exist at the accepted pin, so preserve
    // the captured review baseline instead of restoring that selection first.
    if (recipe.commit && !repo) {
      await restoreLockedRecipe(repoRoot, recipe, true, runtime);

      for (const item of recipe.skills) {
        // Reconciled guidance keeps its captured baseline so the comparison shows the change.
        if (reconciled.some((other) => other.kind === item.kind && other.slug === item.slug)) {
          continue;
        }

        const target = importedGuidancePath(before, item);
        rmSync(target, { force: true, recursive: true });
        cpSync(importedGuidancePath(repoRoot, item), target, {
          recursive: true,
          verbatimSymlinks: true
        });
      }
    }

    const revisionKey = JSON.stringify([
      recipe.source,
      describeSkillSource(recipe.source, repoRoot)
    ]);

    let pendingRevision = revisions.get(revisionKey);

    if (!pendingRevision) {
      pendingRevision = resolveSkillRevision(recipe, repoRoot);
      revisions.set(revisionKey, pendingRevision);
    }

    const revision = await pendingRevision;

    // Restaging an intact restore at its current pin would reproduce the same guidance.
    if (
      revision.commit === recipe.commit &&
      revision.source === recipe.source &&
      isSkillRecipeRestored(repoRoot, recipe)
    ) {
      rmSync(stagingDirectory, { force: true, recursive: true });

      return;
    }

    const installOutput = await stageGitSkillSource({
      includeDeclaredImports: !repo,
      previousRecipe: repo ? undefined : recipe,
      recipe: { ...recipe, commit: revision.commit, source: revision.source },
      rejectAmbiguousSelection: recipe.selection?.includes("*"),
      repoRoot,
      retainSelection: !repo,
      runtime,
      selectFromCollection: repo,
      selectors: recipe.selection ?? recipe.skills.map((skill) => skill.selector),
      stagingDirectory
    });

    const assessmentOutput =
      installOutput.securityAssessments ?? `${installOutput.stdout}\n${installOutput.stderr}`;

    const normalizedSource = installOutput.source;

    return { assessmentOutput, installOutput, normalizedSource, revision, stagingDirectory };
  } catch (cause) {
    rmSync(stagingDirectory, { force: true, recursive: true });
    throw cause;
  }
}

function validateImportedGuidanceDirectoriesAreTracked(
  repoRoot: string,
  store: SkillImportRecipeStore,
  project: boolean
) {
  const retained = store.recipes.flatMap((recipe) => recipe.skills);

  const ownedGuidance = new Set([
    ...retained.map((skill) => `${skill.kind}:${skill.slug}`),
    ...[...bundledReferenceFallbacks(repoRoot, retained)].map((slug) => `reference:${slug}`)
  ]);

  for (const kind of ["skill", "reference"] as const) {
    const root = kind === "skill" ? IMPORTED_SKILLS_ROOT : IMPORTED_REFERENCES_ROOT;

    const untrackedSlugs = listGuidanceDirectories(path.join(repoRoot, root)).filter(
      (slug) => !ownedGuidance.has(`${kind}:${slug}`)
    );

    if (untrackedSlugs.length > 0) {
      throw new MonkeError(
        `Untracked imported ${kind} directories in ${path.join(repoRoot, root)}: ${untrackedSlugs.join(", ")}. Declare them with mt skills add <source>${project ? " --project" : ""} --skill <slug>, or remove those directories.`
      );
    }
  }
}

async function resolveUpdatedGuidance(options: {
  confirmSlugReplacement: (request: SlugReplacementRequest) => boolean | Promise<boolean>;
  declaredGuidance: SkillImportRecipeSkill[];
  interactive: boolean;
  preserveImportKinds?: boolean;
  recipe: SkillImportRecipe;
  source: string;
  stagingDirectory: string;
}) {
  const { recipe, stagingDirectory } = options;
  const stagedSlugs = listStagedSkillSlugs(stagingDirectory);

  if (
    recipe.selection?.includes("*") &&
    !recipe.skills.some(
      (skill) => (skill.adoptedPaths?.length ?? 0) > 0 && !stagedSlugs.includes(skill.slug)
    )
  ) {
    return stagedSkillGuidance(stagingDirectory, recipe, options.declaredGuidance, {
      preserveImportKinds: options.preserveImportKinds
    });
  }

  const replacements = await resolveStagedSkillReplacements(options);

  const staged = stagedSkillGuidance(stagingDirectory, recipe, options.declaredGuidance, {
    preserveImportKinds: options.preserveImportKinds
  });

  return applySlugReplacementsToGuidance(recipe, replacements).map((item) => ({
    ...item,
    kind: options.preserveImportKinds
      ? item.kind
      : (options.declaredGuidance.find((declared) => declared.slug === item.slug)?.kind ??
        item.kind),
    selector: staged.find((candidate) => candidate.slug === item.slug)?.selector ?? item.selector
  }));
}

async function resolveStagedSkillReplacements(options: {
  confirmSlugReplacement: (request: SlugReplacementRequest) => boolean | Promise<boolean>;
  interactive: boolean;
  recipe: SkillImportRecipe;
  source: string;
  stagingDirectory: string;
}) {
  const { recipe, stagingDirectory } = options;
  const recordedSlugs = recipe.skills.map((skill) => skill.slug).toSorted();
  const stagedSlugs = listStagedSkillSlugs(stagingDirectory);
  const missingSlugs = recordedSlugs.filter((slug) => !stagedSlugs.includes(slug));
  const unexpectedSlugs = stagedSlugs.filter((slug) => !recordedSlugs.includes(slug));

  if (missingSlugs.length === 0 && unexpectedSlugs.length === 0) {
    return [];
  }

  if (!options.interactive) {
    throw new MonkeError(renderSlugMismatchMessage(recipe.source, missingSlugs, unexpectedSlugs));
  }

  const projectedSkills = recipe.skills.filter(
    (skill) => missingSlugs.includes(skill.slug) && (skill.adoptedPaths?.length ?? 0) > 0
  );

  if (projectedSkills.length > 0) {
    throw new MonkeError(
      `Cannot replace Skill slug ${projectedSkills.map((skill) => skill.slug).join(", ")} with staged ${unexpectedSlugs.join(", ")} while adopted projections remain: ${projectedSkills.flatMap((skill) => skill.adoptedPaths ?? []).join(", ")}. Preserve this registered source and reconcile the recorded slug and projection paths explicitly before rerunning mt skills update.`
    );
  }

  const selectorMappings = resolveSkillSelectorSlugMappings({
    selectors: recipe.skills.map((skill) => skill.selector),
    source: options.source
  });

  assertSkillSelectorSlugMappingsMatchStagedSlugs(recipe.source, selectorMappings, stagedSlugs);

  const stagedSlugBySelector = new Map(
    selectorMappings.map((mapping) => [mapping.selector, mapping.slug])
  );

  const replacements = recipe.skills.flatMap((skill) => {
    const stagedSlug = stagedSlugBySelector.get(skill.selector);

    if (!stagedSlug || stagedSlug === skill.slug) {
      return [];
    }

    return [
      {
        recordedSlug: skill.slug,
        selector: skill.selector,
        source: recipe.source,
        stagedSlug
      }
    ];
  });

  if (replacements.length === 0) {
    throw new MonkeError(renderSlugMismatchMessage(recipe.source, missingSlugs, unexpectedSlugs));
  }

  for (const replacement of replacements) {
    // oxlint-disable-next-line no-await-in-loop -- Wait for each confirmation answer before showing the next prompt.
    const accepted = await options.confirmSlugReplacement(replacement);

    if (!accepted) {
      throw new MonkeError(renderSlugMismatchMessage(recipe.source, missingSlugs, unexpectedSlugs));
    }
  }

  return replacements;
}

function applySlugReplacementsToStore(
  store: SkillImportRecipeStore,
  source: string,
  guidance: SkillImportRecipe["skills"],
  selection: SkillImportRecipe["selection"]
) {
  return normalizeImportRecipeStore({
    ...store,
    recipes: store.recipes.map((recipe) =>
      recipe.source === source
        ? { ...recipe, ...(selection ? { selection } : {}), skills: guidance }
        : recipe
    )
  });
}

function applySlugReplacementsToGuidance(
  recipe: SkillImportRecipe,
  replacements: readonly SlugReplacementRequest[]
) {
  const stagedSlugBySelector = new Map(
    replacements.map((replacement) => [replacement.selector, replacement.stagedSlug])
  );

  return recipe.skills.map((skill) => ({
    ...skill,
    slug: stagedSlugBySelector.get(skill.selector) ?? skill.slug
  }));
}

function renderSlugMismatchMessage(
  source: string,
  missingSlugs: readonly string[],
  unexpectedSlugs: readonly string[]
) {
  return [
    `Skill slug mismatch for ${source}:`,
    `recorded ${missingSlugs.join(", ") || "(none)"}`,
    `but staged ${unexpectedSlugs.join(", ") || "(none)"}`
  ].join(" ");
}

async function promptForSlugReplacement(request: SlugReplacementRequest) {
  const accepted = await confirm({
    initialValue: false,
    message: `Staged Skill slug changed for ${request.source}: ${request.recordedSlug} -> ${request.stagedSlug}. Replace the recorded slug and imported directory?`
  });

  if (isCancel(accepted)) {
    throw new MonkeError(
      "Slug replacement cancelled for this source. Other sources can still update."
    );
  }

  return accepted;
}

function listGuidanceDirectories(root: string) {
  if (!existsSync(root)) {
    return [];
  }

  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .toSorted();
}

function validateUpdatedRecipe(
  runtime: Runtime,
  collection: SkillUpdateCollection,
  prepared: string,
  recipe: SkillImportRecipe
) {
  if (collection.kind === "repo") {
    return;
  }

  const previous = readImportRecipeStore(collection.root).recipes.find(
    (item) => item.source === recipe.source
  );

  preflightRegistryChange(
    runtime,
    collection.root,
    prepared,
    recipe.skills,
    previous?.skills ?? [],
    collection.kind === "project" ? collection.scope : undefined
  );
}

function localSkillRepositories(
  runtime: Runtime,
  store: SkillImportRecipeStore,
  includeInstall: boolean
) {
  const active = includeInstall ? loadActiveToolInstall(getMonkeHome(runtime)) : null;

  const directories = [
    ...(active?.manifest.installKind === "local"
      ? [{ connected: true, cwd: active.manifest.sourceCheckout }]
      : []),
    ...store.recipes.flatMap((recipe) =>
      recipe.localSource
        ? [
            {
              connected: recipe.localSource.kind === "link",
              cwd: recipe.localSource.workingDirectory
            }
          ]
        : []
    )
  ];

  const connected: string[] = [];
  const publishers: string[] = [];

  for (const { connected: update, cwd } of directories) {
    if (!update) {
      // An installer may initialize a repository in this directory during the update.
      publishers.push(cwd);
    }

    if (!existsSync(cwd)) {
      continue;
    }

    try {
      const result = runtime.exec("git", ["rev-parse", "--show-toplevel"], {
        allowFailure: true,
        cwd
      });

      if (result.exitCode === 0) {
        const root = result.stdout.trim();
        publishers.push(root);

        if (update) {
          connected.push(root);
        }
      }
    } catch {
      // The ordinary source update reports broken links while healthy sources continue.
    }
  }

  return { connected, publishers };
}
