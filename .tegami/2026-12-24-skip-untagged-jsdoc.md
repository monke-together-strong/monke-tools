---
packages:
  "@monke-together-strong/oxc-config":
    type: patch
---

## Lint faster in files without JSDoc tags

`jsdoc-js/no-undefined-types` looked up a JSDoc comment for every syntax node in every file. It now runs only in files where a JSDoc comment contains a tag or an inline link, the only places it reports. Findings are unchanged.
