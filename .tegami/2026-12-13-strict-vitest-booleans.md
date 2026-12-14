---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

## Require exact boolean assertions in Vitest

The Vitest preset now enables `vitest/prefer-strict-boolean-matchers` and disables `vitest/prefer-to-be-truthy` and `vitest/prefer-to-be-falsy`.

Use `.toBe(true)` or `.toBe(false)` for booleans. Review automated fixes carefully. Oxlint can replace `.toBeTruthy()` with `.toBe(true)` even for a string ID. Use `expect(id).toMatch(/\S/u)` to check that an ID contains a non-whitespace character.
