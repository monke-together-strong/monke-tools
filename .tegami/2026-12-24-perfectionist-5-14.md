---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

## Run sort checks faster and honor explained suppressions

`eslint-plugin-perfectionist` moves from 5.10.1 to 5.14.0. It caches disable comments for each file and rule and skips objects it cannot report. Natural sorting now accepts a list of locales.

The upgrade can report new errors:

- Sort rules honor `eslint-disable` comments that carry a `-- reason`. The suppressed member stays in place, which can surface a sorting error in its neighbors.
- `perfectionist/sort-objects` counts references inside callbacks as dependencies. In `{ a = useMemo(() => b), b = 2 }`, `b` must now come before `a`. Exempt callbacks that run later with `ignoreCallbackDependenciesPatterns`. It matches functions called by name, such as `defer(…)`, but not methods such as `queue.defer(…)`.
- An invalid `settings.perfectionist` value fails the lint run when a sort rule uses it. Earlier versions ignored some of them.
