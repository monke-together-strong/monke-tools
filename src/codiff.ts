import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import * as z from "zod";

import type { ComparisonPlan } from "./comparison-plan.ts";
import { MonkeError } from "./errors.ts";
import { addInstallGuidance } from "./install-guidance.ts";
import { findExecutable } from "./runtime.ts";
import type { ExecResult, Runtime } from "./types.ts";

export const MINIMUM_CODIFF_VERSION_TEXT = "1.14.0";
const CODIFF_CASK = "nkzw-tech/tap/codiff";
const INSTALL_CODIFF = `brew install --cask --require-sha ${CODIFF_CASK}`;

export async function verifyCodiffAsync(runtime: Runtime) {
  const executable = resolveCodiff(runtime);
  const result = await runtime.execAsync(executable, ["--version"], { allowFailure: true });
  validateCodiffVersion(runtime, result);

  return executable;
}

export async function verifyCodiffRangeSupport(runtime: Runtime, executable: string) {
  const help = await runtime.execAsync(executable, ["--help"], { allowFailure: true });

  if (
    help.exitCode !== 0 ||
    !help.stdout.includes("--capabilities") ||
    !help.stdout.includes("desktop-source-v1")
  ) {
    throw new MonkeError(
      `Could not verify commit range support for Codiff at ${executable}. Use a Codiff release with range support or rerun with --adapter ms.`
    );
  }

  const result = await runtime.execAsync(executable, ["--capabilities"], { allowFailure: true });
  let capabilities: unknown;

  try {
    capabilities = JSON.parse(result.stdout);
  } catch {
    capabilities = undefined;
  }

  const parsed = z
    .object({ sources: z.array(z.string()), version: z.literal(1) })
    .safeParse(capabilities);

  if (result.exitCode !== 0 || !parsed.success || !parsed.data.sources.includes("range")) {
    throw new MonkeError(
      `Could not verify commit range support for Codiff at ${executable}. Use a Codiff release with range support or rerun with --adapter ms.`
    );
  }
}

/** Reconcile Codiff to a minimum-compatible version on supported Homebrew platforms. */
export function reconcileCodiff(
  runtime: Runtime,
  minimumVersionText: string | undefined = MINIMUM_CODIFF_VERSION_TEXT
) {
  if (runtime.platform !== "darwin" || runtime.architecture !== "arm64") {
    return;
  }

  const executable = findExecutable("codiff", runtime.env);
  const inspected = executable === null ? null : inspectCodiff(runtime, executable);

  if (inspected !== null && Bun.semver.order(inspected, minimumVersionText) >= 0) {
    return;
  }

  const brew = findExecutable("brew", runtime.env);

  if (brew === null) {
    throw new MonkeError(
      `Homebrew is unavailable. Install Codiff ${minimumVersionText} or newer, then run mt install-dependencies again.`
    );
  }

  if (executable === null) {
    runBrew(runtime, brew, ["install", "--cask", "--require-sha", CODIFF_CASK]);
  } else {
    const ownership = runtime.exec(brew, ["list", "--cask", CODIFF_CASK], {
      allowFailure: true
    });

    const homebrewCodiff =
      ownership.exitCode === 0 ? resolveInstalledHomebrewCodiff(runtime, brew) : null;

    if (homebrewCodiff === null || !sameExecutable(executable, homebrewCodiff)) {
      throw new MonkeError(
        `Could not verify that Homebrew manages Codiff at ${executable}. Install Codiff ${minimumVersionText} or newer manually, then rerun mt install-dependencies.`
      );
    }

    runBrew(runtime, brew, ["upgrade", "--cask", CODIFF_CASK]);
  }

  const installed =
    findExecutable("codiff", runtime.env) ?? resolveInstalledHomebrewCodiff(runtime, brew);

  if (installed === null) {
    throwCodiffInstallError(runtime);
  }

  const installedVersion = inspectCodiff(runtime, installed);

  if (installedVersion === null || Bun.semver.order(installedVersion, minimumVersionText) < 0) {
    throw new MonkeError(
      `Homebrew finished, but mt could not verify Codiff ${minimumVersionText} or newer. Check which codiff is on PATH, then run mt install-dependencies again.`
    );
  }
}

function resolveInstalledHomebrewCodiff(runtime: Runtime, brew: string) {
  const prefix = runtime.exec(brew, ["--prefix"], { allowFailure: true });

  if (prefix.exitCode !== 0) {
    return null;
  }

  const prefixPath = prefix.stdout.trim();

  if (!prefixPath) {
    return null;
  }

  const executable = path.join(prefixPath, "bin", "codiff");

  return existsSync(executable) ? executable : null;
}

function sameExecutable(left: string, right: string) {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

export function launchCodiff(runtime: Runtime, executable: string, plan: ComparisonPlan) {
  const sourceArgs =
    plan.kind === "branch-working-tree"
      ? ["--branch", plan.baseRef]
      : plan.kind === "commit"
        ? ["--commit", plan.ref]
        : plan.kind === "range"
          ? [`${plan.base}${plan.symmetric ? "..." : ".."}${plan.head}`]
          : plan.kind === "pull-request"
            ? plan.target
            : [];

  const args = [...sourceArgs, plan.worktreePath];

  const result = runtime.exec(executable, args, {
    allowFailure: true,
    cwd: plan.worktreePath,
    // Electron hosts such as T3 Code export this; Codiff would then start as Node and exit.
    env: { ELECTRON_RUN_AS_NODE: undefined }
  });

  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new MonkeError(
      `Codiff launch failed${detail ? `: ${detail}` : ` with exit code ${result.exitCode}`}`
    );
  }
}

function resolveCodiff(runtime: Runtime) {
  const executable = findExecutable("codiff", runtime.env);

  if (executable === null) {
    throwCodiffInstallError(runtime);
  }

  return executable;
}

function validateCodiffVersion(runtime: Runtime, result: ExecResult) {
  const version = parseCodiffResult(result);

  if (version === null) {
    throwCodiffInstallError(runtime);
  }

  if (Bun.semver.order(version, MINIMUM_CODIFF_VERSION_TEXT) < 0) {
    throw addInstallGuidance(
      runtime,
      new MonkeError(
        `Codiff ${MINIMUM_CODIFF_VERSION_TEXT} or newer is required. Found ${version}. On Apple silicon Macs with the Homebrew cask, run brew upgrade --cask ${CODIFF_CASK}`
      )
    );
  }
}

function parseCodiffResult(result: ExecResult) {
  const match = /(?:^|\s)codiff v(?<version>\d+\.\d+\.\d+)(?:\s|$)/u.exec(
    Bun.stripANSI(`${result.stdout}\n${result.stderr}`)
  );

  return result.exitCode === 0 ? (match?.groups?.version ?? null) : null;
}

function throwCodiffInstallError(runtime: Runtime): never {
  throw addInstallGuidance(
    runtime,
    new MonkeError(
      `Codiff ${MINIMUM_CODIFF_VERSION_TEXT} or newer is required. On an Apple silicon Mac with Homebrew, run ${INSTALL_CODIFF}`
    )
  );
}

function inspectCodiff(runtime: Runtime, executable: string) {
  return parseCodiffResult(runtime.exec(executable, ["--version"], { allowFailure: true }));
}

function runBrew(runtime: Runtime, brew: string, args: string[]) {
  const result = runtime.exec(brew, args, { allowFailure: true });

  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new MonkeError(
      `Homebrew Codiff reconciliation failed${detail ? `: ${detail}` : ` with exit code ${result.exitCode}`}`
    );
  }
}
