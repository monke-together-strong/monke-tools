# `@monke-together-strong/kit`

Zero-dependency, tree-shakeable ESM utilities for disposable temporary directories, managed child process trees, and per-run test cleanup.

## Install

```sh
bun add -D @monke-together-strong/kit
```

Add it as a regular dependency when using `@monke-together-strong/kit/temp` or `@monke-together-strong/kit/process` in production code.

> **TypeScript.** No `ES20xx` lib, including `ES2025`, declares `Disposable`. Add `"ESNext.Disposable"` to `compilerOptions.lib` so `using` and `await using` type-check, unless `lib` includes `ESNext` or your program loads `@types/node`.

## Subpaths

### `@monke-together-strong/kit/temp`

Creates disposable temporary directories that resolve symlinks by default and relax read-only permissions, such as `.git/objects`, before removal.

```ts
import { createTempDir, createTempDirSync } from "@monke-together-strong/kit/temp";

await using dir = await createTempDir("my-fixture");
// dir.path is removed automatically even if the test throws.

using syncDir = createTempDirSync("my-sync-fixture");
```

### `@monke-together-strong/kit/process`

Spawns a child process in its own process group on POSIX and stops the whole group on disposal, escalating from `SIGTERM` to `SIGKILL`. Passing `ownerPipe: true` attaches an owner-death pipe on FD 3 and sets `MONKE_OWNER_PIPE_FD`, so `watchOwnerPipe()` reads FD 3 only when an owner attached a pipe.

```ts
import { spawnManagedProcess } from "@monke-together-strong/kit/process";

await using server = spawnManagedProcess("node", ["server.mjs"], {
  ownerPipe: true
});
```

Call `watchOwnerPipe()` inside a helper or daemon that must exit when its parent closes the pipe or dies from `SIGKILL`:

```ts
import { watchOwnerPipe } from "@monke-together-strong/kit/process";

const stopWatching = watchOwnerPipe();
```

The watch never keeps the process alive, so the helper still exits on its own when its work is done. Without an owner pipe, `watchOwnerPipe()` does nothing. Pass `fd` to watch another descriptor, such as `{ fd: 0 }` to exit when the parent closes stdin.

### `@monke-together-strong/kit/testing/run-temp-dir` and `mts-test-run`

Wrap test commands with `mts-test-run` so `TMPDIR`, `MONKE_TEST_RUN_DIR`, and `MONKE_TEST_RUN_TOKEN` are set before the test runner starts. Bun requires this because `Bun.spawn` without `env` ignores later changes to `process.env.TMPDIR`.

```json
{
  "scripts": {
    "test": "mts-test-run -- vitest run"
  }
}
```

Put `mts-test-run` inside each package's task script instead of around `turbo run`. Turbo's strict environment mode drops `TMPDIR` and `MONKE_TEST_RUN_*` from the tasks it starts.

When a test command finishes, or when `mts-test-run` receives `SIGINT` or `SIGTERM`, `mts-test-run` performs three steps:

1. Scans for surviving processes whose environment points at the run directory or token, and reaps anything left in the command's process group on non-interactive runs.
2. Terminates leaked processes, escalating from `SIGTERM` to `SIGKILL`, and deletes the run directory.
3. Exits with status `1` if the command exited `0` but leaked processes had to be reaped. Pass `--allow-leaked-processes` to warn instead.

When stdin is not a terminal, `mts-test-run` runs the command in its own process group so it can also reap processes whose environment `ps` cannot read, such as Apple system binaries. Interactive runs stay in the terminal's foreground group so watch modes can read keys. On macOS, `mts-test-run` still cannot see an Apple system binary, such as `sleep`, that was spawned `detached` into a process group of its own. `@monke-together-strong/oxc-config` rejects detached spawns in tests.

For programmatic setup, such as Playwright `globalSetup`, call `provisionRunTempDir()`. When `baseDir` is omitted and `MONKE_TEST_RUN_DIR` is already inherited from `mts-test-run`, `provisionRunTempDir()` returns a non-owning handle whose cleanup is a no-op so worker processes never delete the shared run directory.
