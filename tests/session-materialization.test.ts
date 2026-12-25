import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { MaterializationLock } from "../src/materialization-lock.ts";
import { runSessionMaterialization } from "../src/session-materialization.ts";
import type { SessionMaterializationNode } from "../src/session-materialization.ts";
import { SessionStateStore } from "../src/session-state-store.ts";
import type { SessionState } from "../src/types.ts";
import { makeTempDir, materializedRepoState } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

/** Saves until `failing` is set, as when the disk fills up during a Spawn. */
class FailingStore extends SessionStateStore {
  failing = false;

  override checkpoint(state: SessionState) {
    if (this.failing) {
      throw new Error("No space left on device");
    }

    super.checkpoint(state);
  }
}

describe("Session materialization", () => {
  // The caller releases the global lock when this returns. A repo that still runs then could choose a
  // port that another Session has just taken.
  it.each(["prepare", "materialize"] as const)(
    "lets the other repos finish when saving fails while a repo runs %s",
    async (step) => {
      const home = makeTempDir("session-materialization");
      const store = new FailingStore(home);
      const otherRuns = Promise.withResolvers<true>();
      const failed = Promise.withResolvers<true>();
      let otherFinished = false;

      const repos = ["unsaved", "other"].map((name) =>
        materializedRepoState({
          materializationStatus: "pending",
          preparationStatus: "pending",
          sourceRoot: path.join(home, name),
          worktreePath: path.join(home, "worktrees", name)
        })
      );

      const nodes = repos.map((repo, index): SessionMaterializationNode => {
        const run = async () => {
          if (index === 0) {
            await otherRuns.promise;
            store.failing = true;
            setTimeout(() => {
              store.failing = false;
              failed.resolve(true);
            }, 50);

            throw new Error("Disk full");
          }

          otherRuns.resolve(true);
          await failed.promise;
          otherFinished = true;
        };

        return {
          // A dependent rejects with its dependency, even while its own worktree is still being created.
          dependencyRoots: step === "prepare" && index === 1 ? [path.join(home, "unsaved")] : [],
          initialState: repo,
          async materialize({ repoState }) {
            if (step === "materialize") {
              await run();
            }

            return repoState(repo.sourceRoot);
          },
          async prepare(state) {
            if (step === "prepare") {
              await run();
            }

            return { state, warnings: [] };
          },
          sourceRoot: repo.sourceRoot
        };
      });

      await expect(
        MaterializationLock.use(createTestRuntime({ cwd: home }), home, "brief", (lock) =>
          runSessionMaterialization({
            lock,
            nodes,
            retryCommand: "mt spawn full",
            rootSourceRoot: path.join(home, "other"),
            state: {
              generation: { number: 0, status: "not-started" },
              repos,
              rootSourceRoot: path.join(home, "other"),
              session: "full",
              version: 3
            },
            store
          })
        )
      ).rejects.toThrow("No space left on device");

      expect(otherFinished).toBe(true);
    }
  );
});
