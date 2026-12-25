import { lstatSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { MonkeError } from "./errors.ts";
import { resolveManagedDirectory } from "./path-boundary.ts";
import { sha256 } from "./sha256.ts";

export const BUNDLED_GUIDANCE_FOLDERS = ["codex", "imported", "internal", "references"] as const;

/**
 * Hash the regular guidance files included in a Release bundle, rejecting symlinks and non-regular
 * entries.
 */
export function hashReleaseGuidance(bundleRoot: string) {
  for (const folder of BUNDLED_GUIDANCE_FOLDERS) {
    resolveManagedDirectory(path.join(bundleRoot, "skills", folder), "Release guidance folder");
  }

  const hashes: Record<string, string> = {};

  for (const [filePath, hash] of [...collectGuidanceHashes(bundleRoot)].toSorted(
    ([left], [right]) => left.localeCompare(right)
  )) {
    if (hash === null) {
      throw new MonkeError(
        `Release guidance is not a regular file: ${path.join(bundleRoot, filePath)}`
      );
    }

    hashes[filePath] = hash;
  }

  return hashes;
}

export function assertReleaseGuidanceHashes(
  expected: Record<string, string>,
  actual: Record<string, string>
) {
  const expectedPaths = Object.keys(expected).toSorted();
  const actualPaths = Object.keys(actual).toSorted();

  if (
    JSON.stringify(expectedPaths) !== JSON.stringify(actualPaths) ||
    expectedPaths.some((filePath) => expected[filePath] !== actual[filePath])
  ) {
    throw new MonkeError("Release guidance hashes do not match the original hashes");
  }
}

export function findChangedReleaseGuidancePaths(
  bundleRoot: string,
  expected: Record<string, string>
) {
  const actual = collectGuidanceHashes(bundleRoot);

  return [...new Set([...Object.keys(expected), ...actual.keys()])]
    .filter((filePath) => actual.get(filePath) !== expected[filePath])
    .toSorted((left, right) => left.localeCompare(right));
}

/** Hash each bundled guidance path, or record null when it is not a regular file. */
function collectGuidanceHashes(bundleRoot: string) {
  const hashes = new Map([
    ["instructions/GLOBAL.md", hashRegularFile(path.join(bundleRoot, "instructions", "GLOBAL.md"))]
  ]);

  const recipes = path.join(bundleRoot, "monke.yml");

  if (lstatSync(recipes, { throwIfNoEntry: false })) {
    hashes.set("monke.yml", hashRegularFile(recipes));
  }

  // mt no longer reads the recipes that Releases before v0.0.94 kept here, so never accept the file.
  if (lstatSync(path.join(bundleRoot, "skills.lock.json"), { throwIfNoEntry: false })) {
    hashes.set("skills.lock.json", null);
  }

  for (const folder of BUNDLED_GUIDANCE_FOLDERS) {
    collectFolderHashes(path.join(bundleRoot, "skills", folder), bundleRoot, hashes);
  }

  return hashes;
}

function hashRegularFile(filePath: string) {
  return lstatSync(filePath, { throwIfNoEntry: false })?.isFile()
    ? sha256(readFileSync(filePath))
    : null;
}

function collectFolderHashes(root: string, bundleRoot: string, hashes: Map<string, string | null>) {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    return;
  }

  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name);

    if (entry.isDirectory()) {
      collectFolderHashes(entryPath, bundleRoot, hashes);
    } else {
      hashes.set(
        path.relative(bundleRoot, entryPath).replaceAll(path.sep, "/"),
        hashRegularFile(entryPath)
      );
    }
  }
}
