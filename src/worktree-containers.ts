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
  /** Compose projects matched inside the worktree that also have containers outside it. */
  sharedProjects: Map<string, string[]>;
  stale: boolean;
}

/**
 * Inspect Compose-labeled Docker containers created from `worktreePath` (or a subdirectory).
 *
 * Returns `null` when Docker is absent (silent no-op) or unreachable/timed out (after warning).
 * Never mutates Docker state.
 */
export function inspectWorktreeContainers(
  runtime: Runtime,
  worktreePath: string
): WorktreeContainerInspection | null {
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
      `Could not inspect Docker containers for ${worktreePath} (${errorMessage(ThrownValueSchema.parse(cause))}); any Compose containers created from it were not removed.`
    );

    return null;
  }

  if (result.timedOut || result.exitCode !== 0) {
    const detail = result.timedOut
      ? `timed out after ${DOCKER_PS_TIMEOUT_SECONDS}s`
      : result.stderr.trim() || `exit code ${result.exitCode}`;

    createLogger(runtime).warning(
      `Could not inspect Docker containers for ${worktreePath} (${detail}); any Compose containers created from it were not removed.`
    );

    return null;
  }

  const allContainers = parseComposeContainers(result.stdout);

  if (allContainers.length === 0) {
    return { matched: [], sharedProjects: new Map(), stale: !existsSync(worktreePath) };
  }

  if (!existsSync(worktreePath)) {
    const canonicalTarget = canonicalizeMissingPath(worktreePath);

    const matched = allContainers.filter((container) =>
      containsPath(canonicalTarget, canonicalizeMissingPath(container.workingDir))
    );

    return { matched, sharedProjects: new Map(), stale: true };
  }

  const realTarget = realpathSync.native(worktreePath);
  const matched: WorktreeContainer[] = [];
  const matchedIds = new Set<string>();

  for (const container of allContainers) {
    if (!existsSync(container.workingDir)) {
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
      matchedIds.add(container.id);
    }
  }

  const sharedProjects = new Map<string, string[]>();
  const matchedProjects = new Set(matched.map((container) => container.project));

  for (const container of allContainers) {
    if (matchedIds.has(container.id) || !matchedProjects.has(container.project)) {
      continue;
    }

    const dirs = sharedProjects.get(container.project) ?? [];

    if (!dirs.includes(container.workingDir)) {
      dirs.push(container.workingDir);
      sharedProjects.set(container.project, dirs);
    }
  }

  return { matched, sharedProjects, stale: false };
}

export interface WorktreeContainerRemovalResult {
  removedIds: string[];
}

/**
 * Stop and remove Compose-labeled containers belonging to a live worktree by container ID.
 *
 * Never removes networks or volumes. For stale/missing worktree paths where canonical identity
 * cannot be verified, only warns so containers can be recovered explicitly.
 */
export function removeWorktreeContainers(
  runtime: Runtime,
  worktreePath: string,
  providedInspection?: WorktreeContainerInspection | null
): WorktreeContainerRemovalResult {
  const inspection =
    providedInspection === undefined
      ? inspectWorktreeContainers(runtime, worktreePath)
      : providedInspection;

  if (!inspection || inspection.matched.length === 0) {
    return { removedIds: [] };
  }

  const logger = createLogger(runtime);

  if (inspection.stale) {
    const summary = inspection.matched
      .map((container) => `${container.id} (${container.project})`)
      .join(", ");

    logger.warning(
      `Worktree ${worktreePath} is missing; leaving ${inspection.matched.length} Docker Compose container${inspection.matched.length === 1 ? "" : "s"} (${summary}) for explicit manual removal.`
    );

    return { removedIds: [] };
  }

  for (const [project, externalDirs] of inspection.sharedProjects) {
    logger.warning(
      `Compose project ${project} also has containers outside ${worktreePath} (${externalDirs.join(", ")}); removing only containers created from ${worktreePath}.`
    );
  }

  const removedIds: string[] = [];

  for (const container of inspection.matched) {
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

    removedIds.push(container.id);
  }

  return { removedIds };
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
