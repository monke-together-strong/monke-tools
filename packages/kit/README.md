# `@monke-together-strong/kit`

Zero-dependency, tree-shakeable ESM utilities for disposable temporary directories, managed child process trees, and per-run test cleanup.

## Install

```sh
bun add -D @monke-together-strong/kit
```

Or add as a regular dependency when using `@monke-together-strong/kit/temp` or `@monke-together-strong/kit/process` in production code.

> **TypeScript note:** No `ES20xx` lib, including `ES2025`, declares `Disposable` yet. Unless `compilerOptions.lib` includes `ESNext` or your program loads `@types/node`, which references it, add `"ESNext.Disposable"` to `compilerOptions.lib` so `using` and `await using` type-check.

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

Process-group-isolated child processes on POSIX (`detached: true` without `unref()`) with bounded `SIGTERM -> SIGKILL` teardown and an optional FD 3 owner-death pipe. `ownerPipe: true` also sets `MONKE_OWNER_PIPE_FD` in the child's environment, so `watchOwnerPipe()` only reads FD 3 when an owner put a pipe there.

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

The watch never keeps the process alive, so the helper still exits on its own when its work is done. Without an owner pipe, `watchOwnerPipe()` does nothing. Pass `fd` to watch another descriptor, such as `{ fd: 0 }` to exit when the parent closes stdin.

### `@monke-together-strong/kit/testing/run-temp-dir` and `mts-test-run`

Wrap test commands with `mts-test-run` so `TMPDIR`, `MONKE_TEST_RUN_DIR`, and `MONKE_TEST_RUN_TOKEN` are set **before** the test runner starts (required on Bun, where native `Bun.spawn` ignores in-process `process.env.TMPDIR` mutations when `env` is omitted).

```json
{
  "scripts": {
    "test": "mts-test-run -- vitest run"
  }
}
```

Put the wrapper inside each package's task script, not around `turbo run`: Turbo's strict environment mode drops `TMPDIR` and `MONKE_TEST_RUN_*` from the tasks it starts.

When a test command finishes (or receives `SIGINT`/`SIGTERM`), `mts-test-run`:

1. Scans for surviving processes targeting the run's `TMPDIR`, `MONKE_TEST_RUN_DIR`, or `MONKE_TEST_RUN_TOKEN` (using `/proc` on Linux and `ps -u <uid> -E -ww` on macOS). When stdin is not a terminal, the command also runs in its own process group, and anything left in that group is reaped too. This catches processes whose environment `ps` cannot read, such as Apple's system binaries. Interactive runs stay in the terminal's foreground group so watch modes can read keys.
2. Terminates leaked processes (`SIGTERM -> SIGKILL`) and deletes the run directory.
3. Exits non-zero (`1`) if any leaked processes had to be reaped (pass `--allow-leaked-processes` to warn instead).

On macOS it cannot see an Apple system binary, such as `sleep`, that was spawned `detached` into a process group of its own. `@monke-together-strong/oxc-config` rejects detached spawns in tests.

For programmatic setup (for example Playwright `globalSetup`), call `provisionRunTempDir()`. When `MONKE_TEST_RUN_DIR` is already inherited from `mts-test-run`, `provisionRunTempDir()` returns a non-owning no-op handle so worker processes never delete the shared run directory.
