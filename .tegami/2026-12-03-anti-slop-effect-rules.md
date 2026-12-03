---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

### Add anti-slop-effect rules to Effect preset

Bundle the `anti-slop-effect` Oxlint plugin vendored from `dmmulroy/anti-slop` (MIT) and enable all five rules at `"error"` inside `frameworks.effect`:

- `anti-slop-effect/no-manual-effect-error-tag`
- `anti-slop-effect/no-manual-tag-comparison`
- `anti-slop-effect/no-manual-tagged-construction`
- `anti-slop-effect/no-service-constructor-imports`
- `anti-slop-effect/prefer-effect-match`

Root `rules` overrides for directory-scoped JS plugins (`anti-slop-effect/*`, `react-doctor/*`, and `shadcn/*`) now apply only inside their framework's directories.
