---
packages:
  "@monke-together-strong/oxc-config":
    type: patch
---

## Report detached synchronous child processes

`mts/no-raw-detached-spawn` now reports `{ detached: true }` in `spawnSync`, `execFileSync`, and `execSync` calls from `node:child_process`. A background process started this way can outlive the test.
