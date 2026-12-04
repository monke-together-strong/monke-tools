---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

## Detect framework presets automatically

`createOxlintConfig` now detects framework presets from package dependencies and `components.json` at the repository root and in workspace packages. The package includes `@shadcn/lint` and `oxlint-plugin-react-doctor` as dependencies. `createOxlintConfig` no longer accepts `frameworks`, and the `oxlint` entry point no longer exports `Framework` or `FrameworkScopes`. Consumer `settings` now merges each plugin's top-level properties over preset defaults instead of replacing the plugin's settings object.

When you upgrade, remove `frameworks` from your `createOxlintConfig` calls and delete `@shadcn/lint` and `oxlint-plugin-react-doctor` from your `devDependencies`. Detected presets cannot be disabled, so use `rules` or `overrides` to tune individual rules.
