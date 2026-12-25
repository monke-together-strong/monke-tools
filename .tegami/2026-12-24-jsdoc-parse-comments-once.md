---
packages:
  "@monke-together-strong/oxc-config":
    type: patch
---

## Lint faster in files with many JSDoc comments

For each JSDoc block, `jsdoc-js/no-undefined-types` parsed every JSDoc comment in the file again. It now parses each comment once per file, so lint time no longer grows with the square of the number of blocks. Findings and fixes are unchanged.
