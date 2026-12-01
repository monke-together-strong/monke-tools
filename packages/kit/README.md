# `@monke-together-strong/kit`

Zero-dependency, tree-shakeable ESM utilities for disposable temporary directories, managed child process trees, and per-run test cleanup. The package supports macOS and Linux only.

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

Spawns a child process in its own process group and stops the whole group on disposal, escalating from `SIGTERM` to `SIGKILL`. Stopping is asynchronous, so bind the handle with `await using`. Passing `ownerPipe: true` attaches an owner-death pipe on FD 3 and sets `MONKE_OWNER_PIPE_FD`, so `watchOwnerPipe()` reads FD 3 only when an owner attached a pipe.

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

Wrap test commands with `mts-test-run` so `TMPDIR` and `MONKE_TEST_RUN_DIR` point at a per-run directory before the test runner starts. Bun requires this because `Bun.spawn` without `env` ignores later changes to `process.env.TMPDIR`.

```json
{
  "scripts": {
    "test": "mts-test-run -- vitest run"
  }
}
```

Put `mts-test-run` inside each package's task script instead of around `turbo run`. Turbo's strict environment mode drops `TMPDIR` and `MONKE_TEST_RUN_DIR` from the tasks it starts.

A process belongs to a run when its environment points at the run directory, or when it is left in the command's process group. When the command finishes, `mts-test-run` cleans up the run:

1. It stops every process that still belongs to the run, escalating from `SIGTERM` to `SIGKILL`.
2. It deletes the run directory.
3. It exits with status `1` if the command exited `0` but a process had to be stopped. Pass `--allow-leaked-processes` to warn instead.

The same cleanup runs when `mts-test-run` itself dies, including from `SIGKILL`. A small `sh` process started with the run holds a pipe from `mts-test-run`. When the pipe closes before `mts-test-run` reports that it cleaned up, that process waits for `mts-test-run` to exit and then cleans up in its place.

On startup, `mts-test-run` also cleans up run directories under the same parent whose owner is no longer running. This covers a run whose `sh` process died with it, such as after a reboot.

When stdin is not a terminal, `mts-test-run` runs the command in its own process group. This lets it stop processes whose environment `ps` cannot read, such as Apple system binaries. Interactive runs stay in the terminal's foreground group so watch modes can read keys. On macOS, `mts-test-run` still cannot see an Apple system binary, such as `sleep`, that was spawned `detached` into a process group of its own. `@monke-together-strong/oxc-config` rejects detached spawns in tests.

For setup outside `mts-test-run`, such as Playwright `globalSetup` or a Vitest config, call `provisionRunTempDir()`. Without `baseDir`, calling it inside a run that `mts-test-run` provisioned adopts that run's directory and its `cleanup()` does nothing, so worker processes never delete the shared directory. Otherwise it creates a run this process owns. An owned run is cleaned up by `cleanup()`, by `await using`, or when the process exits for any reason.
