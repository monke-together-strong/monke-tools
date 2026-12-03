---
packages:
  "@monke-together-strong/oxc-config":
    type: patch
---

### Move Effect test exemptions to consumer tsconfigs

`effect.json` no longer ships per-file `overrides`. `@effect/language-service` resolves override `include` globs relative to the tsconfig that declares them, so the preset's test-file exemptions resolved inside `node_modules` and never matched consumer files. Declare per-file overrides in your own tsconfig; the README shows the test exemptions.
