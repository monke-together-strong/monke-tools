---
packages:
  "@monke-together-strong/evals":
    type: minor
---

## Run one eval suite

Use `mts-evals all --suite <name>` to run one suite and its judge controls. Use `mts-evals affected --suite <name>` to run it only when affected by changes. Both commands reject unknown names, including in previews.
