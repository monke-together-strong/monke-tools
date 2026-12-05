---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

## Run anti-slop rules from the maintained @nkzw fork

`createOxlintConfig` now runs the 12 anti-slop rules that `@nkzw/oxlint-config` maintains from its `quality` plugin instead of Ultracite's bundled copy. The fork fixes type-resolution bugs that hid unknown values in generic dictionary interfaces and reported dictionaries behind shadowed type names. These rules now report as `quality/*` instead of `anti-slop/*`. Rules only anti-slop provides keep their `anti-slop/*` names.

The preset also enables `no-useless-assignment`, `promise/no-return-in-finally`, and `import/export`.

When you upgrade, rename `anti-slop/<rule>` to `quality/<rule>` in rule overrides and suppression comments for the moved rules. Expect new `quality/no-unsafe-dictionary-type` and `quality/no-known-value-widening` reports where the old copy missed them, and fix any values that are assigned and then overwritten before being read.
