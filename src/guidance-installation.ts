import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import { restoreRepoSkillImports } from "../scripts/skill-lock.ts";
import { MonkeError } from "./errors.ts";
import { loadGlobalMonkeConfig, saveGlobalMonkeConfig } from "./global-config.ts";
import type { GlobalMonkeConfig } from "./global-config.ts";
import {
  loadActiveToolInstall,
  loadToolInstall,
  resolveActiveInstallRoot
} from "./install-manifest.ts";
import { withInstallMutationLockAsync } from "./install-recovery.ts";
import { createLogger } from "./logger.ts";
import { resolveManagedDirectory } from "./path-boundary.ts";
import { getHomeDirectory, getMonkeHome } from "./runtime.ts";
import { registryGuidanceRoot } from "./skill-registry-publication.ts";
import {
  explicitSkillInstallPreference,
  promptForSkillInstallPreference,
  reconcileSkillNamespaces,
  resolveSkillSourceTree
} from "./skills.ts";
import type { ExplicitSkillTargetSelection } from "./skills.ts";
import type { Runtime } from "./types.ts";

/** A failed reconciliation can change links while retaining the previous Skill install preference. */
export function runSkillsConfigure(runtime: Runtime) {
  const monkeHome = getMonkeHome(runtime);

  return withInstallMutationLockAsync(monkeHome, () => runSkillsConfigureLocked(runtime));
}

async function runSkillsConfigureLocked(runtime: Runtime, guidanceSourceRootOverride?: string) {
  const monkeHome = getMonkeHome(runtime);
  const homeDirectory = getHomeDirectory(runtime);
  const config = loadGlobalMonkeConfig(monkeHome);
  const activeInstall = loadFixedToolInstall(runtime, monkeHome);

  const guidanceSourceRoot =
    guidanceSourceRootOverride ??
    (activeInstall?.manifest.installKind === "local"
      ? activeInstall.manifest.sourceCheckout
      : activeInstall?.installRoot);

  if (!guidanceSourceRoot) {
    throw new MonkeError("Active tool install is not configured; install monke-tools first");
  }

  if (!guidanceSourceRootOverride && activeInstall?.manifest.installKind === "local") {
    await restoreRepoSkillImports(guidanceSourceRoot);
  }

  resolveSkillSourceTree(guidanceSourceRoot);

  const previousPreference = config.skillInstallPreference ?? null;

  // Without a terminal the prompt can hang or exit 0 with no answer.
  const nextPreference = runtime.stdinIsTTY
    ? await promptForSkillInstallPreference(runtime, previousPreference, homeDirectory)
    : previousPreference;

  if (!nextPreference) {
    throw new MonkeError(
      "No Skill install targets are saved. Run mt skills configure in a terminal to select them."
    );
  }

  reconcileSkillNamespaces({
    cwd: runtime.cwd,
    environment: runtime.env,
    guidanceSourceRoot: registryGuidanceRoot(runtime, guidanceSourceRoot),
    homeDirectory,
    monkeHome,
    nextPreference,
    previousPreference,
    writeMessage(message) {
      runtime.writeStderr(message);
    }
  });

  const nextConfig: GlobalMonkeConfig = {
    ...config,
    skillInstallPreference: nextPreference,
    version: 1
  };

  saveGlobalMonkeConfig(monkeHome, nextConfig);
  createLogger(runtime).success(
    runtime.stdinIsTTY ? "Configured monke-tools skills" : "Refreshed monke-tools skills"
  );
}

function loadFixedToolInstall(runtime: Runtime, monkeHome: string) {
  const requestedFixedRoot = path.resolve(runtime.toolInstallRoot);

  const fixedRoot = existsSync(requestedFixedRoot)
    ? realpathSync.native(requestedFixedRoot)
    : requestedFixedRoot;

  const configuredInstallsRoot = path.join(path.resolve(monkeHome), "installs");

  const installsRoot = existsSync(configuredInstallsRoot)
    ? resolveManagedDirectory(configuredInstallsRoot, "Managed installs root")
    : configuredInstallsRoot;

  if (path.dirname(fixedRoot) !== installsRoot) {
    return loadActiveToolInstall(monkeHome);
  }

  if (resolveActiveInstallRoot(monkeHome) !== fixedRoot) {
    throw new MonkeError(
      "The Active tool install changed while waiting for the Installation mutation lock; rerun the command"
    );
  }

  return loadToolInstall(fixedRoot);
}

/** Reconcile guidance from the Installed source checkout under the Installation mutation lock. */
export function runLocalInstallSkills(
  runtime: Runtime,
  sourceCheckout: string,
  explicitTargets?: ExplicitSkillTargetSelection
) {
  const monkeHome = getMonkeHome(runtime);

  return withInstallMutationLockAsync(monkeHome, async () => {
    const activeInstall = loadFixedToolInstall(runtime, monkeHome);

    if (activeInstall?.manifest.installKind !== "local") {
      throw new MonkeError(
        "mt skills local-install requires an Active Local tool install; run vpr install:local from the Source checkout"
      );
    }

    const requestedCheckout = path.resolve(sourceCheckout);

    if (activeInstall.manifest.sourceCheckout !== requestedCheckout) {
      throw new MonkeError(
        `${requestedCheckout} does not match the Installed source checkout ${activeInstall.manifest.sourceCheckout}; run vpr install:local from ${requestedCheckout} first`
      );
    }

    await restoreRepoSkillImports(requestedCheckout);
    await runInstallSkillsLocked(runtime, requestedCheckout, explicitTargets);
  });
}

/**
 * Reconcile guidance from a Source checkout or Release install while the Installation mutation lock
 * is held.
 */
export async function runInstallSkillsLocked(
  runtime: Runtime,
  guidanceSourceRoot: string,
  explicitTargets?: ExplicitSkillTargetSelection
) {
  const monkeHome = getMonkeHome(runtime);
  const homeDirectory = getHomeDirectory(runtime);
  const config = loadGlobalMonkeConfig(monkeHome);
  const resolvedGuidanceSourceRoot = path.resolve(guidanceSourceRoot);
  const explicitPreference = explicitSkillInstallPreference(homeDirectory, explicitTargets);
  const nextPreference = explicitPreference ?? config.skillInstallPreference;
  const nextConfig: GlobalMonkeConfig = { ...config, version: 1 };

  if (nextPreference) {
    nextConfig.skillInstallPreference = nextPreference;
  }

  if (!nextPreference) {
    await runSkillsConfigureLocked(runtime, resolvedGuidanceSourceRoot);

    return;
  }

  reconcileSkillNamespaces({
    cwd: runtime.cwd,
    environment: runtime.env,
    guidanceSourceRoot: registryGuidanceRoot(runtime, resolvedGuidanceSourceRoot),
    homeDirectory,
    monkeHome,
    nextPreference,
    previousPreference: config.skillInstallPreference ?? null,
    writeMessage(message) {
      runtime.writeStderr(message);
    }
  });
  saveGlobalMonkeConfig(monkeHome, nextConfig);
  createLogger(runtime).success(
    explicitPreference ? "Configured monke-tools skills" : "Refreshed monke-tools skills"
  );
}

/**
 * Reconcile Release install guidance after Install activation while the Installation mutation lock
 * is held.
 */
export async function runReleaseInstallSkillsLocked(
  runtime: Runtime,
  releaseInstallRoot: string,
  options: {
    explicitTargets?: ExplicitSkillTargetSelection;
    interactive: boolean;
  }
) {
  const config = loadGlobalMonkeConfig(getMonkeHome(runtime));

  if (options.explicitTargets !== undefined || config.skillInstallPreference) {
    await runInstallSkillsLocked(runtime, releaseInstallRoot, options.explicitTargets);

    return;
  }

  if (options.interactive) {
    await runSkillsConfigureLocked(runtime, releaseInstallRoot);

    return;
  }

  createLogger(runtime).hint(
    "No Skill install targets were selected. Configure them later with: mt skills configure"
  );
}
