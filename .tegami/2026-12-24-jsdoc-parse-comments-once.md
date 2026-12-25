---
packages:
  "@monke-together-strong/oxc-config":
    type: patch
---

## Lint faster in files with many JSDoc comments

For each JSDoc block, `jsdoc-js/no-undefined-types` parsed every JSDoc comment in the file again. It now parses each comment once per file. A test file with 800 JSDoc blocks lints in 1.6 s instead of 30 s. Findings and fixes are unchanged.
