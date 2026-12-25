---
packages:
  "@monke-together-strong/oxc-config":
    type: patch
---

## Recognize fake timers set in `test.beforeEach`

`mts/no-test-sleep` now exempts global `setTimeout` promises when `test.beforeEach` or `test.beforeAll` enables fake timers. Before, only the bare `beforeEach` and `beforeAll` hooks counted.
