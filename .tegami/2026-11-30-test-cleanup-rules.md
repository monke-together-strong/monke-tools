---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

### Enforce test cleanup and suppression reasons

Bundle a first-party `mts` Oxlint plugin. In test files and `playwright*.config.*`, `mts/no-raw-temp-dir`, `mts/require-disposable-using`, and `mts/no-raw-detached-spawn` reject temp directories and child processes that are not tied to a disposable scope. Every file now gets `mts/require-suppression-reason` and `unicorn/no-abusive-eslint-disable`, so each `eslint-disable` or `oxlint-disable` directive must state a reason after `--`.

When you upgrade, replace `mkdtemp*` in tests with `createTempDir`/`createTempDirSync` from `@monke-together-strong/kit/temp` (or `fs.mkdtempDisposable*`) bound with `using`, replace detached `spawn` calls with `spawnManagedProcess`, and add reasons to bare suppressions. Add `"ESNext.Disposable"` to `compilerOptions.lib` unless it already includes `ESNext` or your program loads `@types/node`; no `ES20xx` lib declares `Disposable` yet.
