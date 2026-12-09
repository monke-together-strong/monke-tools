---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

## Enforce test guardrails, Playwright lint rules, and unused disable directives

`createOxlintConfig` now sets `options.reportUnusedDisableDirectives: "error"` by default so stale `oxlint-disable` and `eslint-disable` comments fail lint. It also adds four rules to the bundled `mts` plugin:

- `mts/no-test-hooks-in-production` rejects test-only declarations, properties, and re-exports (`*ForTest`, `*ForTests`, `*ForTesting`, `_forTesting*`, `__forTesting*`, `_testOnly*`, `__testOnly*`) and test-runner checks (`*.NODE_ENV` or `import.meta.env.MODE` compared to `"test"`, `import.meta.vitest`, `*.VITEST`, `*.VITEST_WORKER_ID`, and `*.JEST_WORKER_ID`) in production files.
- `mts/no-test-imports-in-production` rejects runtime imports, re-exports, and dynamic `import()` calls targeting test packages or test files in production files while allowing statement-level `import type` and `export type` declarations.
- `mts/no-test-sleep` rejects `waitForTimeout(...)` and sleeps inside repeated `while`, `do`, or `for` loop execution at any duration, plus fixed sleeps above `maxMs` (default `500`) in `*.test.*` and `*.spec.*` files. `new Promise` sleeps using global `setTimeout` remain allowed when fake timers fake `setTimeout`.
- `mts/no-reset-modules-in-hooks` rejects `vi.resetModules()` and `jest.resetModules()` inside `beforeEach` and `afterEach` hooks in `testFiles`.

When a scanned root or workspace manifest declares `@playwright/test`, `createOxlintConfig` now scopes `eslint-plugin-playwright` to `playwrightFiles` (defaulting to `e2e/**` within detected packages), excludes those files from the Vitest preset, and exempts them from production-only test guards.

When you upgrade, remove stale disable directives and move test-only hooks and test imports out of production files. Replace test sleeps and hand-rolled polling loops with `expect.poll`, `vi.waitFor`, `vi.waitUntil`, Playwright web-first assertions, `Promise.withResolvers()`, or fake timers. Replace per-test `resetModules()` hooks with factories or explicit lifecycle resets. Register custom Playwright `test.extend(...)` aliases under `settings.playwright.globalAliases.test`. To defer any new rule, set it to `"off"` in `rules`. If you disable `typeAware`, override `options.reportUnusedDisableDirectives` so directives for type-aware rules are not reported as unused.
