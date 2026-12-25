---
packages:
  "@monke-together-strong/oxc-config":
    type: patch
---

## Check temp directories created through a `promises` import

`mts/no-raw-temp-dir` and `mts/require-disposable-using` now cover calls through a named `promises` import, such as `import { promises as fs } from "node:fs"`. Tests that call `fs.mkdtemp` or leak `fs.mkdtempDisposable` this way can report new errors.
