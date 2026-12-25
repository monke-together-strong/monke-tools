---
packages:
  "@monke-together-strong/kit":
    type: patch
---

## Report test runners started through more package manager commands

`mts-check-test-scripts` now reports unwrapped runners in calls such as `pnpm vitest run`, `yarn vitest run`, `bun vitest run`, `bun run vitest`, `bun run --bun vitest`, `vp exec vitest run`, `pnpm dlx vitest run`, and `env -u CI vitest run`. It skips a call such as `pnpm vitest` when the package defines a `vitest` script, because it checks that script where it is defined.
