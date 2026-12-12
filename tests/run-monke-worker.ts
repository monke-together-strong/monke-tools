// Apply the test's platform override before importing modules that read process.platform.
const platform = process.env.MONKE_TEST_PLATFORM;

if (platform !== undefined) {
  Object.defineProperty(process, "platform", { value: platform });
}

const [{ runCliAsync }, { createRuntime }] = await Promise.all([
  import("../src/index.ts"),
  import("../src/runtime.ts")
]);

try {
  await runCliAsync(Bun.argv.slice(2), {
    ...createRuntime(),
    sessionMaterializationBoundary(checkpoint) {
      if (checkpoint === process.env.MONKE_TEST_INTERRUPT_CHECKPOINT) {
        process.kill(process.pid, "SIGKILL");
      }
    }
  });
} catch (cause) {
  process.stderr.write(cause instanceof Error ? cause.message : "Monke command failed");
  process.exitCode = 1;
}
