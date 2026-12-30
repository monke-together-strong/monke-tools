import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { MaterializationLock } from "../src/materialization-lock.ts";
import { acquireCheckoutResourceLock } from "../src/runtime.ts";
import { runSessionMaterialization } from "../src/session-materialization.ts";
import { loadSessionState, SessionStateStore } from "../src/session-state-store.ts";
import { makeTempDir, materializedRepoState } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

function createFixture() {
  const home = makeTempDir("materialization-lock");
  const lockPath = path.join(home, "lock");
  const stderr: string[] = [];

  return {
    home,
    isHeld: () => existsSync(lockPath),
    lockPath,
    runtime: createTestRuntime({
      cwd: home,
      onStderr: (text) => {
        stderr.push(text);
      }
    }),
    stderr,
    takeAsOtherCommand: () => {
      writeFileSync(lockPath, JSON.stringify({ acquiredAt: Date.now(), pid: process.ppid }));
    }
  };
}

describe("materialization lock", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("frees the global lock only while every running task is outside it", async () => {
    const { home, isHeld, runtime } = createFixture();
    const inside = Promise.withResolvers<true>();
    const outside = Promise.withResolvers<true>();

    await MaterializationLock.use(runtime, home, "brief", async (lock) => {
      const bootstrapping = lock.hold(async () => {
        await lock.releaseDuring(async () => {
          await outside.promise;
        });

        return isHeld();
      });

      const recording = lock.hold(async () => {
        await inside.promise;

        return isHeld();
      });

      expect(isHeld()).toBe(true);
      inside.resolve(true);
      await expect(recording).resolves.toBe(true);
      expect(isHeld()).toBe(false);
      expect(() => {
        lock.assertHeld();
      }).toThrow(/needs the global lock/u);
      outside.resolve(true);
      await expect(bootstrapping).resolves.toBe(true);
      expect(isHeld()).toBe(true);
    });

    expect(isHeld()).toBe(false);
  });

  it("stays held during a bootstrap until every worktree of the Session is prepared", async () => {
    const { home, isHeld, runtime } = createFixture();
    const otherPrepared = Promise.withResolvers<true>();
    const heldWhilePreparing = vi.fn<(held: boolean) => void>();

    const repoState = (name: string) =>
      materializedRepoState({
        materializationStatus: "pending",
        preparationStatus: "pending",
        sourceRoot: path.join(home, name),
        worktreePath: path.join(home, "worktrees", name)
      });

    const bootstrapping = repoState("bootstrapping");
    const preparing = repoState("preparing");

    await MaterializationLock.use(runtime, home, "brief", (lock) =>
      runSessionMaterialization({
        lock,
        nodes: [
          {
            dependencyRoots: [],
            initialState: bootstrapping,
            async materialize({ repoState: current }) {
              await lock.releaseDuring(async () => {
                heldWhilePreparing(isHeld());
                otherPrepared.resolve(true);
                await expect.poll(isHeld).toBe(false);
              });

              return current(bootstrapping.sourceRoot);
            },
            prepare: async (state) => ({ state, warnings: [] }),
            sourceRoot: bootstrapping.sourceRoot
          },
          {
            dependencyRoots: [],
            initialState: preparing,
            materialize: async ({ repoState: current }) => current(preparing.sourceRoot),
            async prepare(state) {
              await otherPrepared.promise;

              return { state, warnings: [] };
            },
            sourceRoot: preparing.sourceRoot
          }
        ],
        retryCommand: "mt spawn held",
        rootSourceRoot: preparing.sourceRoot,
        state: {
          generation: { number: 0, status: "not-started" },
          repos: [bootstrapping, preparing],
          rootSourceRoot: preparing.sourceRoot,
          session: "held",
          version: 3
        },
        store: new SessionStateStore(home)
      })
    );

    expect(heldWhilePreparing).toHaveBeenCalledExactlyOnceWith(true);
  });

  it.each([
    { name: "keeps resource commands off a finished dependency while a retry bootstraps" },
    {
      name: "keeps the global lock when a finished dependency is running a command",
      running: true
    }
  ])("$name", async ({ running = false }) => {
    const { home, isHeld, runtime } = createFixture();

    const dependency = materializedRepoState({
      sourceRoot: path.join(home, "dependency"),
      worktreePath: path.join(home, "worktrees", "dependency")
    });

    const root = materializedRepoState({
      materializationStatus: "failed",
      sourceRoot: path.join(home, "root"),
      worktreePath: path.join(home, "worktrees", "root")
    });

    const useDependency = () => acquireCheckoutResourceLock(home, dependency.worktreePath);
    const stopCommand = running ? useDependency() : undefined;
    const store = new SessionStateStore(home);

    const node = {
      prepare: async (state: typeof root) => ({ state, warnings: [] })
    };

    await MaterializationLock.use(runtime, home, "brief", (lock) =>
      runSessionMaterialization({
        lock,
        nodes: [
          {
            ...node,
            dependencyRoots: [],
            initialState: dependency,
            materialize: async ({ repoState }) => repoState(dependency.sourceRoot),
            sourceRoot: dependency.sourceRoot
          },
          {
            ...node,
            dependencyRoots: [dependency.sourceRoot],
            initialState: root,
            async materialize({ repoState }) {
              await lock.releaseDuring(async () => {
                expect(useDependency).toThrow(/in use/u);
                // Once that command ends, only the global lock keeps `mt resources release` away.
                stopCommand?.();
                expect(isHeld()).toBe(running);
              });

              return repoState(root.sourceRoot);
            },
            sourceRoot: root.sourceRoot
          }
        ],
        retryCommand: "mt spawn held",
        rootSourceRoot: root.sourceRoot,
        state: {
          generation: { number: 1, status: "incomplete" },
          repos: [dependency, root],
          rootSourceRoot: root.sourceRoot,
          session: "held",
          version: 3
        },
        store
      })
    );

    expect(loadSessionState(home, root.sourceRoot, "held").generation.status).toBe("complete");
    useDependency()();
  });

  it("records nothing once another command holds the lock", async () => {
    const { home, runtime, takeAsOtherCommand } = createFixture();

    const repo = materializedRepoState({
      materializationStatus: "pending",
      preparationStatus: "pending",
      sourceRoot: path.join(home, "root"),
      worktreePath: path.join(home, "worktrees", "root")
    });

    await expect(
      MaterializationLock.use(runtime, home, "brief", (lock) =>
        runSessionMaterialization({
          lock,
          nodes: [
            {
              dependencyRoots: [],
              initialState: repo,
              async materialize({ checkpoint, repoState }) {
                const existingState = repoState(repo.sourceRoot);
                takeAsOtherCommand();
                checkpoint({ ...existingState, cleanupObligated: true });

                return existingState;
              },
              prepare: async (state) => ({ state, warnings: [] }),
              sourceRoot: repo.sourceRoot
            }
          ],
          retryCommand: "mt spawn held",
          rootSourceRoot: repo.sourceRoot,
          state: {
            generation: { number: 0, status: "not-started" },
            repos: [repo],
            rootSourceRoot: repo.sourceRoot,
            session: "held",
            version: 3
          },
          store: new SessionStateStore(home)
        })
      )
    ).rejects.toThrow(/lock ownership lost/u);

    expect(loadSessionState(home, repo.sourceRoot, "held").repos).toMatchObject([
      { cleanupObligated: false, materializationStatus: "pending", preparationStatus: "prepared" }
    ]);
  });

  it("waits past the usual limit for the lock to come back, and says so", async () => {
    const { home, lockPath, runtime, stderr, takeAsOtherCommand } = createFixture();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] }).setTimerTickMode(
      "nextTimerAsync"
    );

    await MaterializationLock.use(runtime, home, "brief", async (lock) => {
      const regained = vi.fn<() => void>();
      lock.onRegained = regained;

      await lock.hold(async () => {
        await lock.releaseDuring(async () => {
          takeAsOtherCommand();
          setTimeout(() => {
            rmSync(lockPath);
          }, 60_000);
        });
        expect(regained).toHaveBeenCalledOnce();
        lock.assertHeld();
      });
    });

    expect(stderr.join("")).toContain(`Waiting for another mt command to release ${lockPath}`);
  });

  it("stops every task when the lock does not come back", async () => {
    const { home, isHeld, runtime, takeAsOtherCommand } = createFixture();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] }).setTimerTickMode(
      "nextTimerAsync"
    );

    await MaterializationLock.use(runtime, home, "brief", async (lock) => {
      await expect(
        lock.hold(async () => {
          await lock.releaseDuring(async () => {
            takeAsOtherCommand();
          });
        })
      ).rejects.toThrow(/Timed out waiting for lock/u);

      const task = vi.fn<() => void>();
      await expect(lock.hold(task)).rejects.toThrow(/Timed out waiting for lock/u);
      expect(task).not.toHaveBeenCalled();
      expect(() => {
        lock.assertHeld();
      }).toThrow(/Timed out waiting for lock/u);
    });

    expect(isHeld()).toBe(true);
  });
});
