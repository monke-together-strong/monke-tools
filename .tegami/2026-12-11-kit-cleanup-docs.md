---
packages:
  "@monke-together-strong/kit":
    type: patch
---

## Clarify test cleanup and process ownership

`mts-test-run` now reports detected leaks without claiming every process exited. The documentation explains nested runs, recovery after interruption, and how to watch an owner pipe.
