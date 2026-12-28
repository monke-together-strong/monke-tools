---
packages:
  "@monke-together-strong/kit":
    type: minor
---

## Support Windows

The kit now installs and runs on Windows. `spawnManagedProcess` ends a child with its descendants, and `mts-test-run` starts `.cmd` scripts, sets `TEMP` and `TMP`, and stops processes a command leaves behind.

Windows has no graceful termination signal, so only closing an owner pipe asks a child to exit. A leaked process whose parent also exited can escape detection.
