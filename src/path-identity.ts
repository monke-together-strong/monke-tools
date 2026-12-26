import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

/** Compare two filesystem paths using Monke's lexical path identity. */
export function samePath(left: string, right: string) {
  return path.normalize(left) === path.normalize(right);
}

/** Whether a path is the parent itself or one of its lexical descendants. */
export function containsPath(parent: string, child: string) {
  const relative = path.relative(parent, child);

  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Removal of either nested path can affect work owned at the other path. */
export function worktreePathsOverlap(left: string, right: string) {
  return containsPath(left, right) || containsPath(right, left);
}

/** Like {@link worktreePathsOverlap}, but a symlink in either path cannot hide the overlap. */
export function physicalPathsOverlap(left: string, right: string) {
  return (
    worktreePathsOverlap(left, right) ||
    worktreePathsOverlap(resolvePhysicalPath(left), resolvePhysicalPath(right))
  );
}

/**
 * Resolve symlinks in `target`, or in its nearest existing ancestor when `target` does not exist.
 * Return the normalized path if resolution fails.
 */
export function resolvePhysicalPath(target: string): string {
  const normalized = path.normalize(target);
  const missingSegments: string[] = [];
  let cursor = normalized;

  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);

    if (parent === cursor) {
      return normalized;
    }

    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  try {
    const realAncestor = realpathSync.native(cursor);

    return missingSegments.length === 0
      ? realAncestor
      : path.join(realAncestor, ...missingSegments);
  } catch {
    return normalized;
  }
}
