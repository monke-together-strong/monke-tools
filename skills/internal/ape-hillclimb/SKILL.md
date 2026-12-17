---
name: ape-hillclimb
description: Rework hillclimb results and shepherd a verified PR.
disable-model-invocation: true
---

1. Run [hillclimb](../hillclimb/SKILL.md) or reuse the named run. Stop if nothing was kept.
2. Delegate to the first model from `mt models get performance` at its listed effort. Use an isolated [worktree](../monke-worktrees/SKILL.md) (`isolation: "worktree"` in T3). Include the request, report, and PR base SHA.

   > Rework the kept changes with [$implement](../implement/SKILL.md). Preserve the measured gain. Start and review from the PR base SHA. Review subagents are allowed. Return the checkout and [review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff) without publishing.

3. Before each push, run the regression gate and [benchmark](../../references/imported/benchmark-checklist/MAIN.md) the reworked head against the current base with the frozen harness. Stop on failed [keep criteria](../hillclimb/SKILL.md#4-loop-one-hypothesis-at-a-time) or unresolved review decisions.
4. From the verified checkout, run [$pr](../pr/SKILL.md), then [$shepherd-pr](../shepherd-pr/SKILL.md) with the handoff. Refresh the PR body's benchmark result after each push.
