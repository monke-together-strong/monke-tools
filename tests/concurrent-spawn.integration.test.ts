import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { CheckoutResourceStore, resourceOwner } from "../src/checkout-resource-store.ts";
import { acquireCheckoutResourceLock, withGlobalLock } from "../src/runtime.ts";
import {
  getSessionStateFilePath,
  listSessionStates,
  loadSessionState,
  saveSessionState
} from "../src/session-state-store.ts";
import { fixture } from "./global-cleanup-fixtures.ts";
import {
  createRepo,
  makeTempDir,
  runMonke,
  runMonkeCapturingFailure,
  spawnMonkeWorker,
  write
} from "./helpers.ts";

const PROCESS_TEST_TIMEOUT_MS = 40_000;

/**
 * Only a Spawn with HOLD set stops here, until `finish` exists. The dependency runs it, so the Root
 * repo still has to allocate its port afterwards.
 */
const HELD_BOOTSTRAP = `bootstrapCommand: 'if [ -n "$HOLD" ]; then touch "$HOLD/started"; while [ ! -e "$HOLD/finish" ]; do sleep 0.05; done; fi'\n`;

function app(portKey: string) {
  return `apps:\n  web:\n    path: .\n    envFile: .env.local\n    mappings:\n      - port: ${portKey}\n        env: PORT\n`;
}

function createHeldSpawn(name: string) {
  const sandbox = makeTempDir(name);
  const home = path.join(sandbox, "home");
  const dep = path.join(sandbox, "dep");
  const files = { ".env.local": "PORT=3000\nDEP_PORT=3001\n", ".gitignore": ".env\n.env.local\n" };

  createRepo(dep, {
    ...files,
    "monke.yml": `${app("DEP_PORT")}${HELD_BOOTSTRAP}resources:\n  commands:\n    count:\n      run: count.ts\n      outputs: [OTHERS]\n`,
    // Report how many other checkouts hold this resource.
    "count.ts":
      "export const acquire = ({ previous }) => ({ OTHERS: String(previous.OTHERS.length) });\n"
  });

  const root = createRepo(path.join(sandbox, "root"), {
    ...files,
    "monke.yml": `${app("ROOT_PORT")}bootstrapCommand: "true"\nexternal:\n  dep:\n    path: ../dep\n    pathEnv: DEP_PATH\n    mappings:\n      - app: web\n        port: DEP_PORT\n        env: DEP_PORT\n`
  });

  return {
    dep,
    finish: () => {
      write(sandbox, "finish", "");
    },
    home,
    root,
    start: (...args: string[]) =>
      spawnMonkeWorker({ args, cwd: root, extraEnv: { HOLD: sandbox }, monkeHome: home }),
    started: () => existsSync(path.join(sandbox, "started"))
  };
}

describe("commands during another Session's Spawn", () => {
  it(
    "runs them during a bootstrap command, with distinct ports, and keeps them off that Session",
    { timeout: PROCESS_TEST_TIMEOUT_MS },
    async () => {
      const { finish, home, root, start, started } = createHeldSpawn("spawn-held-bootstrap");
      const invoke = (...args: string[]) => runMonke({ args, cwd: root, monkeHome: home });
      const spawning = start("spawn", "held");

      try {
        await expect.poll(started, { timeout: 20_000 }).toBe(true);
        const statePath = getSessionStateFilePath(home, root, "held");

        const refused = (...args: string[]) =>
          runMonkeCapturingFailure({ args, cwd: root, monkeHome: home }).stderr;

        // Chop waits for the global lock, so the Session state has settled once it is refused.
        expect(refused("chop", "held", "--force")).toMatch(/in use/u);
        const before = readFileSync(statePath, "utf-8");
        expect(refused("spawn", "held")).toMatch(/in use/u);
        expect(readFileSync(statePath, "utf-8")).toBe(before);

        // Its commits and edits can be temporary until the bootstrap command finishes.
        const worktree = path.join(home, "worktrees", "root", "held");
        expect(
          runMonkeCapturingFailure({ args: ["spawn", "copy"], cwd: worktree, monkeHome: home })
            .stderr
        ).toMatch(/Session held is still being materialized/u);
        expect(refused("spawn", "copy", "--from", "held~0")).toMatch(
          /Session held is still being materialized/u
        );

        invoke("spawn", "other");
        invoke("chop", "other", "--force");
        invoke("spawn", "another");
      } finally {
        finish();
        await spawning.exited;
      }

      expect(spawning.exitCode).toBe(0);
      const states = listSessionStates(home);
      expect(states.map((state) => state.generation.status)).toStrictEqual([
        "complete",
        "complete"
      ]);

      const ports = states.flatMap((state) =>
        state.repos.flatMap((repo) => repo.assignedPorts.map((port) => port.value))
      );

      expect(ports).toHaveLength(4);
      expect(new Set(ports).size).toBe(4);
      invoke("chop", "held");
    }
  );

  it(
    "uses what other commands recorded during the bootstrap command",
    { timeout: PROCESS_TEST_TIMEOUT_MS },
    async () => {
      const { dep, finish, home, root, start, started } = createHeldSpawn("spawn-held-recorded");

      const resources = new CheckoutResourceStore(home);
      const old = resourceOwner(dep, path.join(home, "worktrees", "dep", "old"), "old");
      resources.save({
        ...resources.get(old),
        resourceCommandOutputs: [{ name: "count", outputs: [{ env: "OTHERS", value: "old" }] }]
      });
      const spawning = start("spawn", "held");

      try {
        await expect.poll(started, { timeout: 20_000 }).toBe(true);
        withGlobalLock(home, () => {
          const state = loadSessionState(home, root, "held");
          saveSessionState(home, {
            ...state,
            repos: state.repos.map((repo) => ({ ...repo, diffBaseRef: "refs/heads/chosen" }))
          });
          resources.remove(old);
        });
      } finally {
        finish();
        await spawning.exited;
      }

      const state = loadSessionState(home, root, "held");
      expect(state.generation.status).toBe("complete");
      expect(state.repos.map((repo) => repo.diffBaseRef)).toStrictEqual([
        "refs/heads/chosen",
        "refs/heads/chosen"
      ]);
      const worktree = path.join(home, "worktrees", "dep", "held");
      expect(resources.get(resourceOwner(dep, worktree)).resourceCommandOutputs).toMatchObject([
        { outputs: [{ env: "OTHERS", value: "0" }] }
      ]);
    }
  );

  it(
    "spawns from a Session checkout that is only running a command",
    { timeout: PROCESS_TEST_TIMEOUT_MS },
    () => {
      const { home, root } = createHeldSpawn("spawn-from-running");
      runMonke({ args: ["spawn", "server"], cwd: root, monkeHome: home });
      const worktree = path.join(home, "worktrees", "root", "server");
      write(worktree, "notes.txt", "carried\n");
      const stopCommand = acquireCheckoutResourceLock(home, worktree);

      try {
        runMonke({ args: ["spawn", "copy"], cwd: worktree, monkeHome: home });
      } finally {
        stopCommand();
      }

      expect(readFileSync(path.join(home, "worktrees", "root", "copy", "notes.txt"), "utf-8")).toBe(
        "carried\n"
      );
    }
  );

  it(
    "keeps an eligible Session whose checkout is locked and cleans the others",
    { timeout: PROCESS_TEST_TIMEOUT_MS },
    async () => {
      const f = fixture();
      const busy = f.addSession("feature/busy");
      f.addSession("feature/idle");
      const [member] = busy.repos;

      if (!member) {
        throw new Error("Missing busy Session member");
      }

      const unlock = acquireCheckoutResourceLock(f.home, member.worktreePath);

      try {
        const { report } = await f.run();
        const outcomes = report.sessions.map((row) => [row.session, row.execution.outcome]);
        expect(Object.fromEntries(outcomes)).toStrictEqual({
          "feature/busy": "skipped",
          "feature/idle": "cleaned"
        });
        expect(report.globalFailure).toBeNull();
        expect(
          report.sessions.find((row) => row.session === "feature/busy")?.execution.message
        ).toMatch(/in use/u);
      } finally {
        unlock();
      }

      expect(busy.repos.map((repo) => existsSync(repo.worktreePath))).toStrictEqual([true, true]);
    }
  );
});
