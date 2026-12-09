---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

## Enforce test guardrails and unused disable directives

`createOxlintConfig` now sets `options.reportUnusedDisableDirectives: "error"` by default so stale `oxlint-disable` and `eslint-disable` comments fail lint, and adds four rules to the bundled `mts` plugin:

- `mts/no-test-hooks-in-production` rejects test-only declarations (`*ForTest`, `*ForTests`, `*ForTesting`, `_forTesting*`, `__forTesting*`, `_testOnly*`, `__testOnly*`) and test-runner environment checks (`*.NODE_ENV` or `import.meta.env.MODE` compared to `"test"`, `import.meta.vitest`, `VITEST`, `VITEST_WORKER_ID`, and `JEST_WORKER_ID`) in production files.
- `mts/no-test-imports-in-production` rejects runtime imports, re-exports, and dynamic `import()` of test runner packages or test files in production files while allowing `import type` and `export type`.
- `mts/no-test-sleep` rejects `waitForTimeout(...)` at any duration and fixed sleeps exceeding `maxMs` (default `500`) in `*.test.*` and `*.spec.*` files.
- `mts/no-reset-modules-in-hooks` rejects `vi.resetModules()` and `jest.resetModules()` inside `beforeEach` and `afterEach` hooks in `testFiles`.

When you upgrade, remove stale disable directives, move test-only hooks and test imports out of production files, replace long test sleeps with condition polling, and replace per-test `resetModules()` hooks with factories or explicit lifecycle resets. To defer any new rule, set it to `"off"` in `rules`. If you disable `typeAware`, override `options.reportUnusedDisableDirectives` so directives for type-aware rules are not reported as unused.
