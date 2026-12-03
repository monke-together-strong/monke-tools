import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import * as z from "zod";

import { errorMessage, MonkeError, ThrownValueSchema } from "./errors.ts";
import { createLogger } from "./logger.ts";
import { containsPath } from "./path-identity.ts";
import type { Runtime } from "./types.ts";

const ErrnoErrorSchema = z.object({ code: z.string() });

const DOCKER_PS_TIMEOUT_SECONDS = 10;
const DOCKER_STOP_GRACE_SECONDS = 10;
const DOCKER_STOP_TIMEOUT_SECONDS = 25;
const DOCKER_RM_TIMEOUT_SECONDS = 15;

export interface WorktreeContainer {
  id: string;
  project: string;
  workingDir: string;
}

export interface WorktreeContainerInspection {
  matched: WorktreeContainer[];
  /** Containers whose recorded working_dir was a deleted subdirectory inside a live worktree. */
  missingDirMatches: WorktreeContainer[];
  /**
   * Each matched Compose project that also has containers outside the worktree, mapped to their
   * working directories.
   */
  sharedProjects: Map<string, string[]>;
  stale: boolean;
}

/**
 * List all Compose-labeled Docker containers.
 *
 * Returns `null` without a warning when Docker is not installed, and after a warning when Docker is
 * unreachable or times out. Never mutates Docker state.
 */
export function listComposeContainers(
  runtime: Runtime,
  contextLabel: string
): WorktreeContainer[] | null {
  let result;

  try {
    result = runtime.exec(
      "docker",
      [
        "ps",
        "-a",
        "--filter",
        "label=com.docker.compose.project",
        "--format",
        '{{.ID}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.project.working_dir"}}'
      ],
      { allowFailure: true, timeoutSeconds: DOCKER_PS_TIMEOUT_SECONDS }
    );
  } catch (cause) {
    if (isMissingExecutableError(cause)) {
      return null;
    }

    createLogger(runtime).warning(
      `Could not inspect Docker containers for ${contextLabel} (${errorMessage(ThrownValueSchema.parse(cause))}); any Compose containers created from it were not removed.`
    );

    return null;
  }

  if (result.timedOut || result.exitCode !== 0) {
    const detail = result.timedOut
      ? `timed out after ${DOCKER_PS_TIMEOUT_SECONDS}s`
      : result.stderr.trim() || `exit code ${result.exitCode}`;

    createLogger(runtime).warning(
      `Could not inspect Docker containers for ${contextLabel} (${detail}); any Compose containers created from it were not removed.`
    );

    return null;
  }

  return parseComposeContainers(result.stdout);
}

/** Match a pre-fetched list of Compose-labeled containers against one worktree path. */
export function matchWorktreeContainers(
  allContainers: readonly WorktreeContainer[],
  worktreePath: string
): WorktreeContainerInspection {
  if (allContainers.length === 0) {
    return {
      matched: [],
      missingDirMatches: [],
      sharedProjects: new Map(),
      stale: !existsSync(worktreePath)
    };
  }

  if (!existsSync(worktreePath)) {
    const canonicalTarget = canonicalizeMissingPath(worktreePath);

    const matched = allContainers.filter((container) =>
      containsPath(canonicalTarget, canonicalizeMissingPath(container.workingDir))
    );

    return { matched, missingDirMatches: [], sharedProjects: new Map(), stale: true };
  }

  const realTarget = realpathSync.native(worktreePath);
  const { matched, missingDirMatches } = matchLiveWorktreeContainers(allContainers, realTarget);
  const sharedProjects = collectSharedProjects(allContainers, matched, missingDirMatches);

  return { matched, missingDirMatches, sharedProjects, stale: false };
}

/**
 * Inspect Compose-labeled Docker containers created from `worktreePath` or a subdirectory.
 *
 * Returns `null` when {@link listComposeContainers} does. Never mutates Docker state.
 */
export function inspectWorktreeContainers(
  runtime: Runtime,
  worktreePath: string
): WorktreeContainerInspection | null {
  const allContainers = listComposeContainers(runtime, worktreePath);

  return allContainers === null ? null : matchWorktreeContainers(allContainers, worktreePath);
}

/**
 * Stop and remove, by container ID, Compose-labeled containers created from a live worktree.
 *
 * Never removes networks or volumes. For a missing worktree path, or for containers whose recorded
 * subdirectory was deleted, only warns and leaves those containers for explicit removal. Throws
 * when a stop or removal fails or times out, except for a container that no longer exists.
 */
export function removeWorktreeContainers(
  runtime: Runtime,
  worktreePath: string,
  providedInspection?: WorktreeContainerInspection | null
): void {
  const inspection =
    providedInspection === undefined
      ? inspectWorktreeContainers(runtime, worktreePath)
      : providedInspection;

  if (!inspection) {
    return;
  }

  const logger = createLogger(runtime);

  if (inspection.stale) {
    if (inspection.matched.length > 0) {
      logger.warning(
        `Worktree ${worktreePath} is missing; leaving ${inspection.matched.length} Docker Compose container${inspection.matched.length === 1 ? "" : "s"} (${formatContainerList(inspection.matched)}) for explicit manual removal.`
      );
    }

    return;
  }

  if (inspection.missingDirMatches.length > 0) {
    const count = inspection.missingDirMatches.length;

    logger.warning(
      `Working directory for ${count} Docker Compose container${count === 1 ? "" : "s"} under ${worktreePath} no longer exists (${formatContainerList(inspection.missingDirMatches)}); leaving ${count === 1 ? "it" : "them"} for explicit manual removal.`
    );
  }

  if (inspection.matched.length === 0) {
    return;
  }

  for (const [project, externalDirs] of inspection.sharedProjects) {
    logger.warning(
      `Compose project ${project} also has containers outside ${worktreePath} (${externalDirs.join(", ")}); removing only containers created from ${worktreePath}.`
    );
  }

  for (const container of inspection.matched) {
    stopAndRemoveContainer(runtime, worktreePath, container);
  }
}

function matchLiveWorktreeContainers(
  allContainers: readonly WorktreeContainer[],
  realTarget: string
) {
  const matched: WorktreeContainer[] = [];
  const missingDirMatches: WorktreeContainer[] = [];

  for (const container of allContainers) {
    if (!existsSync(container.workingDir)) {
      if (containsPath(realTarget, canonicalizeMissingPath(container.workingDir))) {
        missingDirMatches.push(container);
      }

      continue;
    }

    let realWorkingDir: string;

    try {
      realWorkingDir = realpathSync.native(container.workingDir);
    } catch {
      continue;
    }

    if (containsPath(realTarget, realWorkingDir)) {
      matched.push(container);
    }
  }

  return { matched, missingDirMatches };
}

function collectSharedProjects(
  allContainers: readonly WorktreeContainer[],
  matched: readonly WorktreeContainer[],
  missingDirMatches: readonly WorktreeContainer[]
) {
  const sharedProjects = new Map<string, string[]>();
  const insideIds = new Set([...matched, ...missingDirMatches].map((container) => container.id));
  const matchedProjects = new Set(matched.map((container) => container.project));

  for (const container of allContainers) {
    if (insideIds.has(container.id) || !matchedProjects.has(container.project)) {
      continue;
    }

    const dirs = sharedProjects.get(container.project) ?? [];

    if (!dirs.includes(container.workingDir)) {
      dirs.push(container.workingDir);
      sharedProjects.set(container.project, dirs);
    }
  }

  return sharedProjects;
}

function stopAndRemoveContainer(
  runtime: Runtime,
  worktreePath: string,
  container: WorktreeContainer
) {
  const stop = runtime.exec(
    "docker",
    ["stop", "-t", String(DOCKER_STOP_GRACE_SECONDS), container.id],
    { allowFailure: true, timeoutSeconds: DOCKER_STOP_TIMEOUT_SECONDS }
  );

  if (stop.timedOut) {
    throw new MonkeError(
      `Timed out stopping Docker container ${container.id} (${container.project}) for ${worktreePath}`
    );
  }

  if (stop.exitCode !== 0 && !isNoSuchContainer(stop.stderr)) {
    throw new MonkeError(
      `Failed to stop Docker container ${container.id} (${container.project}) for ${worktreePath}: ${stop.stderr.trim() || `exit code ${stop.exitCode}`}`
    );
  }

  const rm = runtime.exec("docker", ["rm", container.id], {
    allowFailure: true,
    timeoutSeconds: DOCKER_RM_TIMEOUT_SECONDS
  });

  if (rm.timedOut) {
    throw new MonkeError(
      `Timed out removing Docker container ${container.id} (${container.project}) for ${worktreePath}`
    );
  }

  if (rm.exitCode !== 0 && !isNoSuchContainer(rm.stderr)) {
    throw new MonkeError(
      `Failed to remove Docker container ${container.id} (${container.project}) for ${worktreePath}: ${rm.stderr.trim() || `exit code ${rm.exitCode}`}`
    );
  }
}

function formatContainerList(containers: readonly WorktreeContainer[]) {
  return containers.map((container) => `${container.id} (${container.project})`).join(", ");
}

function parseComposeContainers(stdout: string): WorktreeContainer[] {
  const containers: WorktreeContainer[] = [];

  for (const line of stdout.split("\n")) {
    if (!line.trim()) {
      continue;
    }

    const [id = "", project = "", workingDir = ""] = line.split("\t");

    if (!id.trim() || !project.trim() || !workingDir.trim() || !path.isAbsolute(workingDir)) {
      continue;
    }

    containers.push({
      id: id.trim(),
      project: project.trim(),
      workingDir: workingDir.trim()
    });
  }

  return containers;
}

/** Resolve symlinked ancestors (such as /var -> /private/var) for paths that no longer exist. */
function canonicalizeMissingPath(target: string): string {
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

function isMissingExecutableError(cause: unknown): boolean {
  if (!(cause instanceof MonkeError)) {
    return false;
  }

  const parsed = ErrnoErrorSchema.safeParse(cause.cause);

  return parsed.success && parsed.data.code === "ENOENT";
}

function isNoSuchContainer(stderr: string): boolean {
  return /no such container/iu.test(stderr);
}
