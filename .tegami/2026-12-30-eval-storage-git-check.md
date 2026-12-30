---
packages:
  "@monke-together-strong/evals":
    type: patch
---

## Allow eval storage below a stray `.git` directory

`mts-evals` no longer refuses its storage when a parent directory contains a `.git` directory that is not a repository, such as the one GitKraken leaves in the home directory.
