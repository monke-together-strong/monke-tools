import { existsSync } from "node:fs";

import { CheckoutResourceStore, resourceOwner } from "../src/checkout-resource-store.ts";
import { runCliAsync } from "../src/index.ts";
import { createRuntime } from "../src/runtime.ts";
import { SessionStateStore } from "../src/session-state-store.ts";

// Only these short-lived workers inject crashes, after the real store commits.
// Match the first persisted snapshot with the requested state.
const interrupt = process.env.MONKE_TEST_INTERRUPT_CHECKPOINT;

if (interrupt) {
  const commit = SessionStateStore.prototype.checkpoint;

  SessionStateStore.prototype.checkpoint = function checkpoint(state) {
    commit.call(this, state);
    const [repo] = state.repos;

    if (!repo) {
      return;
    }

    const resources = new CheckoutResourceStore(this.home).read(
      resourceOwner(repo.sourceRoot, repo.worktreePath)
    );

    const reached = {
      "cleanup-obligation": repo.cleanupObligated,
      "generation-completion": state.generation.status === "complete",
      "generation-start": !existsSync(repo.worktreePath),
      preparation: repo.preparationStatus === "prepared",
      "repo-progress": Boolean(resources?.resourceValues.length),
      "repo-result": repo.materializationStatus === "materialized",
      "resource-command-output": Boolean(resources?.resourceCommandOutputs.length),
      "worktree-ready": existsSync(repo.worktreePath)
    };

    if (Object.entries(reached).some(([name, ready]) => name === interrupt && ready)) {
      process.kill(process.pid, "SIGKILL");
    }
  };
}

async function main() {
  try {
    await runCliAsync(Bun.argv.slice(2), createRuntime());
  } catch (cause) {
    process.stderr.write(cause instanceof Error ? cause.message : "Monke command failed");
    process.exitCode = 1;
  }
}

export const completion = main();
