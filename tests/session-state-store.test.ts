import { closeSync, openSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import * as runtime from "../src/runtime.ts";
import {
  allocateLocalPorts,
  getOrCreateReservation,
  getSessionStateFilePath,
  listSessionStatesRelevantToWorktrees,
  loadSessionState,
  SessionStateStore
} from "../src/session-state-store.ts";
import type { RepoConfig, RepoReservation, SessionRepoState, SessionState } from "../src/types.ts";
import {
  captureThrowMessage,
  completeSessionState,
  makeTempDir,
  materializedRepoState,
  write
} from "./helpers.ts";

const PINNED_REF = "a".repeat(40);
const INCOMPLETE: Partial<SessionState> = { generation: { number: 1, status: "incomplete" } };

const PENDING: Partial<SessionRepoState> = {
  materializationStatus: "pending",
  preparationStatus: "pending"
};

describe("Session state store", () => {
  it("replaces disk state atomically on checkpoint and exposes only committed snapshots", () => {
    const home = makeTempDir("session-state-store-atomic");
    const store = new SessionStateStore(home);

    expect(store.get("/repo", "atomic")).toBeUndefined();
    expect(() => loadSessionState(home, "/repo", "atomic")).toThrow(
      /Missing retained Session state/u
    );
    expect(store.list()).toStrictEqual([]);

    const original = completeSessionState({
      repos: [materializedRepoState({ sourceRoot: "/repo", worktreePath: "/worktree" })],
      rootSourceRoot: "/repo",
      session: "atomic"
    });

    store.checkpoint(original);
    const filePath = getSessionStateFilePath(home, "/repo", "atomic");
    const originalText = readFileSync(filePath, "utf-8");
    const openReader = openSync(filePath, "r");
    const updated = { ...original, copyDirty: false };

    try {
      store.checkpoint(updated);
      // A reader of the previous inode sees the complete old checkpoint, never an overwritten file.
      expect(readFileSync(openReader, "utf-8")).toBe(originalText);
    } finally {
      closeSync(openReader);
    }

    expect(loadSessionState(home, "/repo", "atomic")).toStrictEqual(updated);
    expect(store.get("/repo", "atomic")).toStrictEqual(updated);
    expect(readdirSync(path.dirname(filePath))).toStrictEqual([path.basename(filePath)]);

    const committedText = readFileSync(filePath, "utf-8");
    expect(() => {
      store.checkpoint({ ...updated, repos: [] });
    }).toThrow(/Root repo/u);
    expect(readFileSync(filePath, "utf-8")).toBe(committedText);
    expect(store.get("/repo", "atomic")).toStrictEqual(updated);

    updated.copyDirty = true;
    updated.repos.pop();
    const borrowed = store.get("/repo", "atomic");

    if (!borrowed) {
      throw new Error("expected retained checkpoint");
    }

    borrowed.copyDirty = true;
    expect(borrowed.repos).toHaveLength(1);
    borrowed.repos.pop();
    const [listed] = store.list();
    expect(listed?.repos).toHaveLength(1);
    listed?.repos.pop();
    expect(store.get("/repo", "atomic")).toStrictEqual(loadSessionState(home, "/repo", "atomic"));
  });

  it("rejects payload identity that differs from its storage key in loadSessionState", () => {
    const sandbox = makeTempDir("session-state-store-identity-mismatch");
    const home = path.join(sandbox, "home");
    const sourceRoot = path.join(sandbox, "root");
    const statePath = getSessionStateFilePath(home, sourceRoot, "expected");
    write(
      home,
      path.relative(home, statePath),
      `version: 3
rootSourceRoot: ${sourceRoot}
session: different
generation:
  number: 1
  status: complete
repos:
  - sourceRoot: ${sourceRoot}
    worktreePath: /worktree
    assignedPorts: []
    cleanupObligated: false
    preparationStatus: prepared
    materializationStatus: materialized
`
    );

    expect(() => loadSessionState(home, sourceRoot, "expected")).toThrow(/identity.*storage/u);
  });

  it.each([
    {
      expected: /complete generation requires every repo to be prepared and materialized/u,
      name: "a complete generation with pending materialization",
      state: sessionState([{ materializationStatus: "pending" }])
    },
    {
      expected: /complete generation requires every repo to be prepared and materialized/u,
      name: "a complete generation with failed preparation and retained materialization",
      state: sessionState([
        {
          failure: { message: "missing worktree", phase: "worktree-preparation" },
          preparationStatus: "failed"
        }
      ])
    },
    {
      expected: /failed preparation requires a Worktree-preparation failure/u,
      name: "failed preparation with pending materialization",
      state: sessionState(
        [{ materializationStatus: "pending", preparationStatus: "failed" }],
        INCOMPLETE
      )
    },
    {
      expected: /blocked materialization requires completed preparation/u,
      name: "blocked materialization before preparation",
      state: sessionState(
        [
          {
            blockedBy: "/dependency",
            materializationStatus: "blocked",
            preparationStatus: "pending"
          }
        ],
        INCOMPLETE
      )
    },
    {
      expected: /default-branch repo requires pinnedRef/u,
      name: "a pending default-branch repo without pinned identity",
      state: sessionState([PENDING], { ...INCOMPLETE, spawnSource: "default-branch" })
    },
    {
      expected: /default-branch repo requires pinnedRef/u,
      name: "prepared default-branch repo without pinned identity",
      state: sessionState([{}], { spawnSource: "default-branch" })
    },
    {
      expected: /Session state requires at least the Root repo/u,
      name: "an empty complete generation",
      state: sessionState([])
    },
    {
      expected: /Session state must include its Root repo/u,
      name: "a repo set without the Root repo",
      state: sessionState([{ sourceRoot: "/dependency", worktreePath: "/dependency-worktree" }])
    },
    {
      expected: /not-started generation cannot carry a Cleanup obligation/u,
      name: "Cleanup obligation before a generation starts",
      state: sessionState(
        [{ cleanupCommand: "cleanup", cleanupObligated: true, materializationStatus: "pending" }],
        { generation: { number: 0, status: "not-started" } }
      )
    },
    {
      expected: /retained Spawn source policy requires Session-branch graph source/u,
      name: "default-branch Spawn policy without Session-branch graph source",
      state: sessionState([{ pinnedRef: PINNED_REF }], { spawnSource: "default-branch" })
    },
    {
      expected: /retained Spawn source policy requires Session-branch graph source/u,
      name: "session-branch Spawn policy without Session-branch graph source",
      state: sessionState([{}], { spawnSource: "session-branch" })
    },
    {
      expected: /pending dirty carry requires current-HEAD Spawn with copyDirty enabled/u,
      name: "pending dirty carry for default-branch Spawn",
      state: sessionState([{ ...PENDING, dirtyCarryStatus: "pending", pinnedRef: PINNED_REF }], {
        ...INCOMPLETE,
        graphSource: "session-branch",
        spawnSource: "default-branch"
      })
    },
    {
      expected: /pending dirty carry requires current-HEAD Spawn with copyDirty enabled/u,
      name: "pending dirty carry when current-head Spawn disables dirty carry",
      state: sessionState([{ ...PENDING, dirtyCarryStatus: "pending" }], {
        ...INCOMPLETE,
        copyDirty: false
      })
    },
    {
      expected: /blockedBy must identify another recorded repo/u,
      name: "a repo blocked by itself",
      state: sessionState([{ blockedBy: "/repo", materializationStatus: "blocked" }], INCOMPLETE)
    },
    {
      expected: /blockedBy must identify another recorded repo/u,
      name: "a repo blocked by an absent dependency",
      state: sessionState([{ blockedBy: "/missing", materializationStatus: "blocked" }], INCOMPLETE)
    },
    {
      expected: /cannot contain duplicate Source checkouts/u,
      name: "normalized duplicate Source checkout records",
      state: sessionState([{}, { sourceRoot: "/repo/.", worktreePath: "/other-worktree" }])
    },
    {
      expected: /cannot contain duplicate Session worktrees/u,
      name: "normalized duplicate Session worktree records",
      state: sessionState([{ sourceRoot: "/dependency" }, { worktreePath: "/worktree/." }])
    },
    {
      expected: /Root repo must follow its dependencies in materialization order/u,
      name: "the Root repo before its dependencies",
      state: sessionState([
        { worktreePath: "/root-worktree" },
        { sourceRoot: "/dependency", worktreePath: "/dependency-worktree" }
      ])
    },
    {
      expected: /must be an immutable Git object ID/u,
      name: "a symbolic default-branch pin",
      state: sessionState([{ pinnedRef: "refs/heads/main" }], { spawnSource: "default-branch" })
    },
    {
      expected: /Session state must include its Root repo/u,
      name: "an aliased Root identity",
      state: sessionState([{}], { rootSourceRoot: "/repo/." })
    },
    {
      expected:
        /repos\[0\]\.assignedPorts\[0\]\.key: must be an uppercase env name ending in _PORT/u,
      name: "an invalid assigned Port key",
      state: sessionState([{ assignedPorts: [{ key: "api-port", value: 10_000 }] }])
    },
    {
      expected: /repos\[0\]\.diffBaseRef: /u,
      name: "an explicitly empty Diff base",
      state: sessionState([{ diffBaseRef: "" }])
    },
    {
      expected: /Unrecognized key: "typo"/u,
      name: "an unknown key",
      state: { ...sessionState([{}]), typo: true }
    },
    {
      expected: /repos: Invalid input/u,
      name: "repos that are not a list",
      state: { ...sessionState([{}]), repos: "wrong" }
    }
  ])("rejects $name in loadSessionState", ({ expected, state }) => {
    const home = path.join(makeTempDir("session-state-store-lifecycle-invariant"), "home");
    const filePath = getSessionStateFilePath(home, state.rootSourceRoot, state.session);
    write(path.dirname(filePath), path.basename(filePath), JSON.stringify(state));

    const message = captureThrowMessage(() => {
      loadSessionState(home, state.rootSourceRoot, state.session);
    });

    expect(message).toContain(`Invalid ${filePath}:`);
    // Pin the named invariant: several of these states also trip a second, incidental rule,
    // so matching only /Invalid/ would not prove the intended one fired.
    expect(message).toMatch(expected);
  });

  it("recognizes escaped worktree paths in corrupt YAML during targeted state checks", () => {
    const sandbox = makeTempDir("session-state-store-escaped-corrupt-session");
    const home = path.join(sandbox, "home");
    const worktreePath = String.raw`C:\worktrees\banana`;
    write(
      home,
      "sessions/corrupt.yml",
      `version: 3
rootSourceRoot: root
session: banana
repos:
  - worktreePath: ${JSON.stringify(worktreePath)}
    duplicate: first
    duplicate: second
`
    );

    expect(listSessionStatesRelevantToWorktrees(home, [`${worktreePath}-other`])).toStrictEqual([]);
    expect(() => listSessionStatesRelevantToWorktrees(home, [worktreePath])).toThrow(
      /corrupt\.yml/u
    );
  });

  it.each([
    {
      contents: (sourceRoot: string) =>
        `version: 1
sourceRoot: ${sourceRoot}
blockStart: 10000
size: wrong
`,
      expected: /Invalid .*repo-reservations.*size/su,
      name: "malformed values"
    },
    {
      contents: (sourceRoot: string) =>
        `version: 1
sourceRoot: ${sourceRoot}
blockStart: 10000
size: 1000
typo: true
`,
      expected: /typo/u,
      name: "unknown keys"
    },
    {
      contents: (sourceRoot: string) =>
        `version: 2
sourceRoot: ${sourceRoot}
blockStart: 10000
size: 1000
`,
      expected: /version/u,
      name: "unknown future versions"
    }
  ])("rejects $name in getOrCreateReservation", ({ contents, expected }) => {
    const sandbox = makeTempDir("session-state-store-invalid-reservation");
    const home = path.join(sandbox, "home");
    const sourceRoot = path.join(sandbox, "root");
    getOrCreateReservation(home, sourceRoot, 1);
    const reservationDirectory = path.join(home, "repo-reservations");
    const [reservationName] = readdirSync(reservationDirectory);

    if (reservationName === undefined) {
      throw new Error("expected a reservation file");
    }

    write(reservationDirectory, reservationName, contents(sourceRoot));

    expect(() => getOrCreateReservation(home, sourceRoot, 1)).toThrow(expected);
  });

  it("skips occupied and baseline ports inside the reserved block in allocateLocalPorts", () => {
    const sandbox = makeTempDir("session-state-store-taken");
    const repoConfig = makeRepoConfig(path.join(sandbox, "root"), ["API_PORT"]);
    const listen = () => Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    using first = listen();
    using second = listen();

    const [occupied, fallback] =
      first.port < second.port ? ([first, second] as const) : ([second, first] as const);

    const start = occupied.port;
    const end = fallback.port;

    // Only these two ports are known to be available. Exclude any gap between them.
    const baselinePorts = new Set(Array.from({ length: end - start - 1 }, (_, i) => start + i + 1));

    const options = {
      baselinePorts,
      existingRepoState: undefined,
      repoConfig,
      reservation: makeReservation(repoConfig.sourceRoot, start, end - start + 1),
      rootSourceRoot: repoConfig.sourceRoot,
      session: "swing",
      store: new SessionStateStore(path.join(sandbox, "home"))
    };

    fallback.stop(true);
    expect(allocateLocalPorts(options).get("API_PORT")).toBe(end);

    occupied.stop(true);
    expect(allocateLocalPorts(options).get("API_PORT")).toBe(start);
    baselinePorts.add(start);
    expect(allocateLocalPorts(options).get("API_PORT")).toBe(end);
  });

  it("allocates the lowest available ports in key order across retained sessions", () => {
    const sandbox = makeTempDir("session-state-store-capacity");
    const home = path.join(sandbox, "home");
    const sourceRoot = path.join(sandbox, "root");
    const repoConfig = makeRepoConfig(sourceRoot, ["API_PORT"]);
    const reservation = getOrCreateReservation(home, sourceRoot, repoConfig.localPortOrder.length);

    expect(reservation).toMatchObject({ blockStart: 10_000, size: 1000 });
    expect(() => getOrCreateReservation(home, sourceRoot, 1001)).toThrow(
      /its Port reservation only has room for 1000/u
    );

    const store = new SessionStateStore(home);

    using availability = vi.spyOn(runtime, "isPortAvailable");
    availability.mockReturnValue(true);

    const firstSession = allocateLocalPorts({
      baselinePorts: new Set(),
      existingRepoState: undefined,
      repoConfig,
      reservation,
      rootSourceRoot: sourceRoot,
      session: "one",
      store
    });

    store.checkpoint({
      generation: { number: 1, status: "complete" },
      repos: [
        {
          assignedPorts: [{ key: "API_PORT", value: firstSession.get("API_PORT") ?? -1 }],
          cleanupObligated: false,
          materializationStatus: "materialized",
          preparationStatus: "prepared",
          sourceRoot,
          worktreePath: path.join(sandbox, "one")
        }
      ],
      rootSourceRoot: sourceRoot,
      session: "one",
      version: 3
    });

    const secondSession = allocateLocalPorts({
      baselinePorts: new Set(),
      existingRepoState: undefined,
      repoConfig: makeRepoConfig(sourceRoot, ["API_PORT", "DB_PORT"]),
      reservation,
      rootSourceRoot: sourceRoot,
      session: "two",
      store
    });

    expect(firstSession.get("API_PORT")).toBe(10_000);
    expect(secondSession.get("API_PORT")).toBe(10_001);
    expect(secondSession.get("DB_PORT")).toBe(10_002);
  });
});

function sessionState(
  repos: Partial<SessionRepoState>[],
  overrides: Partial<SessionState> = {}
): SessionState {
  return {
    ...completeSessionState({
      repos: repos.map((repo) =>
        materializedRepoState({ sourceRoot: "/repo", worktreePath: "/worktree", ...repo })
      ),
      rootSourceRoot: "/repo",
      session: "invalid"
    }),
    ...overrides
  };
}

function makeRepoConfig(sourceRoot: string, localPortOrder: string[]): RepoConfig {
  return {
    appsInOrder: [],
    configPath: path.join(sourceRoot, "monke.yml"),
    externalInOrder: [],
    externalMappingsInOrder: [],
    localPortOrder,
    resourceCommandsInOrder: [],
    resourceValuesInOrder: [],
    seedPaths: [],
    sourceRoot
  };
}

function makeReservation(sourceRoot: string, blockStart: number, size: number): RepoReservation {
  return {
    blockStart,
    size,
    sourceRoot,
    version: 1
  };
}
