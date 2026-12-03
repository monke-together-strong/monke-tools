---
packages:
  "@monke-together-strong/oxc-config":
    type: patch
---

### Move Effect test exemptions to consumer tsconfigs

Remove per-file `overrides` from `effect.json`. `@effect/language-service` resolves override `include` globs relative to the tsconfig that declares them. The test exemptions in `effect.json` resolved inside `node_modules` and never matched consumer files. Declare per-file `overrides` in your tsconfig. See `README.md` for a test-exemption example.
