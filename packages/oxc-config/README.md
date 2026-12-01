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
bun add -D @monke-together-strong/oxc-config oxfmt oxlint oxlint-tsgolint
```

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

- Enables type-aware linting and TypeScript type checking, and rejects console calls and direct environment access so environment variables are read and validated through a centralized configuration boundary.
- Uses `eslint-plugin-perfectionist` to sort object literals, destructuring, object types, interfaces, JSX props, enums, and heritage clauses while treating comments as intentional object and enum partitions, and disables Ultracite's `sort-keys` rule.
- Disables anti-slop's `no-array-filter-map` because its suggested `flatMap` and iterator-helper rewrites run slower than `filter().map()` on Bun.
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

### Framework presets

`frameworks` enables Ultracite's React, TanStack, and shadcn presets and React Doctor's rules in the listed directories, relative to the config. `"."` covers the whole repository.

```ts
export default createOxlintConfig({
  frameworks: {
    react: ["apps/web"],
    "react-doctor": ["apps/web"],
    shadcn: ["apps/web"],
    tanstack: ["apps/web"]
  },
  rules: {
    "shadcn/no-raw-colors": ["error", { allow: ["text-body"] }]
  }
});
```

Install `@shadcn/lint` for `shadcn` and `oxlint-plugin-react-doctor` for `react-doctor`. React Doctor's TanStack rules apply where the `react-doctor` and `tanstack` scopes overlap.

`createOxlintConfig` throws when the root or a workspace `package.json` depends on one of these packages without a matching `frameworks` entry:

- `react`, `@tanstack/react-router`, and `@tanstack/react-start` require the framework to cover the package that depends on them.
- `@shadcn/lint` and `oxlint-plugin-react-doctor` require the framework to list at least one directory.

Workspaces come from `workspaces` in `package.json` and `packages` in `pnpm-workspace.yaml`. Set a framework to `false` to decline it. The check reads manifests from `root`, which defaults to the nearest directory at or above the working directory that contains `.git`. If the config is not at the repository root, pass its directory as `root`.

Root `rules` for a directory-scoped framework's plugins, such as `react/*` or `shadcn/*`, apply inside its directories. When `react` is directory-scoped, an `overrides` entry that changes `react/*`, `react-perf/*`, or `jsx-a11y/*` rules must list those plugins in `plugins`. Otherwise Oxlint ignores the change.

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

`extends`, `ignorePatterns`, `jsPlugins`, and `overrides` append after the preset's values. Consumer `rules`, `options`, and `settings` override the preset's defaults. Passing `testFiles` replaces the default test-file list. Other Oxlint fields pass through at the root.

The presets are published on public npm under the MIT license.
