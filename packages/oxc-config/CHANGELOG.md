## @monke-together-strong/oxc-config@0.12.0

### Correct the standalone install and `playwrightFiles` docs

The README now includes `oxlint-tsgolint` in the standalone install command, because the preset enables type-aware rules by default and Oxlint stops without a type-aware linter. The README and the `playwrightFiles` JSDoc now say that files under `e2e` directories skip the production-only test guards even when `playwrightFiles` replaces those paths or is `[]`.

### Run sort checks faster and honor explained suppressions

`eslint-plugin-perfectionist` moves from 5.10.1 to 5.14.0. It caches disable comments for each file and rule and skips objects it cannot report. Natural sorting now accepts a list of locales.

The upgrade can report new errors:

- Sort rules honor `eslint-disable` comments that carry a `-- reason`. The suppressed member stays in place, which can surface a sorting error in its neighbors.
- `perfectionist/sort-objects` counts references inside callbacks as dependencies. In `{ a = useMemo(() => b), b = 2 }`, `b` must now come before `a`. Exempt callbacks that run later with `ignoreCallbackDependenciesPatterns`. It matches functions called by name, such as `defer(…)`, but not methods such as `queue.defer(…)`.
- An invalid `settings.perfectionist` value fails the lint run when a sort rule uses it. Earlier versions ignored some of them.

### Report detached synchronous child processes

`mts/no-raw-detached-spawn` now reports `{ detached: true }` in `spawnSync`, `execFileSync`, and `execSync` calls from `node:child_process`. A background process started this way can outlive the test.

### Generate TypeScript declarations with tsrs

Both packages now build their declarations with the tsrs compiler bundled with Vite+ 1.11.1. Their public entry points are unchanged.

### Check temp directories created through a `promises` import

`mts/no-raw-temp-dir` and `mts/require-disposable-using` now cover calls through a named `promises` import, such as `import { promises as fs } from "node:fs"`. Tests that call `fs.mkdtemp` or leak `fs.mkdtempDisposable` this way can report new errors.

### Lint faster in files with many JSDoc comments

For each JSDoc block, `jsdoc-js/no-undefined-types` parsed every JSDoc comment in the file again. It now parses each comment once per file. A test file with 800 JSDoc blocks lints in 1.6 s instead of 30 s. Findings and fixes are unchanged.

### Lint faster in files without JSDoc tags

`jsdoc-js/no-undefined-types` looked up a JSDoc comment for every syntax node in every file. It now runs only in files where a JSDoc comment, including a `//*` line comment, contains `@`, because it reports only tags and inline links.

An invalid `settings.jsdoc.preferredTypes` value is now reported only in those files.

### Ignore `node_modules` in workspace globs

Framework detection treated packages in `node_modules` as workspaces when a workspace glob such as `components/**` matched them. Their dependencies could enable framework presets, and a malformed `package.json` stopped the config from loading. Detection now skips `node_modules`.

### Report built-in errors created with an optional call

`better-result/no-plain-result-error` now reports built-in errors created with an optional call, such as `Error?.("message")`. This applies to `Result.err(...)`, `new Err(...)`, and the `catch` handlers of `Result.try` and `Result.tryPromise`, which already reported `Error("message")`.

### Recognize fake timers set in `test.beforeEach`

`mts/no-test-sleep` now exempts global `setTimeout` promises when `test.beforeEach` or `test.beforeAll` enables fake timers. Before, only the bare `beforeEach` and `beforeAll` hooks counted.

## @monke-together-strong/oxc-config@0.11.0

### Require exact boolean assertions in Vitest

The Vitest preset now enables `vitest/prefer-strict-boolean-matchers` and disables `vitest/prefer-to-be-truthy` and `vitest/prefer-to-be-falsy`.

Use `.toBe(true)` or `.toBe(false)` for booleans. Review automated fixes carefully. Oxlint can replace `.toBeTruthy()` with `.toBe(true)` even for a string ID. Use `expect(id).toMatch(/\S/u)` to check that an ID contains a non-whitespace character.

## @monke-together-strong/oxc-config@0.10.1

### Correct lint guidance for disposable test resources

The diagnostics distinguish synchronous and asynchronous disposal. The examples show how to scope project helpers, configure Playwright paths, and choose the right disposable stack.

## @monke-together-strong/oxc-config@0.10.0

### Load anti-slop rules from `@nkzw/oxlint-config`

`createOxlintConfig` now loads 12 anti-slop rules from `@nkzw/oxlint-config`'s `quality` plugin instead of Ultracite's bundled `anti-slop` copy. `quality/no-array-filter-map` and `quality/no-conditional-empty-object-spread` remain disabled. The `quality` plugin fixes type-resolution bugs in `no-unsafe-dictionary-type` and `no-known-value-widening` that caused missed reports and false positives. The moved rules now use `quality/*` names instead of `anti-slop/*`, and the remaining Ultracite `anti-slop` rules keep their `anti-slop/*` names.

The preset also enables `no-useless-assignment`, `promise/no-return-in-finally`, and `import/export`.

When you upgrade, rename `anti-slop/<rule>` to `quality/<rule>` in rule overrides and suppression comments for the moved rules. Expect new `quality/no-unsafe-dictionary-type` and `quality/no-known-value-widening` reports where Ultracite's copy missed them.

### Enforce test guardrails, Playwright lint rules, and unused disable directives

`createOxlintConfig` now sets `options.reportUnusedDisableDirectives: "error"` by default so stale `oxlint-disable` and `eslint-disable` comments fail lint. It also adds four rules to the bundled `mts` plugin:

- `mts/no-test-hooks-in-production` rejects test-only declarations, properties, and re-exports (`*ForTest`, `*ForTests`, `*ForTesting`, `_forTesting*`, `__forTesting*`, `_testOnly*`, `__testOnly*`) and test-runner checks (`*.NODE_ENV` or `import.meta.env.MODE` compared to `"test"`, `import.meta.vitest`, `*.VITEST`, `*.VITEST_WORKER_ID`, and `*.JEST_WORKER_ID`) in production files.
- `mts/no-test-imports-in-production` rejects runtime imports, re-exports, and dynamic `import()` calls targeting test packages or test files in production files while allowing statement-level `import type` and `export type` declarations.
- `mts/no-test-sleep` rejects `waitForTimeout(...)` and sleeps inside repeated `while`, `do`, or `for` loop execution at any duration, plus fixed sleeps above `maxMs` (default `500`) in `*.test.*` and `*.spec.*` files. `new Promise` sleeps using global `setTimeout` remain allowed when fake timers fake `setTimeout`.
- `mts/no-reset-modules-in-hooks` rejects `vi.resetModules()` and `jest.resetModules()` inside `beforeEach` and `afterEach` hooks in `testFiles`.

When a scanned root or workspace manifest declares `@playwright/test`, `createOxlintConfig` now scopes `eslint-plugin-playwright` to `playwrightFiles` (defaulting to `e2e/**` within detected packages), excludes those files from the Vitest preset, and exempts them from production-only test guards.

When you upgrade, remove stale disable directives and move test-only hooks and test imports out of production files. Replace test sleeps and hand-rolled polling loops with `expect.poll`, `vi.waitFor`, `vi.waitUntil`, Playwright web-first assertions, `Promise.withResolvers()`, or fake timers. Replace per-test `resetModules()` hooks with factories or explicit lifecycle resets. Register custom Playwright `test.extend(...)` aliases under `settings.playwright.globalAliases.test`. To defer any new rule, set it to `"off"` in `rules`. If you disable `typeAware`, override `options.reportUnusedDisableDirectives` so directives for type-aware rules are not reported as unused.

## @monke-together-strong/oxc-config@0.9.0

### Add better-result framework preset

A package that depends on `better-result` now gets two rules at `"error"`:

- `better-result/no-plain-result-error` rejects plain objects, arrays, literals, template literals, and built-in errors passed to `Result.err` or `new Err`. Inline `catch` handlers in `Result.try` and `Result.tryPromise` cannot return those values either.
- `better-result/no-tagged-error-outside-errors-file` rejects a `class X extends TaggedError("X")<Props> {}` declared outside `errors.ts`, a `<module>.errors.ts` file, or a test file.

The preset also disables `unicorn/throw-new-error`, which flags `class X extends TaggedError("X")<Props> {}` as missing `new`. Remove any local override that turned it off for error files.

When you upgrade, replace each flagged error with a `TaggedError` instance and move `TaggedError` classes into an errors file. To defer either migration, set its rule to `"off"` in `rules`.

## @monke-together-strong/oxc-config@0.8.0

### Detect framework presets automatically

`createOxlintConfig` now detects framework presets from package dependencies and `components.json` at the repository root and in workspace packages. The package includes `@shadcn/lint` and `oxlint-plugin-react-doctor` as dependencies. `createOxlintConfig` no longer accepts `frameworks`, and the `oxlint` entry point no longer exports `Framework` or `FrameworkScopes`. Consumer `settings` now merges each plugin's top-level properties over preset defaults instead of replacing the plugin's settings object.

When you upgrade, remove `frameworks` from your `createOxlintConfig` calls and delete `@shadcn/lint` and `oxlint-plugin-react-doctor` from your `devDependencies`. Detected presets cannot be disabled, so use `rules` or `overrides` to tune individual rules.

## @monke-together-strong/oxc-config@0.7.1

### Exempt partial assertion patterns in `no-manual-tagged-construction`

Allow literal `_tag` pattern objects (including nested object and array patterns) passed to `toMatchObject`, `objectContaining`, `Match.when`, and `Match.not` in `anti-slop-effect/no-manual-tagged-construction`. Full-equality assertions such as `toEqual`, `toStrictEqual`, and `toContainEqual` continue to require real constructors.

## @monke-together-strong/oxc-config@0.7.0

### Add anti-slop-effect rules to Effect preset

Bundle the `anti-slop-effect` Oxlint plugin vendored from `dmmulroy/anti-slop` (MIT) and enable all five rules at `"error"` inside `frameworks.effect`:

- `anti-slop-effect/no-manual-effect-error-tag`
- `anti-slop-effect/no-manual-tag-comparison`
- `anti-slop-effect/no-manual-tagged-construction`
- `anti-slop-effect/no-service-constructor-imports`
- `anti-slop-effect/prefer-effect-match`

Root `rules` overrides for directory-scoped JS plugins (`anti-slop-effect/*`, `react-doctor/*`, and `shadcn/*`) now apply only inside their framework's directories.

### Move Effect test exemptions to consumer tsconfigs

Remove per-file `overrides` from `effect.json`. `@effect/language-service` resolves override `include` globs relative to the tsconfig that declares them. The test exemptions in `effect.json` resolved inside `node_modules` and never matched consumer files. Declare per-file `overrides` in your tsconfig. See `README.md` for a test-exemption example.

## @monke-together-strong/oxc-config@0.6.0

### Add Effect framework preset and tsconfig

Add `effect` to `createOxlintConfig`'s `frameworks` option and export `@monke-together-strong/oxc-config/effect.json` for `@effect/tsgo` diagnostics.

Inside directories covered by `frameworks.effect`, the preset configures `func-names` to allow anonymous generators, disables `typescript/no-invalid-void-type`, `unicorn/throw-new-error`, `unicorn/no-array-for-each`, and `unicorn/no-array-method-this-argument`, exempts `Effect.all`, `Effect.allWith`, `Schema.*` calls, and standalone `Schema.*` field objects from `perfectionist/sort-objects`, and sets `vitest/consistent-test-it` to prefer `it`. `createOxlintConfig` now requires `frameworks.effect` (or `effect: false`) whenever the root or a workspace `package.json` depends on `effect`.

In the base config for all repositories, disable `no-redeclare` so companion value and type declarations (`Schema`, Zod, `as const` objects) are allowed while TypeScript checks real redeclarations. Drop `oxlint-tsgolint` from `peerDependencies` because Vite+ 1.7+ uses `tsrs` for type-aware linting.

## @monke-together-strong/oxc-config@0.5.0

### Enforce test cleanup and suppression reasons

Bundle a first-party `mts` Oxlint plugin. In test files and `playwright*.config.*`, `mts/no-raw-temp-dir`, `mts/require-disposable-using`, and `mts/no-raw-detached-spawn` reject temp directories and child processes that are not tied to a disposable scope. Every file now gets `mts/require-suppression-reason` and `unicorn/no-abusive-eslint-disable`, so each `eslint-disable` or `oxlint-disable` directive must state a reason after `--`.

When you upgrade, replace `mkdtemp*` in tests with `createTempDir` or `createTempDirSync` from `@monke-together-strong/kit/temp`, or `fs.mkdtempDisposable*`, bound with `using` or `await using`. Replace detached `spawn` calls with `spawnManagedProcess`, and add reasons after `--` to bare suppressions. Add `"ESNext.Disposable"` to `compilerOptions.lib` unless `lib` includes `ESNext` or your program loads `@types/node`. No `ES20xx` lib declares `Disposable`.

## @monke-together-strong/oxc-config@0.4.3

### Allow two-handler `.then(ok, err)`

Disable `promise/prefer-catch`. `.then(ok, err)` and `.then(ok).catch(err)` are not equivalent: the `.catch` also receives failures thrown by `ok`, so the rule pushed deliberate two-handler code toward a behavior change. Oxlint offers no fix for the two-handler form for that reason. Replace `oxlint-disable` comments for `promise/prefer-catch` with plain comments when you upgrade.

## @monke-together-strong/oxc-config@0.4.2

### Allow `return undefined` in optional-result functions

Disable `unicorn/no-useless-undefined`. When a function returns a value on some paths but not at its end, `noImplicitReturns` rejects falling off the end and `no-useless-return` rejects a final bare `return`. This rule rejected the remaining option, `return undefined`, unless the function annotated its return type. Remove `oxlint-disable` and `eslint-disable` comments for `unicorn/no-useless-undefined` when you upgrade.

## @monke-together-strong/oxc-config@0.4.1

### Align error parameter names with anti-slop

Configure `unicorn/catch-error-name` to require `cause`, matching anti-slop's existing exception for `cause: unknown`. Catch clauses and promise rejection callbacks now use the same name. Error helpers that accept `unknown` also use `cause`. This resolves the conflicting naming requirements without changing either rule's implementation.

## @monke-together-strong/oxc-config@0.4.0

### Add framework presets to oxc-config

#### Add framework presets

`createOxlintConfig` accepts `frameworks`, which enables Ultracite's React, TanStack, and shadcn presets and React Doctor's rules in the listed directories. `"."` covers the whole repository. Consumers no longer need to depend on `ultracite` or wire up plugin settings themselves. Root `rules` for a directory-scoped framework's plugins apply inside its directories.

`createOxlintConfig` now throws when the root or a workspace `package.json` depends on `react`, `@tanstack/react-router`, `@tanstack/react-start`, `@shadcn/lint`, or `oxlint-plugin-react-doctor` without a matching `frameworks` entry. Set the framework to the directories it lints, or to `false` to decline it. Pass `root` when the config is not at the repository root.

The `oxlint` entry point no longer exports `oxlintConfig` or a default config, because building either would run the dependency check on import. Use `export default createOxlintConfig()` instead.

### Update to Ultracite 8

#### Update to Ultracite 8

Upgrade Ultracite from 7.10.8 to 8.0.1. Require Oxlint ^1.86.0 and Oxfmt >=0.71.0 <1, matching Ultracite 8's peer ranges. Require oxlint-tsgolint 7.0.2004 or newer, the version Vite+ 1.3 bundles. Build the presets against Oxlint 1.88.0 and Oxfmt 0.73.0.

Ultracite 8 enables these rules for consumers:

- `anti-slop/require-readable-spacing` requires blank lines between top-level statements, around functions, classes, types, and multiline bindings, before control flow and `return`, and after blocks. Adjacent single-line bindings may stay together. Its autofix only inserts blank lines.
- `vitest/consistent-test-it` requires `test` at the top level and `it` inside `describe`. Its autofix renames calls but not imports.
- `anti-slop/no-reduce-accumulator-copy` rejects copying a growing `reduce` accumulator with `Object.assign`, `Array.from`, or array copy methods.
- `typescript/no-generated-empty-object-type`.

Ultracite's Vitest rules and the preset's test-file policy now also apply to `.mts`, `.cts`, `.mjs`, and `.cjs` test files.

The preset disables `anti-slop/no-array-filter-map` because its suggested rewrites run slower than `filter().map()` on Bun.

## @monke-together-strong/oxc-config@0.3.0

### Update Ultracite and required Oxc versions

#### Update Ultracite and required Oxc versions

Upgrade Ultracite from 7.10.4 to 7.10.8 so consumers inherit its updated core, anti-slop, Vitest, and formatting presets. Require Oxlint ^1.79.0 and Oxfmt ^0.64.0 to support the updated rules and configuration types. Existing shared rule overrides remain in place.

### Disable noisy conditional empty object spread rule

#### Allow conditional optional fields

Disable `anti-slop/no-conditional-empty-object-spread` so idiomatic conditional optional fields no longer produce lint errors.

### Format first-party skill code

#### Format first-party skill code

The shared formatter now checks first-party code and metadata under `skills/`. Imported skills, imported references, and skill Markdown remain excluded so upstream assets and authored instructions retain their formatting.

## @monke-together-strong/oxc-config@0.2.1

### Enable anti-slop validation

#### Broader shared validation

Compose Ultracite's anti-slop preset into the shared Oxlint configuration so consumers catch type
widening, unsafe boundary handling, and unsupported type assertions alongside the existing core and
Vitest rules. Upgrade Ultracite to 7.10.4.

## @monke-together-strong/oxc-config@0.2.0

### Add a shared TypeScript preset

#### Shared TypeScript configuration

Add a runtime-neutral TypeScript base preset with strict checking, checked indexed
access, explicit override markers, consistent returns, and unused-code checks.

### Strengthen shared Oxlint validation

#### Stronger shared validation

Load `eslint-plugin-jsdoc` through Oxlint's JavaScript-plugin compatibility layer and reject
undefined JSDoc types in every consumer while preserving consumer-provided plugins and rule
overrides. Reject console calls and direct environment access, and require explicit module boundary
types across consumers. Replace Ultracite's `sort-keys` rule with comment-aware Perfectionist
sorting.

## @monke-together-strong/oxc-config@0.1.1

### Allow warning comments in the shared Oxlint config

The shared Oxlint config now permits warning comments such as TODO and FIXME.

## @monke-together-strong/oxc-config@0.1.0

### First public release

#### Initial release

Publish shared Oxlint and Oxfmt presets with Ultracite composition, type-aware linting and type checking, shared formatting policy, consumer override factories, and standalone `/oxlint` and `/oxfmt` exports.
