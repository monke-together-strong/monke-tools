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

Set runtime options such as libraries, modules, JSX, types, and emit behavior in your `tsconfig.json`.

For `@effect/tsgo`, use `effect.json`. It extends `base.json` with `@effect/language-service` diagnostics.
Define per-file overrides in your own config so globs resolve in your project.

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

Run `effect-tsgo tsrs --noEmit` for Effect diagnostics.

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

Run `vp check` or `vp check --fix`.

## Standalone Oxc

```sh
bun add -D @monke-together-strong/oxc-config oxfmt oxlint oxlint-tsgolint
```

The preset enables type-aware rules and type checks by default. Oxlint runs them through `oxlint-tsgolint`.

```ts
// oxfmt.config.ts
export { default } from "@monke-together-strong/oxc-config/oxfmt";
```

```ts
// oxlint.config.ts
import { createOxlintConfig } from "@monke-together-strong/oxc-config/oxlint";

export default createOxlintConfig();
```

## Oxc

Oxfmt appends your `ignorePatterns` to its defaults. Other fields replace the defaults.

Oxlint enables type-aware rules and type checks by default. Name the rule in each `eslint-disable*` or `oxlint-disable*` directive and give a reason after `--`. Unused suppressions fail lint. If you disable `typeAware`, adjust `options.reportUnusedDisableDirectives` for inactive rules.

When migrating from Ultracite, use the `quality/*` names for rules shared with [`@nkzw/oxlint-config`](https://github.com/nkzw-tech/oxlint-config). Rules unique to Ultracite's anti-slop preset, such as `anti-slop/no-unknown-parameters`, keep their names.

When the order of object properties or enum members matters, separate groups with comments to preserve their order.

Name caught errors `cause`. In rejection callbacks and error helpers, narrow `cause: unknown` before reading properties.

If only some paths return a value, end the function with `return undefined` to satisfy both `noImplicitReturns` and `no-useless-return`.

Use `.then(ok, err)` to handle only the original rejection. In `.then(ok).catch(err)`, the handler also receives errors thrown by `ok`.

### Test cleanup rules

The cleanup rules cover Playwright configs and `testFiles`. By default, `testFiles` matches JavaScript and TypeScript tests (`*.test.*`, `*.spec.*`) and files in `test`, `tests`, `__tests__`, or `__mocks__` directories.

Use disposable directories and managed processes so a failed test can clean up. The rules flag Node's `mkdtemp` and `mkdtempSync`, methods named `makeTempDirectory`, and inline `{ detached: true }` options. In Effect, use `makeTempDirectoryScoped`.

For `using` declarations, add `ESNext.Disposable` to `compilerOptions.lib` unless you include `ESNext` or load `@types/node`.

```ts
import { mkdtempDisposableSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";

import { spawnManagedProcess } from "@monke-together-strong/kit/process";

await using dir = await mkdtempDisposable("banana-");
using syncDir = mkdtempDisposableSync("banana-");
await using server = spawnManagedProcess("node", ["server.mjs"]);
```

`mts/require-disposable-using` also accepts returning a handle to the caller or registering it with a stack. Use `AsyncDisposableStack` for async handles and `DisposableStack` for synchronous ones. Dispose the stack when the fixture ends.

### Test guardrail rules

- Keep test hooks and test-runner checks out of production files. Use statement-level `import type` or `export type` for types shared with tests.
- In `*.test.*` and `*.spec.*`, wait for a condition. `mts/no-test-sleep` rejects `waitForTimeout` and checks `Bun.sleepSync` and awaited or returned sleeps at any duration in repeated loop bodies and above `maxMs` elsewhere. The default is 500 ms. Promise delays built on global `setTimeout` are exempt when the test fakes that timer.
- In `testFiles`, replace Vitest and Jest `resetModules` calls in `beforeEach` and `afterEach` with per-test factories or explicit resets.

### Framework presets

`createOxlintConfig` scans the nearest Git checkout or, outside Git, the working directory. For a nested config, set `root` to its directory.

Detection checks `dependencies`, `devDependencies`, and `peerDependencies` at the root and in workspaces declared in `package.json` or `pnpm-workspace.yaml`. Except for Playwright, presets cover each matching directory and its descendants.

| Signal at the package root                                     | Preset                                  |
| -------------------------------------------------------------- | --------------------------------------- |
| `better-result` dependency                                     | better-result                           |
| `effect` dependency                                            | Effect                                  |
| `@playwright/test` dependency                                  | Playwright (`eslint-plugin-playwright`) |
| `react` dependency                                             | Ultracite React and React Doctor        |
| `@tanstack/react-router` or `@tanstack/react-start` dependency | Ultracite TanStack                      |
| `components.json` file                                         | Ultracite shadcn                        |

React Doctor's TanStack rules apply where the React and TanStack scopes overlap. For directory-scoped React presets, list the relevant plugins in `overrides[].plugins` when changing `react/*`, `react-perf/*`, or `jsx-a11y/*` rules. Otherwise Oxlint ignores the change.

To allow a custom shadcn color, set `"shadcn/no-raw-colors": ["error", { allow: ["text-body"] }]` in `rules`.

The Effect preset preserves key order in `Effect.all`, `Effect.allWith`, and `Schema.*` calls and in field objects with direct `Schema.*` values or calls. That order can affect execution or encoded JSON.

The [`anti-slop-effect`](https://github.com/dmmulroy/anti-slop) rules favor these patterns in Effect code.

- Handle tagged errors with `Effect.catchTag` or `Effect.catchReason`. Elsewhere, use `Match`, `Predicate.isTagged`, or `$match` for tag checks.
- Construct tagged values with Schema, tagged classes, or `Data.taggedEnum`. Use `Match` for chains of literal comparisons.
- In runtime code, import the Layer and yield its service. The service constructor rule checks relative named value imports of `make<CapabilityName>` outside test and spec files. Type-only imports are allowed.

For named imports from `better-result`, use tagged errors in `Result.err`, `new Err`, and inline `catch` handlers in `Result.try` or `Result.tryPromise`. The rule checks direct expressions and skips variables and helper calls.

When you extend a named `TaggedError` import from `better-result`, declare the class in an errors file such as `errors.ts` or `network.errors.ts`. Use your module's JavaScript or TypeScript extension. Test and spec files can declare the classes they exercise.

Playwright covers JavaScript and TypeScript files under `**/e2e/**` in detected packages. Matching files skip Vitest rules and production-only test guards. Set `playwrightFiles` to config-relative globs to replace those paths or to `[]` to disable the preset and its exclusions. Either way, files under `**/e2e/**` still skip the production-only test guards.

Register custom `test.extend(...)` aliases under `settings: { playwright: { globalAliases: { test: ["isolatedTest"] } } }`.

### Vitest scope

Vitest and `testFiles` have separate scopes. For example, `src/store.test-d.ts` gets Vitest rules and skips production-only test guards and default cleanup checks. Use `vitestExcludeFiles` for other test frameworks. Setting `testFiles` replaces the default globs.

### Rule overrides

Oxlint appends your `extends`, `ignorePatterns`, `jsPlugins`, and `overrides` to the preset's entries. Root `rules` and `options` override root defaults. Rules for directory-scoped framework plugins apply within their directories. Each plugin's `settings` merge at the top level.

File overrides take precedence over root rules. To check a project helper by name regardless of its module, scope `mts/require-disposable-using` to the tests that call it.

```ts
import { createOxlintConfig } from "@monke-together-strong/oxc-config/oxlint";

export default createOxlintConfig({
  overrides: [
    {
      files: ["tests/unit/**"],
      rules: {
        "mts/require-disposable-using": ["error", { functions: ["makeFixture"] }],
        "no-console": "error"
      }
    }
  ],
  rules: {
    "mts/no-test-sleep": ["error", { maxMs: 100 }]
  },
  testFiles: ["tests/**/*.{ts,tsx}"],
  vitestExcludeFiles: ["tests/e2e/**/*.{ts,tsx}"]
});
```
