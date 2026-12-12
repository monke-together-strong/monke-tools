import { lstatSync, mkdirSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";

export interface CopySourceEntry {
  /** Path of the entry relative to the root of this copy operation. */
  relativePath: string;
  sourcePath: string;
  sourceStat: Stats;
  targetPath: string;
}

export interface CopyConflict extends CopySourceEntry {
  targetStat: Stats;
}

export interface NonClobberingCopyPolicy {
  /** Called when the target exists and the source and target cannot merge as directories. */
  onConflict: (conflict: CopyConflict) => void;
  onMissingSource: (sourcePath: string) => void;
  /** Handle a source other than a directory or symlink when the target was absent at inspection. */
  writeFile: (entry: CopySourceEntry) => void;
}

/**
 * Merge directories entry by entry. The policy decides how to handle existing targets. To protect
 * files created after inspection, `writeFile` must create each target exclusively.
 */
export function copyMissingEntries(
  sourcePath: string,
  targetPath: string,
  policy: NonClobberingCopyPolicy
) {
  copyEntry(sourcePath, targetPath, "", policy);
}

function copyEntry(
  sourcePath: string,
  targetPath: string,
  relativePath: string,
  policy: NonClobberingCopyPolicy
) {
  const sourceStat = lstatSync(sourcePath, { throwIfNoEntry: false });

  if (!sourceStat) {
    policy.onMissingSource(sourcePath);

    return;
  }

  const targetStat = lstatSync(targetPath, { throwIfNoEntry: false });

  if (targetStat) {
    if (sourceStat.isDirectory() && targetStat.isDirectory()) {
      copyDirectoryEntries(sourcePath, targetPath, relativePath, policy);

      return;
    }

    policy.onConflict({ relativePath, sourcePath, sourceStat, targetPath, targetStat });

    return;
  }

  mkdirSync(path.dirname(targetPath), { recursive: true });

  if (sourceStat.isDirectory()) {
    mkdirSync(targetPath);
    copyDirectoryEntries(sourcePath, targetPath, relativePath, policy);

    return;
  }

  if (sourceStat.isSymbolicLink()) {
    symlinkSync(readlinkSync(sourcePath), targetPath);

    return;
  }

  policy.writeFile({ relativePath, sourcePath, sourceStat, targetPath });
}

function copyDirectoryEntries(
  sourcePath: string,
  targetPath: string,
  relativePath: string,
  policy: NonClobberingCopyPolicy
) {
  for (const entry of readdirSync(sourcePath)) {
    copyEntry(
      path.join(sourcePath, entry),
      path.join(targetPath, entry),
      path.join(relativePath, entry),
      policy
    );
  }
}
