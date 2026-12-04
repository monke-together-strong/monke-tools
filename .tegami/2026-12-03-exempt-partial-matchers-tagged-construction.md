---
packages:
  "@monke-together-strong/oxc-config":
    type: patch
---

### Exempt partial assertion patterns in `no-manual-tagged-construction`

Allow literal `_tag` pattern objects (including nested object and array patterns) passed to `toMatchObject`, `objectContaining`, `Match.when`, and `Match.not` in `anti-slop-effect/no-manual-tagged-construction`. Full-equality assertions such as `toEqual`, `toStrictEqual`, and `toContainEqual` continue to require real constructors.
