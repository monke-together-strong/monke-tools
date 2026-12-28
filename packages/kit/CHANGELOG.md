## @monke-together-strong/kit@0.3.0

### Report test runners started through more package manager commands

`mts-check-test-scripts` now reports unwrapped runners in calls such as `pnpm vitest run`, `yarn vitest run`, `bun vitest run`, `bun run vitest`, `bun run --bun vitest`, `vp exec vitest run`, `pnpm dlx vitest run`, and `env -u CI vitest run`. It skips a call such as `pnpm vitest` when the package defines a `vitest` script, because it checks that script where it is defined.

### Exit owner-pipe watchers that run as PID 1

`watchOwnerPipe()` now exits with `exitCode` when its process runs as PID 1 and leads its process group, as a container's main process does. It used to kill the other processes and keep running.

### Clarify which runs recover abandoned directories

The README now says that only `mts-test-run` checks for abandoned runs. `provisionRunTempDir` does not.

### Generate TypeScript declarations with tsrs

Both packages now build their declarations with the tsrs compiler bundled with Vite+ 1.11.1. Their public entry points are unchanged.

### Simplify process and directory cleanup

Two details change:

- When the first removal fails on permissions or a busy directory, `removeDirWithRetry` now relaxes permissions synchronously before it retries. This blocks the event loop while it walks the tree.
- Leaked-process reports on Linux show an empty command argument as a double space instead of leaving it out.

### Support Windows

The kit now installs and runs on Windows. `spawnManagedProcess` ends a child with its descendants, and `mts-test-run` starts `.cmd` scripts, sets `TEMP` and `TMP`, and stops processes a command leaves behind.

Windows has no graceful termination signal, so only closing an owner pipe asks a child to exit. A leaked process whose parent also exited can escape detection.

## @monke-together-strong/kit@0.2.0

### Check test scripts for missing cleanup wrappers

Run `mts-check-test-scripts` from the workspace root to check `package.json` scripts. It reports direct Bun, Node, Vitest, Vite+, and Playwright test commands missing `mts-test-run`.

### Clarify test cleanup and process ownership

`mts-test-run` now reports detected leaks without claiming every process exited. The documentation explains nested runs, recovery after interruption, and how to watch an owner pipe.
