// Apply the test's platform override before importing modules that read process.platform.
const platform = process.env.MONKE_TEST_PLATFORM;

if (platform !== undefined) {
  Object.defineProperty(process, "platform", { value: platform });
}

const [{ runCliAsync }, { createRuntime }] = await Promise.all([
  import("../src/index.ts"),
  import("../src/runtime.ts")
]);

// Only these short-lived workers inject crashes, after the real store commits.
// Match the first persisted snapshot with the requested state.
const interrupt = process.env.MONKE_TEST_INTERRUPT_CHECKPOINT;

if (interrupt) {
  const { existsSync } = await import("node:fs");
  const { SessionStateStore } = await import("../src/session-state-store.ts");

  const { CheckoutResourceStore, resourceOwner } =
    await import("../src/checkout-resource-store.ts");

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

try {
  await runCliAsync(Bun.argv.slice(2), createRuntime());
} catch (cause) {
  process.stderr.write(cause instanceof Error ? cause.message : "Monke command failed");
  process.exitCode = 1;
}
