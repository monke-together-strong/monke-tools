---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

## Sort checks run faster and honor explained suppressions

`eslint-plugin-perfectionist` moves from 5.10.1 to 5.14.0, which reads disable comments once per file and skips objects it cannot report.

Sort rules now honor `eslint-disable` comments that carry a `-- reason`. Fixes keep the suppressed member in place, which can surface a sorting error in its neighbors.
