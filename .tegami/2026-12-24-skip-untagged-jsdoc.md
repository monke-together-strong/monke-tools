---
packages:
  "@monke-together-strong/oxc-config":
    type: patch
---

## Lint faster in files without JSDoc tags

`jsdoc-js/no-undefined-types` looked up a JSDoc comment for every syntax node in every file. It now runs only in files where a JSDoc comment, including a `//*` line comment, contains `@`, because it reports only tags and inline links.

An invalid `settings.jsdoc.preferredTypes` value is now reported only in those files.
