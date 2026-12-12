# `@monke-together-strong/kit`

Disposable directories, managed child processes, and test cleanup for macOS and Linux.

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

The watch uses the owner's pipe on FD 3 by default and never keeps the child alive. The first call consumes `MONKE_OWNER_PIPE_FD` even with an explicit descriptor. For another descriptor, supply a socket or FIFO, such as `{ fd: 0 }` for piped stdin. Terminals and regular files silently disable the watch.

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

A detected leak changes a successful command's exit status to `1`. Pass `--allow-leaked-processes` to keep the warning and the command's status. The runner signals detected processes but cannot always confirm exit.

The owner removes the directory. If the owner dies, a reaper can take over. The next new run under the same base directory checks for abandoned runs.

### Programmatic setup

```ts
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { provisionRunTempDir } from "@monke-together-strong/kit/testing/run-temp-dir";

await using run = provisionRunTempDir();
await writeFile(join(run.dir, "banana.txt"), "banana");
```

Disposal or `await run.cleanup()` restores the previous environment for an owned run. Inside another run, the handle borrows the outer directory and leaves it intact. Pass `baseDir` to own a separate directory.
