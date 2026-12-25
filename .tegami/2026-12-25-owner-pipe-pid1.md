---
packages:
  "@monke-together-strong/kit":
    type: patch
---

## Exit owner-pipe watchers that run as PID 1

`watchOwnerPipe()` now exits with `exitCode` when its process runs as PID 1 and leads its process group, as a container's main process does. It used to kill the other processes and keep running.
