# `@monke-together-strong/kit`

Disposable directories, managed child processes, and test cleanup for macOS, Linux, and Windows.

## Install

```sh
bun add -D @monke-together-strong/kit
```

For production use, omit `-D`.

For `using` declarations, add `ESNext.Disposable` to `compilerOptions.lib` unless you include `ESNext` or load `@types/node`.

## Subpaths

### `@monke-together-strong/kit/temp`

Use `dir.path` to access the directory. Both helpers resolve symlinks by default. Disposal relaxes read-only permissions as needed to remove the directory, even after a test failure.

```ts
import { createTempDir, createTempDirSync } from "@monke-together-strong/kit/temp";

await using dir = await createTempDir("my-fixture");
using syncDir = createTempDirSync("my-sync-fixture");
```

### `@monke-together-strong/kit/process`

Disposal signals the child's process group with `SIGTERM`, escalating to `SIGKILL` by default. Descendants that change groups escape those signals. Disposal can finish before every process exits.

Windows has neither signals nor process groups. Disposal there closes the owner pipe, waits for the child to exit, and then ends it with its descendants. Without an owner pipe, it ends them at once. Processes left by a child that already exited are not stopped.

```ts
import { spawnManagedProcess } from "@monke-together-strong/kit/process";

await using server = spawnManagedProcess("node", ["server.mjs"], {
  ownerPipe: true
});
```

`server.exited` reports the direct child's exit, even after an abort. If startup fails before the child gets a PID, the promise resolves with an `error`.

With `ownerPipe: true`, call `watchOwnerPipe()` in `server.mjs` to exit when the parent closes the pipe or dies, even from `SIGKILL`.

```ts
import { watchOwnerPipe } from "@monke-together-strong/kit/process";

const stopWatching = watchOwnerPipe();
```

The watch uses the owner's pipe on FD 3 by default and never keeps the child alive. The first call consumes `MONKE_OWNER_PIPE_FD` even with an explicit descriptor. For another descriptor, supply a socket, FIFO, or Windows pipe, such as `{ fd: 0 }` for piped stdin. Terminals and regular files silently disable the watch.

### `@monke-together-strong/kit/testing/run-temp-dir` and `mts-test-run`

Put `mts-test-run` in each package's test script to set `TMPDIR` and `MONKE_TEST_RUN_DIR` before startup. Turbo's strict mode drops these variables between tasks. Without an explicit `env`, `Bun.spawn` ignores later changes to `process.env.TMPDIR`.

```json
{
  "scripts": {
    "test": "mts-test-run -- vitest run"
  }
}
```

Nested runners share the outer run's directory. Use `--base-dir <dir>` for a separate run.

With nonterminal stdin, each runner checks its command's process group for leaks. The directory owner also checks process environments. Detached Apple system binaries can escape detection on macOS if `ps` cannot read their environment.

Windows hides other processes' environments, so the owner checks its own descendants and its command's. A process whose parent also exited can escape detection. When one process owns several runs at once, the last to finish checks for leftovers. Both `mts-test-run` and `provisionRunTempDir` also set `TEMP` and `TMP`, which `os.tmpdir()` reads on Windows. `mts-test-run` can run `.cmd` scripts such as `vp`.

A detected leak changes a successful command's exit status to `1`. Pass `--allow-leaked-processes` to keep the warning and the command's status. The runner signals detected processes but cannot always confirm exit.

The owner removes the directory. If the owner dies, a reaper can take over. The next `mts-test-run` that starts a new run under the same base directory checks for abandoned runs. `provisionRunTempDir` does not.

### Programmatic setup

```ts
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { provisionRunTempDir } from "@monke-together-strong/kit/testing/run-temp-dir";

await using run = provisionRunTempDir();
await writeFile(join(run.dir, "banana.txt"), "banana");
```

Disposal or `await run.cleanup()` restores the previous environment for an owned run. Inside another run, the handle borrows the outer directory and leaves it intact. Pass `baseDir` to own a separate directory.

### `mts-check-test-scripts`

Run `mts-check-test-scripts` from the workspace root alongside lint. It checks the root `package.json` and packages matched by `workspaces` or by `packages` in `pnpm-workspace.yaml`.

```json
{
  "scripts": {
    "lint": "vp check && mts-check-test-scripts",
    "test": "mts-test-run -- bun test --coverage",
    "ci": "bun run lint && bun run test"
  }
}
```

It reports unwrapped calls to `bun test`, `node --test`, `vitest`, `vp test`, and `playwright test`, including calls through `npx`, `bunx`, `bun run`, `pnpm`, `yarn`, or `vp exec`. Wrap each call in a chain separately. Delegated calls such as `bun run test` pass without a wrapper because `mts-check-test-scripts` checks each workspace `package.json` directly.

The check is static and does not execute scripts. It cannot resolve dynamic commands. It does not inspect shell scripts, CI workflow files, commands passed as a string (such as `npx -c "vitest run"`), or calls with options before the package manager's subcommand (such as `pnpm --filter web exec vitest`). After `bun run` or `yarn run`, it recognizes only the `--bun`, `-b`, and `--silent` options, so it misses calls such as `yarn run -T vitest`. Exit status `1` means a wrapper is missing. Exit status `2` means the check could not complete.
