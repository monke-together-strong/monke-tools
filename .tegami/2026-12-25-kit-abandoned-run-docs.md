---
packages:
  "@monke-together-strong/kit":
    type: patch
---

## Clarify which runs recover abandoned directories

The README now says that only `mts-test-run` checks for abandoned runs. `provisionRunTempDir` does not.
