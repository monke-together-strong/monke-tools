---
packages:
  "@monke-together-strong/evals":
    type: minor
---

## Follow the latest evals by default

`rev` is now optional in `evals.yaml` and `mts-evals add`. Without it, each run uses the latest commit on the collection's default branch and prints which one. Offline runs use the last commit fetched. Set `rev` to stay on one commit.

Earlier versions reject an `evals.yaml` entry without `rev`.
