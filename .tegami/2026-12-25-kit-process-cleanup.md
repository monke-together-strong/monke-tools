---
packages:
  "@monke-together-strong/kit":
    type: patch
---

## Simplify process and directory cleanup

Two details change:

- When the first removal fails on permissions or a busy directory, `removeDirWithRetry` now relaxes permissions synchronously before it retries. This blocks the event loop while it walks the tree.
- Leaked-process reports on Linux show an empty command argument as a double space instead of leaving it out.
