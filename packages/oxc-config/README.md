# `@monke-together-strong/oxc-config`

Shared TypeScript, Oxlint, and Oxfmt presets maintained by Monke Together Strong.

## TypeScript

```sh
bun add -D @monke-together-strong/oxc-config typescript
```

```json
{
  "extends": "@monke-together-strong/oxc-config/base.json",
  "compilerOptions": {
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "noEmit": true
  }
}
```

The base preset contains runtime-neutral correctness and soundness settings. Consumers remain
responsible for environment-specific options such as `lib`, `module`, `moduleResolution`, JSX,
runtime types, and emit behavior.

Effect repositories using `@effect/tsgo` can extend `@monke-together-strong/oxc-config/effect.json`
instead. It extends `base.json` and configures `@effect/language-service` diagnostics (see
`effect.json` for the exact severity map):

```json
{
  "extends": "@monke-together-strong/oxc-config/effect.json",
  "compilerOptions": {
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "noEmit": true,
    "plugins": [
      {
        "name": "@effect/language-service",
        "overrides": [
          {
            "include": ["**/*.test.ts", "**/*.test.tsx", "**/*.testkit.ts"],
            "options": {
              "diagnosticSeverity": {
                "effectFnOpportunity": "off",
                "globalJsonInEffect": "off"
              }
            }
          }
        ]
      }
    ]
  }
}
```

`@effect/language-service` options in your tsconfig merge with the `diagnosticSeverity` map from
`effect.json`. Override `include` globs resolve relative to the tsconfig that declares them.
`effect.json` omits `overrides` because its globs would resolve inside `node_modules`. Declare
per-file `overrides` in your tsconfig.

Run typechecks through `effect-tsgo tsrs --noEmit`, while `vp lint` and `vp check` keep running
unchanged.

## Oxc

The presets compose Ultracite's native Oxc configuration while allowing repository-specific settings to override shared defaults.

## Vite+

```sh
bun add -D @monke-together-strong/oxc-config vite-plus
```

```ts
import { createOxfmtConfig } from "@monke-together-strong/oxc-config/oxfmt";
import { createOxlintConfig } from "@monke-together-strong/oxc-config/oxlint";
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: createOxfmtConfig({
    ignorePatterns: [".repo-specific-output"]
  }),
  lint: createOxlintConfig({
    ignorePatterns: [".repo-specific-output"]
  })
});
```

Run checks through Vite+:

```sh
vp check
vp check --fix
```

## Standalone Oxc

```sh
bun add -D @monke-together-strong/oxc-config oxfmt oxlint
```

Install `oxlint-tsgolint` alongside standalone `oxlint` if you run type-aware rules outside Vite+ 1.7+.

```ts
// oxfmt.config.ts
export { default } from "@monke-together-strong/oxc-config/oxfmt";
```

```ts
// oxlint.config.ts
import { createOxlintConfig } from "@monke-together-strong/oxc-config/oxlint";

export default createOxlintConfig();
```

The Oxfmt preset formats JSDoc and uses a print width of 100. It formats first-party skill code and metadata while excluding `**/routeTree.gen.ts`, imported skills, imported references, skill Markdown, and `AGENTS.md`. Consumer `ignorePatterns` append after these shared ignores. Other consumer fields override the shared formatter defaults.

The default Oxlint preset composes Ultracite's core, anti-slop, and Vitest presets and adds these shared rules:

- Enables type-aware linting, TypeScript type checking, and `options.reportUnusedDisableDirectives: "error"` so stale suppressions fail lint. If you set `typeAware: false`, also override `options.reportUnusedDisableDirectives` so suppressions for type-aware rules do not report as unused.
- Rejects console calls and direct environment access so environment variables are read and validated through a centralized configuration boundary.
- Disables `no-redeclare` so companion value and type declarations (`Schema`, Zod, `as const` objects) are allowed while TypeScript checks real redeclarations.
- Uses `eslint-plugin-perfectionist` to sort object literals, destructuring, object types, interfaces, JSX props, enums, and heritage clauses while treating comments as intentional object and enum partitions, and disables Ultracite's `sort-keys` rule.
- Loads [`@nkzw/oxlint-config`](https://github.com/nkzw-tech/oxlint-config)'s `quality` rules instead of Ultracite's overlapping `anti-slop` rules, because Ultracite's bundled copy has type-resolution bugs fixed in `@nkzw/oxlint-config`. Those rules use `quality/*` names. Ultracite's remaining `anti-slop` rules, such as `no-unknown-parameters`, still report as `anti-slop/*`.
- Disables `quality/no-array-filter-map` because its suggested `flatMap` and iterator-helper rewrites run slower than `filter().map()` on Bun, and `quality/no-conditional-empty-object-spread` because conditional optional fields are idiomatic.
- Enables `no-useless-assignment`, `promise/no-return-in-finally`, and `import/export`.
- Loads `eslint-plugin-jsdoc` through Oxlint's JavaScript-plugin compatibility layer to reject undefined JSDoc types that Oxlint does not yet implement natively.
- Assumes Vitest for files named `*.test.*`, `*.spec.*`, `*.test-d.*`, `*.spec-d.*`, or stored under `__tests__/`.
- Applies its framework-neutral test policy to those files plus files under `test/`, `tests/`, and `__mocks__/`, disabling `typescript/no-unsafe-type-assertion` because typed mock and fixture setup is not yet ergonomic enough to justify the churn.

Catch bindings and promise rejection callbacks use the name `cause`. Annotate rejection callbacks with `cause: unknown` and narrow the value before reading its properties. Using `cause` aligns `unicorn/catch-error-name` with anti-slop's existing exception for unknown error parameters. Error helpers accepting `unknown` also use `cause`.

When a function returns a value on some paths but not at its end, finish it with `return undefined`. `noImplicitReturns` rejects falling off the end, and `no-useless-return` rejects a final bare `return`. The preset disables `unicorn/no-useless-undefined`, which would otherwise flag `return undefined` whenever the return type is inferred.

The preset disables `promise/prefer-catch`. `.then(ok, err)` and `.then(ok).catch(err)` are not equivalent. The `.catch` also receives failures thrown by `ok`. Oxlint offers no fix for the two-handler form for that reason.

### Test cleanup rules

The preset bundles a first-party `mts` Oxlint plugin. Tests that fail halfway must not leave temporary directories or child processes behind, so these rules apply to `testFiles` and `playwright*.config.*`:

- `mts/no-raw-temp-dir` rejects `mkdtemp` and `mkdtempSync` from `fs` or `fs/promises`, and Effect's non-scoped `makeTempDirectory`. Use `createTempDir` or `createTempDirSync` from `@monke-together-strong/kit/temp`, `fs.mkdtempDisposable*`, or Effect's `makeTempDirectoryScoped`.
- `mts/require-disposable-using` checks `createTempDir`, `createTempDirSync`, and `spawnManagedProcess` from `@monke-together-strong/kit`, and `mkdtempDisposable` and `mkdtempDisposableSync` from `fs`. Bind temp directories with `using` or `await using` and `spawnManagedProcess` with `await using`, return them from a wrapper, or pass them to `use` or `adopt` on a `DisposableStack` or `AsyncDisposableStack`. A `spawnManagedProcess` or `mkdtempDisposable` handle disposes asynchronously, so it needs an `AsyncDisposableStack`. Same-named functions from other modules are ignored. Name project helpers with `["error", { functions: ["makeFixture"] }]`. Listed helpers match by name wherever they come from.
- `mts/no-raw-detached-spawn` rejects `detached` options other than `false` on `spawn`, `fork`, and `execFile` from `child_process`, on `cross-spawn`, and on `Bun.spawn` and `Bun.spawnSync`. Use `spawnManagedProcess` from `@monke-together-strong/kit/process`, which stops the whole process group on disposal.

Every file also gets `mts/require-suppression-reason` and `unicorn/no-abusive-eslint-disable`. Every `eslint-disable*` and `oxlint-disable*` directive must state a reason after `--`, and `unicorn/no-abusive-eslint-disable` rejects blanket disables that would hide that check.

`using` requires `"ESNext.Disposable"` in `compilerOptions.lib` unless `lib` includes `ESNext` or the program loads `@types/node`. No `ES20xx` lib declares `Disposable`.

### Test guardrail rules

The `mts` plugin also guards test-production boundaries and rejects slow-test patterns:

- `mts/no-test-hooks-in-production` runs on production files, exempting `testFiles`, `*.config.*`, `scripts/**`, `e2e/**`, and `*.{bench,spec-d,test-d}.*`. It rejects test-only declarations, properties, and re-exports matching `*ForTest`, `*ForTests`, `*ForTesting`, `_forTesting*`, `__forTesting*`, `_testOnly*`, or `__testOnly*`. It also rejects test-runner checks (`*.NODE_ENV` or `import.meta.env.MODE` compared to `"test"`, `import.meta.vitest`, `*.VITEST`, `*.VITEST_WORKER_ID`, and `*.JEST_WORKER_ID`).
- `mts/no-test-imports-in-production` runs on the same production scope. It rejects runtime imports, re-exports, and dynamic `import()` calls targeting test packages (`vitest`, `@vitest/*`, `vite-plus/test`, `@effect/vitest`, `bun:test`, `node:test`, `@playwright/test`, `@testing-library/*`, and `msw`) or relative and alias paths (`@/`, `~/`) into `test/`, `tests/`, `__tests__/`, `__mocks__/`, `*.test.*`, or `*.spec.*` files. Statement-level `import type` and `export type` declarations remain allowed because they erase the module load under `verbatimModuleSyntax`.
- `mts/no-test-sleep` runs on `*.test.*` and `*.spec.*` files, not helper files in `testFiles`. It rejects `*.waitForTimeout(...)` and sleeps inside repeated `while`, `do`, or `for` loop execution at any duration. Outside loops, it rejects `Bun.sleepSync` and awaited or returned fixed sleeps (`Bun.sleep`, `timers/promises` `setTimeout`, `delay`, `sleep`, and resolving `new Promise((resolve) => setTimeout(resolve, ms))`) above `maxMs` (default `500`). `new Promise` sleeps using global `setTimeout` remain allowed inside a test or suite that enables `vi.useFakeTimers()` or `jest.useFakeTimers()` with `setTimeout` faked. Tune or disable it in `rules`, for example `"mts/no-test-sleep": ["error", { maxMs: 100 }]`.
- `mts/no-reset-modules-in-hooks` runs on `testFiles` and rejects `vi.resetModules()` and `jest.resetModules()` inside `beforeEach` and `afterEach` hooks (including direct references such as `beforeEach(vi.resetModules)`). `beforeAll`, `afterAll`, and individual test bodies remain allowed.

### Framework presets

`createOxlintConfig` detects presets at the repository root and in workspace packages from `workspaces` in `package.json` or `packages` in `pnpm-workspace.yaml`. Each preset covers the matching directory and its descendants. A match at the root covers the whole repository.

| Signal at the package root                                     | Preset                                  |
| -------------------------------------------------------------- | --------------------------------------- |
| `better-result` dependency                                     | better-result                           |
| `effect` dependency                                            | Effect                                  |
| `@playwright/test` dependency                                  | Playwright (`eslint-plugin-playwright`) |
| `react` dependency                                             | Ultracite React and React Doctor        |
| `@tanstack/react-router` or `@tanstack/react-start` dependency | Ultracite TanStack                      |
| `components.json` file                                         | Ultracite shadcn                        |

Detection checks `dependencies`, `devDependencies`, and `peerDependencies`. React Doctor's TanStack rules apply where the React and TanStack scopes overlap. The package includes `@shadcn/lint`, `eslint-plugin-playwright`, and `oxlint-plugin-react-doctor` as dependencies.

Detected presets are mandatory. Tune individual rules with `rules` or file-specific `overrides`:

```ts
export default createOxlintConfig({
  rules: {
    "shadcn/no-raw-colors": ["error", { allow: ["text-body"] }]
  }
});
```

The Effect preset adjusts rules that clash with idiomatic Effect code inside its directories:

- Allows anonymous generators for `Effect.gen` and `Effect.fn` (`func-names` with `generators: "never"`).
- Disables `typescript/no-invalid-void-type`, `unicorn/throw-new-error`, `unicorn/no-array-for-each`, and `unicorn/no-array-method-this-argument`.
- Keeps `perfectionist/sort-objects` from reordering `Effect.all`, `Effect.allWith`, `Schema.*` calls, and standalone field objects whose direct properties reference or call `Schema.*`.
- Configures `vitest/consistent-test-it` to prefer `it` so plain tests align with `@effect/vitest`'s `it.effect`.

It also bundles the `anti-slop-effect` Oxlint plugin vendored from [`dmmulroy/anti-slop`](https://github.com/dmmulroy/anti-slop) (MIT; see `THIRD_PARTY_LICENSES.md`) and enables its five rules at `"error"` inside its directories:

- `anti-slop-effect/no-manual-effect-error-tag` rejects `_tag` comparisons and switches inside `Effect.catch`, `Effect.catchAll`, and `Effect.catchIf` in favor of `Effect.catchTag`, `Effect.catchTags`, `Effect.catchReason`, or `Effect.catchReasons`.
- `anti-slop-effect/no-manual-tag-comparison` rejects `_tag` comparisons and switches outside those catch handlers in favor of `Match`, `Predicate.isTagged`, or tagged-enum `$match`.
- `anti-slop-effect/no-manual-tagged-construction` rejects literal `_tag` object construction (except `Match.when`, `Match.not`, `toMatchObject`, and `objectContaining` patterns) in favor of Schema, tagged class/error, or `Data.taggedEnum` constructors.
- `anti-slop-effect/no-service-constructor-imports` rejects relative named `make<CapabilityName>` imports outside `*.test.*` and `*.spec.*` files so runtime callers yield services from Layers.
- `anti-slop-effect/prefer-effect-match` rejects chained literal ternaries over the same value in favor of Effect's `Match`.

The better-result preset enables `better-result/no-plain-result-error` at `"error"` inside its directories so callers can match every failure by its tag. The rule rejects plain objects, arrays, literals, template literals, and built-in errors such as `new Error(...)` in two places:

- As the argument to `Result.err(...)` or `new Err(...)`.
- As the return value of an inline `catch` handler in `Result.try` or `Result.tryPromise`.

The rule checks `Result` and `Err` only when imported by name from `better-result`. It checks only values written directly at those sites, not variables or helper calls.

The preset also enables `better-result/no-tagged-error-outside-errors-file` at `"error"`. A class that extends `TaggedError("...")` must be declared in `errors.ts` or a `<module>.errors.ts` file, so each module lists its expected failures in one file. Test files (`*.test.*`, `*.spec.*`) may declare the classes they exercise.

The preset disables `unicorn/throw-new-error`, which flags `class NotFoundError extends TaggedError("NotFoundError")<Props> {}` as missing `new`.

The Playwright preset activates when a scanned root or workspace manifest declares `@playwright/test`. It scopes `eslint-plugin-playwright` to `playwrightFiles`, which defaults to `**/e2e/**` within detected packages. Matching files are excluded from the Vitest preset so Playwright and Vitest rules do not collide, and are exempt from production-only test guards. `playwright/no-wait-for-timeout` runs on non-spec Playwright helper files while `mts/no-test-sleep` covers `*.test.*` and `*.spec.*` files without duplicate diagnostics. `playwright/no-skipped-test` allows conditional `test.skip(...)` guards, and `playwright/expect-expect` accepts camelCase `expect*` and `assert*` helpers (`^expect[A-Z]`, `^assert[A-Z]`). Register custom `test.extend(...)` aliases such as `isolatedTest` under `settings: { playwright: { globalAliases: { test: ["isolatedTest"] } } }`.

Detection scans `root`, which defaults to the nearest enclosing Git checkout or, outside Git, the working directory. If the config is in a subdirectory of the repository, pass its directory as `root`.

Root `rules` for a directory-scoped framework's plugins or overridden rules apply inside its directories. When the React preset is directory-scoped, an `overrides` entry that changes `react/*`, `react-perf/*`, or `jsx-a11y/*` rules must list those plugins in `plugins`. Otherwise Oxlint ignores the change.

### Vitest scope

Mixed-framework repositories can exclude framework-owned paths from the Vitest preset:

```ts
export default createOxlintConfig({
  ignorePatterns: [".repo-specific-output"],
  overrides: [
    {
      files: ["tests/unit/**"],
      rules: {
        "vitest/no-disabled-tests": "off"
      }
    }
  ],
  rules: {
    "no-console": "error"
  },
  testFiles: ["tests/**/*.{ts,tsx}"],
  vitestExcludeFiles: ["tests/e2e/**/*.{ts,tsx}"]
});
```

`extends`, `ignorePatterns`, `jsPlugins`, and `overrides` append after the preset's values. Consumer `rules` and `options` override preset defaults. Consumer `settings` merges each plugin's top-level properties over the preset defaults. Passing `testFiles` replaces the default test-file list. Other Oxlint fields pass through at the root.

The presets are published on public npm under the MIT license.
