---
packages:
  "@monke-together-strong/oxc-config":
    type: patch
---

## Correct the standalone install and `playwrightFiles` docs

The README now includes `oxlint-tsgolint` in the standalone install command, because the preset enables type-aware rules by default and Oxlint stops without a type-aware linter. The README and the `playwrightFiles` JSDoc now say that files under `e2e` directories skip the production-only test guards even when `playwrightFiles` replaces those paths or is `[]`.
