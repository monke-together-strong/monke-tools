import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { parseDocument, stringify, visit } from "yaml";
import * as z from "zod";

import { MonkeError } from "./errors.ts";
import { containsPath, resolvePhysicalPath, samePath } from "./path-identity.ts";
import { replacePrivateFile } from "./private-file.ts";
import { hashKey, isPortAvailable } from "./runtime.ts";
import { RepoReservationSchema, SessionStateSchema } from "./state-schema.ts";
import type { RepoConfig, RepoReservation, SessionRepoState, SessionState } from "./types.ts";
import { unwrapBoundaryResult, parseOwnedYamlFile, parseOwnedYamlText } from "./validation.ts";

const GLOBAL_PORT_FLOOR = 10_000;

// Allow each repo to assign ports for concurrent Sessions without resizing its reservation.
const MIN_REPO_RESERVATION_SIZE = 1000;

const SessionStateWorktreePathsSchema = z.object({
  repos: z.array(z.object({ worktreePath: z.string() }))
});

const SessionStateVersionSchema = z.object({ version: z.number().int() });

export function loadSessionState(
  home: string,
  rootSourceRoot: string,
  session: string
): SessionState {
  const filePath = getSessionStateFilePath(home, rootSourceRoot, session);

  if (!existsSync(filePath)) {
    throw new MonkeError(`Missing retained Session state for ${session} at ${rootSourceRoot}`);
  }

  return parseSessionStateFile(home, filePath);
}

export function saveSessionState(home: string, state: SessionState) {
  const filePath = getSessionStateFilePath(home, state.rootSourceRoot, state.session);
  const parsed = unwrapBoundaryResult(SessionStateSchema.safeParse(state), filePath);
  replacePrivateFile(filePath, stringify(parsed));

  return parsed;
}

export function removeSessionState(home: string, rootSourceRoot: string, session: string) {
  rmSync(getSessionStateFilePath(home, rootSourceRoot, session), { force: true });
}

export function listSessionStates(home: string) {
  return listSessionStateFiles(home).map((filePath) => parseSessionStateFile(home, filePath));
}

/** Tolerant, read-only discovery. Invalid records are evidence, never silently discarded. */
export function scanSessionStates(home: string) {
  let files: string[];

  try {
    files = listSessionStateFiles(home).toSorted();
  } catch {
    files = [path.join(home, "sessions")];
  }

  const records = files.map((filePath) => {
    let text = "";

    try {
      text = readFileSync(filePath, "utf-8");
      const state = parseOwnedYamlText(text, filePath, SessionStateSchema);

      if (!samePath(filePath, getSessionStateFilePath(home, state.rootSourceRoot, state.session))) {
        throw new MonkeError("Session state storage key mismatch");
      }

      const references: string[] = [];

      return { filePath, fingerprint: hashKey(text), references, state };
    } catch {
      // Bound corrupt ownership only when the complete identity and path shape can
      // still be read. An arbitrary scalar in broken YAML cannot prove isolation.
      const references: string[] = [];

      try {
        const partial = parseOwnedYamlText(
          text,
          filePath,
          z.object({
            repos: z.array(
              z.object({
                sourceRoot: z.string().refine(path.isAbsolute),
                worktreePath: z.string().refine(path.isAbsolute)
              })
            ),
            rootSourceRoot: z.string().refine(path.isAbsolute),
            session: z.string().min(1)
          })
        );

        references.push(
          partial.rootSourceRoot,
          ...partial.repos.flatMap((repo) => [
            repo.sourceRoot,
            repo.worktreePath,
            path.join(home, "worktrees", path.basename(repo.sourceRoot), partial.session)
          ])
        );
      } catch {
        /* Unreadable ownership blocks all Sessions. */
      }

      return { filePath, fingerprint: hashKey(text), references, state: null };
    }
  });

  return {
    fingerprint: hashKey(
      JSON.stringify(records.map(({ filePath, fingerprint }) => [filePath, fingerprint]))
    ),
    records
  };
}

/** Open under the global lock; owns the retained-state view for that operation. */
export class SessionStateStore {
  /** Undefined until read again, once another command could have changed a Session. */
  #states: Map<string, SessionState> | undefined;

  constructor(
    readonly home: string,
    retainedStates = listSessionStates(home)
  ) {
    this.#states = new Map(
      retainedStates.map((state) => [this.key(state), structuredClone(state)])
    );
  }

  /**
   * Forget the view after releasing the global lock. Reading every Session is slow, so wait for a
   * use.
   */
  invalidate() {
    this.#states = undefined;
  }

  private states() {
    this.#states ??= new Map(listSessionStates(this.home).map((state) => [this.key(state), state]));

    return this.#states;
  }

  get(rootSourceRoot: string, session: string): SessionState | undefined {
    return structuredClone(this.states().get(this.key({ rootSourceRoot, session })));
  }

  list(): SessionState[] {
    return structuredClone([...this.states().values()]);
  }

  checkpoint(state: SessionState) {
    const committed = saveSessionState(this.home, state);
    this.#states?.set(this.key(committed), committed);
  }

  remove(state: SessionState) {
    removeSessionState(this.home, state.rootSourceRoot, state.session);
    this.#states?.delete(this.key(state));
  }

  assignedPortsOutsideRepo(current: {
    rootSourceRoot: string;
    session: string;
    sourceRoot: string;
  }) {
    const ports = new Set<number>();

    for (const state of this.states().values()) {
      for (const repo of state.repos) {
        if (this.key(state) === this.key(current) && repo.sourceRoot === current.sourceRoot) {
          continue;
        }

        for (const assignment of repo.assignedPorts) {
          ports.add(assignment.value);
        }
      }
    }

    return ports;
  }

  private key(state: { rootSourceRoot: string; session: string }) {
    return `${state.rootSourceRoot}\u0000${state.session}`;
  }
}

/**
 * Targeted checks reject invalid records with a matching worktree path. If the repo list cannot be
 * read, any matching scalar value counts. Global Cleanup also blocks removal when it cannot
 * determine the scope of an invalid record.
 */
export function listSessionStatesRelevantToWorktrees(
  home: string,
  worktreePaths: string[],
  matches = recordsWorktree
) {
  const states: SessionState[] = [];

  for (const filePath of listSessionStateFiles(home)) {
    try {
      states.push(parseSessionStateFile(home, filePath));
    } catch (cause) {
      if (invalidSessionStateReferencesWorktree(filePath, worktreePaths, matches)) {
        throw cause;
      }
    }
  }

  return states;
}

/** Git can report a symlinked worktree by another path than the one Session state recorded. */
function recordsWorktree(recorded: string, worktreePath: string) {
  return (
    samePath(recorded, worktreePath) ||
    (path.isAbsolute(recorded) &&
      samePath(resolvePhysicalPath(recorded), resolvePhysicalPath(worktreePath)))
  );
}

/**
 * Removing a worktree also deletes what is below it, so invalid records that name a path there
 * count.
 */
export function listSessionStatesRelevantToRemoval(home: string, worktreePaths: string[]) {
  return listSessionStatesRelevantToWorktrees(
    home,
    worktreePaths,
    (recorded, worktreePath) =>
      recordsWorktree(recorded, worktreePath) ||
      (path.isAbsolute(recorded) &&
        (containsPath(worktreePath, recorded) ||
          containsPath(resolvePhysicalPath(worktreePath), resolvePhysicalPath(recorded))))
  );
}

/** Return the matching Session, or null. Throw if multiple Sessions match. */
export function findSessionOwner(
  states: SessionState[],
  worktreePath: string,
  sourceRoot?: string
) {
  const owners = states.filter((state) =>
    state.repos.some(
      (repo) =>
        samePath(repo.worktreePath, worktreePath) &&
        (sourceRoot === undefined || samePath(repo.sourceRoot, sourceRoot))
    )
  );

  if (owners.length > 1) {
    throw new MonkeError(`Worktree ${worktreePath} is recorded by multiple Sessions`);
  }

  return owners[0] ?? null;
}

/**
 * Refuse a worktree whose directory Session state records under another path, or under this path
 * for another Source checkout.
 */
export function assertNoSessionRecordsDirectory(states: SessionState[], worktreePath: string) {
  for (const state of states) {
    const recorded = state.repos.find((repo) => recordsWorktree(repo.worktreePath, worktreePath));

    if (recorded) {
      throw new MonkeError(
        `Cannot Chop ${worktreePath} as an Ordinary worktree because Session state records the same directory as ${recorded.worktreePath} for the Source checkout ${recorded.sourceRoot}. A symlink or a moved Source checkout hides its Session.`
      );
    }
  }
}

export function findRecordedSessionOwner(home: string, sourceRoot: string, worktreePath: string) {
  return findSessionOwner(
    listSessionStatesRelevantToWorktrees(home, [worktreePath]),
    worktreePath,
    sourceRoot
  );
}

function parseSessionStateFile(home: string, filePath: string) {
  const state = parseSupportedSessionState(filePath);
  const expectedFilePath = getSessionStateFilePath(home, state.rootSourceRoot, state.session);

  if (path.normalize(expectedFilePath) !== path.normalize(filePath)) {
    throw new MonkeError(
      `Session state identity does not match its storage key: ${filePath}. Back up the file and verify which Session owns it before restoring the correct state. Resource commands require valid Session state.`
    );
  }

  return state;
}

/** Check the version separately after validation fails so an unsupported version gets its own error. */
function parseSupportedSessionState(filePath: string) {
  try {
    return parseOwnedYamlFile(filePath, SessionStateSchema);
  } catch (cause) {
    const { version } = parseOwnedYamlFile(filePath, SessionStateVersionSchema);

    if (version !== 3) {
      throw new MonkeError(
        `Unsupported Session state version ${version} in ${filePath}. mt cannot migrate it. Back up the file and use the mt version that wrote it to check for outstanding work and resources.`
      );
    }

    throw cause;
  }
}

export function ensureSessionPrefix(state: SessionState, expectedOrder: string[]) {
  const recordedRoots = state.repos.map((repo) => repo.sourceRoot);

  for (const [index, recordedRoot] of recordedRoots.entries()) {
    if (expectedOrder[index] !== recordedRoot) {
      throw new MonkeError(
        `Session state for ${state.session} is out of sync with the current dependency graph. Restore the previous dependency graph in monke.yml, or run mt chop ${state.session} and spawn it again.`
      );
    }
  }
}

export function getOrCreateReservation(home: string, sourceRoot: string, size: number) {
  if (size === 0) {
    return null;
  }

  const filePath = getReservationFilePath(home, sourceRoot);

  if (existsSync(filePath)) {
    const existing = parseOwnedYamlFile(filePath, RepoReservationSchema);

    if (size > existing.size) {
      throw new MonkeError(
        `Repo ${sourceRoot} declares ${size} Port keys, but its Port reservation only has room for ${existing.size}. Reduce the repo's local Port keys or remove its Port reservation after chopping its Sessions.`
      );
    }

    return existing;
  }

  let highestReservedPort = GLOBAL_PORT_FLOOR - 1;

  for (const reservation of listReservations(home)) {
    const blockEnd = reservation.blockStart + reservation.size - 1;
    highestReservedPort = Math.max(highestReservedPort, blockEnd);
  }

  const nextReservation: RepoReservation = {
    blockStart: Math.max(GLOBAL_PORT_FLOOR, highestReservedPort + 1),
    size: Math.max(size, MIN_REPO_RESERVATION_SIZE),
    sourceRoot,
    version: 1
  };

  mkdirSync(path.dirname(filePath), { recursive: true });
  const parsed = unwrapBoundaryResult(RepoReservationSchema.safeParse(nextReservation), filePath);
  writeFileSync(filePath, stringify(parsed), "utf-8");

  return parsed;
}

export function allocateLocalPorts(options: {
  baselinePorts: Set<number>;
  existingRepoState: SessionRepoState | undefined;
  repoConfig: RepoConfig;
  reservation: RepoReservation | null;
  rootSourceRoot: string;
  session: string;
  store: SessionStateStore;
}) {
  const assignments = new Map<string, number>(
    (options.existingRepoState?.assignedPorts ?? []).map((entry) => [entry.key, entry.value])
  );

  if (options.repoConfig.localPortOrder.length === 0) {
    return assignments;
  }

  if (!options.reservation) {
    throw new MonkeError(`Missing reservation for ${options.repoConfig.sourceRoot}`);
  }

  const globallyManagedPorts = options.store.assignedPortsOutsideRepo({
    rootSourceRoot: options.rootSourceRoot,
    session: options.session,
    sourceRoot: options.repoConfig.sourceRoot
  });

  const blockEnd = options.reservation.blockStart + options.reservation.size - 1;
  const usedInRepo = new Set<number>(assignments.values());

  for (const key of options.repoConfig.localPortOrder) {
    if (assignments.has(key)) {
      continue;
    }

    let nextPort: number | null = null;

    for (let port = options.reservation.blockStart; port <= blockEnd; port += 1) {
      if (usedInRepo.has(port)) {
        continue;
      }

      if (globallyManagedPorts.has(port)) {
        continue;
      }

      if (options.baselinePorts.has(port)) {
        continue;
      }

      if (!isPortAvailable(port)) {
        continue;
      }

      nextPort = port;
      break;
    }

    if (nextPort === null) {
      const blockSize = options.reservation.size;
      const inUse = globallyManagedPorts.size;
      throw new MonkeError(
        `No ports are available in the ${blockSize}-port reservation for ${options.repoConfig.sourceRoot}, starting at ${options.reservation.blockStart}. ` +
          `Across Monke home, ${inUse} ports are assigned to other checkouts. ` +
          `Use mt chop to remove any unused Sessions that hold ports in that reservation, then retry.`
      );
    }

    assignments.set(key, nextPort);
    usedInRepo.add(nextPort);
  }

  return assignments;
}

export function toAssignedPorts(repoConfig: RepoConfig, assignments: Map<string, number>) {
  return repoConfig.localPortOrder.map((key) => ({
    key,
    value: requireAssignment(assignments, key, repoConfig.sourceRoot)
  }));
}

export function getSessionStateFilePath(home: string, rootSourceRoot: string, session: string) {
  return path.join(home, "sessions", `${hashKey(`${rootSourceRoot}\u0000${session}`)}.yml`);
}

function listSessionStateFiles(home: string) {
  const directoryPath = path.join(home, "sessions");

  if (!existsSync(directoryPath)) {
    return [];
  }

  return readdirSync(directoryPath)
    .filter((entry) => entry.endsWith(".yml"))
    .map((entry) => path.join(directoryPath, entry));
}

function invalidSessionStateReferencesWorktree(
  filePath: string,
  worktreePaths: string[],
  matches: typeof recordsWorktree
) {
  try {
    const partial = parseOwnedYamlFile(filePath, SessionStateWorktreePathsSchema);

    return partial.repos.some((repo) =>
      worktreePaths.some((worktreePath) => matches(repo.worktreePath, worktreePath))
    );
  } catch {
    const text = readFileSync(filePath, "utf-8");

    const document = parseDocument(text, {
      merge: false,
      strict: false,
      uniqueKeys: false
    });

    let referencesWorktree = false;
    visit(document, {
      Scalar(key, scalar) {
        const scalarValue = z.string().safeParse(scalar.value);

        if (
          key !== "key" &&
          scalarValue.success &&
          worktreePaths.some((candidate) => matches(scalarValue.data, candidate))
        ) {
          referencesWorktree = true;
        }

        return referencesWorktree ? visit.BREAK : visit.SKIP;
      }
    });

    return referencesWorktree;
  }
}

function getReservationFilePath(home: string, sourceRoot: string) {
  return path.join(home, "repo-reservations", `${hashKey(sourceRoot)}.yml`);
}

function listReservations(home: string) {
  const directoryPath = path.join(home, "repo-reservations");

  if (!existsSync(directoryPath)) {
    return [];
  }

  return readdirSync(directoryPath)
    .filter((entry) => entry.endsWith(".yml"))
    .map((entry) => parseOwnedYamlFile(path.join(directoryPath, entry), RepoReservationSchema));
}

function requireAssignment(assignments: Map<string, number>, key: string, repoRoot: string) {
  const value = assignments.get(key);

  if (value === undefined) {
    throw new MonkeError(`Missing assigned port ${key} for ${repoRoot}`);
  }

  return value;
}
