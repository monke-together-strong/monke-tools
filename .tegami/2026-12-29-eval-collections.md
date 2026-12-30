---
packages:
  "@monke-together-strong/evals":
    type: minor
---

## Run shared and personal skill evals

Use `mts-evals affected` to run checks for a change or `mts-evals all` to run every registered suite. Team collections live in `evals.yaml`. Personal additions stay outside the checkout.

Edit cases in a sibling clone or a matching branch worktree and run the same command. Pass `--pinned` to reproduce the registered revisions.
