# Testing standards

## Tests

- Apply [principle-test-behavior-not-implementation](../imported/principle-test-behavior-not-implementation/MAIN.md)
  to every candidate.
- Before adding a test, look for existing coverage, including tests that reach the code through its callers. Extend an existing test or table instead of adding a near-duplicate.
- Test through the owner's public boundary in the cheapest runtime that proves the contract. Keep one keeper layer per contract. Add a browser E2E test only when lower layers cannot prove the behavior.
- Check boundary mocks against an independent source such as a recorded response, the dependency's documentation or types, or a contract test. Verify that the real dependency can return, throw, or write what the mock does.
- Match the structure, helpers, and fixtures of similar tests in the codebase.
- Negative controls must fail at the intended guard, next to a case the guard accepts. Assert absence only where the absent value or effect could otherwise appear.
- No test-only production code: `*ForTests` or `*ForTesting` exports, `NODE_ENV === "test"` or `VITEST` branches, test-only routes, or injection parameters with no production role. Normal factory or config options with production defaults are fine. For module state, prefer a factory first, then the state's real lifecycle operation (such as `close()` or `dispose()`), and only then a resettable registry. Never call `vi.resetModules()` in `beforeEach` or `afterEach`.
- Skip a test rather than write a weak one. Weak tests check mocks, freeze implementation details, depend on timing, or need heavy setup to cover a small fix.
- Configure Vitest's `slowTestThreshold` and Playwright's `reportSlowTests` to surface slow tests.

## Shared behavior across implementations

Derive the test matrix from the production registry or contract. Run each shared scenario, including recovery after a failure, on every registered implementation. Adding an implementation must subject it to the existing scenarios without editing them. Adding a scenario must cover existing implementations by default.

- Check the same observable outcome through each implementation. Adapt the setup and observations to the mechanism. For example, after a lost order reply, check that recovery leaves exactly one order on the exchange, whether the adapter finds it through a stream or a history read.
- Run a mechanism-specific case on every implementation with that capability. Cite the capability constraint behind each exclusion. Exercise each new capability variant. Keep protocol fixtures specific to each implementation. Run tests that never reach the contract once.
- Fail a full run if any required case fails, goes missing, or cannot verify the outcome. A filtered diagnostic run cannot establish full coverage.

## Cleanup

A test that fails halfway must still remove what it created. Leaked temp directories and orphaned servers pile up across runs.

- Bind temp directories with `using` or `await using`: `createTempDir` and `createTempDirSync` from `@monke-together-strong/kit`, or Node's `fs.mkdtempDisposable*`. Bind `spawnManagedProcess` with `await using`. For resources that outlive one block, hand them to a `DisposableStack` disposed in `afterEach` or `afterAll`. A resource that only disposes asynchronously, such as a managed process or `fs.mkdtempDisposable`, needs an `AsyncDisposableStack`, awaited in the hook.
- Spawn managed child processes with `spawnManagedProcess` instead of raw `detached` spawns so disposal stops the whole process group. For helpers that must exit even if the parent dies from `SIGKILL`, pass `ownerPipe: true` and call `watchOwnerPipe()` in the helper.
- Run suites through `mts-test-run -- <test command>`. The wrapper gives the run its own `TMPDIR`, reaps processes left in the run, deletes that directory, and exits non-zero if it had to reap any process.
- Start test servers and fixtures from Playwright `globalSetup` or `webServer`, not at config load time.
- `@monke-together-strong/oxc-config` enforces cleanup rules, test guardrails, unused-disable checks, and Playwright rules when a manifest declares `@playwright/test`. Every `eslint-disable` or `oxlint-disable` directive needs a reason after `--`.

## Junk patterns

Reject new matches unless the [retention bar](#retention-bar) identifies an independent contract. Audit existing matches:

- Assertion-free probes, self-comparisons, identity copiers, and subject-generated expected values.
- Copied inventories, manifests, or export lists, and exact source, import, or string greps.
- Private predicate or call-shape tests that duplicate boundary proof, and repeated invocations of shared helpers.
- Mocks implementing asserted behavior or pretending distinct APIs match.
- Fixtures supplying receipts, admission, or callback ordering that the owner should produce.
- Persistence asserted against a store path that the code under test never writes.
- Capability flags asserted instead of promised delivery or acknowledgment.
- Test names that promise behavior the inputs and assertions never exercise.
- Cosmetic DOM or CSS probes (`toHaveCSS`, `getComputedStyle`, pixel-geometry, skeleton-shimmer, or `requestAnimationFrame` checks) unless guarding a documented visual or theming contract.
- Browser E2E tests duplicating lower-layer coverage (mocked HTTP error matrices, repeated viewport matrices, or deep unit edge cases replayed in a browser).
- Fixed sleeps (`waitForTimeout`, real-time timers), hand-rolled `while` or `for` polling loops that sleep, and wall-clock rate or latency assertions. Inside tests, use built-in runner polling (`expect.poll`, `vi.waitFor`, `vi.waitUntil`, or Playwright web-first assertions), or coordinate with injected deadlines, `Promise.withResolvers()` barriers, or fake clocks. For non-assertion retries or readiness polling in helpers and scripts, use `p-retry`.
- Per-test runtime boots, per-test module resets, large fixture directory copies for read-only tests, or multi-MiB payloads when an injected limit proves the same boundary.
- Capture, video, or manual diagnostic specs left in PR suite globs behind env-gated `test.skip`. Keep them in a separate script or non-PR glob.

## Retention bar

- Keep tests that independently guard a public API, SDK, protocol, config, migration, storage, security, platform, default, prompt-byte, generated cross-language, package, release, or architecture contract. Keep tests of observable ordering and of credible regressions.
- A source-inspection test is valid when it is the cheapest independent guard of a user-facing key, byte, or path, and it survives identifier-only refactoring.
- Being static or slow is not a reason to delete a test. A failing test on the base branch may expose a product bug. Reproduce it and repair the owning code instead of deleting the test.
