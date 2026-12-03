---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

### Add Effect framework preset and tsconfig

Add `effect` to `createOxlintConfig`'s `frameworks` option and export `@monke-together-strong/oxc-config/effect.json` for `@effect/tsgo` diagnostics.

Inside directories covered by `frameworks.effect`, the preset configures `func-names` to allow anonymous generators, disables `typescript/no-invalid-void-type`, `unicorn/throw-new-error`, `unicorn/no-array-for-each`, and `unicorn/no-array-method-this-argument`, exempts `Effect.all`, `Effect.allWith`, `Schema.*` calls, and standalone `Schema.*` field objects from `perfectionist/sort-objects`, and sets `vitest/consistent-test-it` to prefer `it`. `createOxlintConfig` now requires `frameworks.effect` (or `effect: false`) whenever the root or a workspace `package.json` depends on `effect`.

In the base config for all repositories, disable `no-redeclare` so companion value and type declarations (`Schema`, Zod, `as const` objects) are allowed while TypeScript checks real redeclarations. Drop `oxlint-tsgolint` from `peerDependencies` because Vite+ 1.7+ uses `tsrs` for type-aware linting.
