#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { parseArgs } from "node:util";

export const CODE_RABBIT_SOURCE_ROOT = "skills/references";

export const CODE_RABBIT_SYNC_INPUTS = new Set([
  ".github/workflows/sync-coderabbit.yaml",
  "bun.lock",
  "config/coderabbit/sources.yaml",
  "config/coderabbit/template.yaml",
  "monke.yml",
  "package.json",
  "scripts/coderabbit-sync-preflight.ts",
  "scripts/generate-coderabbit-config.ts",
  "scripts/import-guidance.ts",
  "scripts/skill-import-recipes.ts",
  "scripts/skill-lock.ts",
  "scripts/skills-cli.ts"
]);

export function listChangedPaths(repoRoot: string, before: string, after: string): string[] {
  let hasBeforeCommit = false;

  if (before.length > 0 && !/^0+$/u.test(before)) {
    const check = spawnSync("git", ["cat-file", "-e", `${before}^{commit}`], {
      cwd: repoRoot,
      stdio: "ignore"
    });

    hasBeforeCommit = check.error === undefined && check.status === 0;
  }

  const args = hasBeforeCommit
    ? ["diff", "--name-only", "--no-renames", "-z", before, after, "--"]
    : ["ls-tree", "-r", "-z", "--name-only", after];

  const result = spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf-8"
  });

  if (result.error) {
    throw new Error(`Could not inspect changed paths: ${result.error.message}`, {
      cause: result.error
    });
  }

  if (result.status !== 0) {
    throw new Error(`Could not inspect changed paths: ${(result.stderr || result.stdout).trim()}`);
  }

  return result.stdout.split("\0").filter(Boolean);
}

/**
 * Conservative pre-setup filter: true for any path that could belong to the CodeRabbit guidance
 * graph, so unrelated commits skip Vite+ installation and guidance restoration.
 */
export function mayAffectCodeRabbitSync(changedPaths: readonly string[]): boolean {
  return changedPaths.some(
    (changedPath) =>
      CODE_RABBIT_SYNC_INPUTS.has(changedPath) ||
      changedPath === CODE_RABBIT_SOURCE_ROOT ||
      changedPath.startsWith(`${CODE_RABBIT_SOURCE_ROOT}/`)
  );
}

function runPreflightCli() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      after: { type: "string" },
      before: { default: "", type: "string" },
      "repo-root": { default: process.cwd(), type: "string" }
    }
  });

  if (!values.after) {
    throw new Error("Missing required option: --after <sha>");
  }

  const changedPaths = listChangedPaths(values["repo-root"], values.before, values.after);
  process.stdout.write(`${String(mayAffectCodeRabbitSync(changedPaths))}\n`);
}

// import.meta.filename is the resolved path, so resolve symlinks in argv[1] before comparing.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    runPreflightCli();
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
