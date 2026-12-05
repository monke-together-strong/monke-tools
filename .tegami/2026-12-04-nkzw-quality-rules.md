---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

## Load anti-slop rules from `@nkzw/oxlint-config`

`createOxlintConfig` now loads 12 anti-slop rules from `@nkzw/oxlint-config`'s `quality` plugin instead of Ultracite's bundled `anti-slop` copy. `quality/no-array-filter-map` and `quality/no-conditional-empty-object-spread` remain disabled. The `quality` plugin fixes type-resolution bugs in `no-unsafe-dictionary-type` and `no-known-value-widening` that caused missed reports and false positives. The moved rules now use `quality/*` names instead of `anti-slop/*`, and the remaining Ultracite `anti-slop` rules keep their `anti-slop/*` names.

The preset also enables `no-useless-assignment`, `promise/no-return-in-finally`, and `import/export`.

When you upgrade, rename `anti-slop/<rule>` to `quality/<rule>` in rule overrides and suppression comments for the moved rules. Expect new `quality/no-unsafe-dictionary-type` and `quality/no-known-value-widening` reports where Ultracite's copy missed them.
