# `@monke-together-strong/kit`

Zero-dependency, tree-shakeable ESM utilities for disposable temporary directories, managed child process trees, and per-run test cleanup.

## Install

```sh
bun add -D @monke-together-strong/kit
```

Or add as a regular dependency when using `@monke-together-strong/kit/temp` or `@monke-together-strong/kit/process` in production code.

> **TypeScript note:** If your `tsconfig.json` targets earlier than `ES2025`, include `"ESNext.Disposable"` in `compilerOptions.lib` so `using` and `await using` type-check cleanly.

## Subpaths

### `@monke-together-strong/kit/temp`

Disposable temporary directories that resolve symlinks by default and relax read-only permissions (such as `.git/objects`) before removing.

```ts
import { createTempDir, createTempDirSync } from "@monke-together-strong/kit/temp";

await using dir = await createTempDir("my-fixture");
// dir.path is removed automatically even if the test throws.

using syncDir = createTempDirSync("my-sync-fixture");
```

### `@monke-together-strong/kit/process`

Process-group-isolated child processes on POSIX (`detached: true` without `unref()`) with bounded `SIGTERM -> SIGKILL` teardown and an optional FD 3 owner-death pipe.

```ts
import { spawnManagedProcess, watchOwnerPipe } from "@monke-together-strong/kit/process";

await using server = spawnManagedProcess("node", ["server.mjs"], {
  ownerPipe: true
});
```

Inside a helper or fake daemon that must die immediately even if the parent is `SIGKILL`ed:

```ts
import { watchOwnerPipe } from "@monke-together-strong/kit/process";

const stopWatching = watchOwnerPipe();
```

### `@monke-together-strong/kit/testing/run-temp-dir` and `mts-test-run`

Wrap test commands with `mts-test-run` so `TMPDIR`, `MONKE_TEST_RUN_DIR`, and `MONKE_TEST_RUN_TOKEN` are set **before** the test runner starts (required on Bun, where native `Bun.spawn` ignores in-process `process.env.TMPDIR` mutations when `env` is omitted).

```json
{
  "scripts": {
    "test": "mts-test-run -- vitest run"
  }
}
```

When a test command finishes (or receives `SIGINT`/`SIGTERM`), `mts-test-run`:

1. Scans for surviving processes targeting the run's `TMPDIR`, `MONKE_TEST_RUN_DIR`, or `MONKE_TEST_RUN_TOKEN` (using `/proc` on Linux and `ps -u <uid> -E -ww` on macOS).
2. Terminates leaked processes (`SIGTERM -> SIGKILL`) and deletes the run directory.
3. Exits non-zero (`1`) if any leaked processes had to be reaped (pass `--allow-leaked-processes` to warn instead).

For programmatic setup (for example Playwright `globalSetup`), call `provisionRunTempDir()`. When `MONKE_TEST_RUN_DIR` is already inherited from `mts-test-run`, `provisionRunTempDir()` returns a non-owning no-op handle so worker processes never delete the shared run directory.
