---
packages:
  "@monke-together-strong/evals":
    type: patch
---

## Ignore non-repository `.git` directories for eval storage

`mts-evals` no longer refuses eval storage when an ancestor directory contains a non-repository `.git` directory, such as the one GitKraken leaves in the home directory.
