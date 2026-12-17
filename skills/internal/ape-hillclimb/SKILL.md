---
name: ape-hillclimb
description: Run hillclimb, rework the kept changes for production, and shepherd a verified PR.
disable-model-invocation: true
---

# Ape hillclimb

Run [hillclimb](../hillclimb/SKILL.md) in this thread or use the completed run the user names. If hillclimb kept no commits, return the report and stop.

## Rework the kept changes

Delegate to the first model from `mt models get performance` at its listed effort. If unavailable, stop and report it. In T3 Code, use `delegate_task` with `isolation: "worktree"`. Elsewhere, use a separate [worktree](../monke-worktrees/SKILL.md).

Pass the intended PR base SHA, hillclimb report, decision log, and original request for context. Authorize review subagents. Give the delegate these instructions.

- In the assigned checkout, start the production branch at the PR base SHA. Use that SHA as the review base.
- The [$implement](../implement/SKILL.md) work target is the simplest production fix that preserves the measured benefit of the kept changes. Exclude scratch scripts and logs.
- Return the checkout path, branch, and [review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff) without opening a PR.

## Verify and publish

Preserve the experiment commits and the reworked branch if review or verification stops the run. If the review handoff requires a user decision, ask the user before proceeding.

Before each push, including fixes and rebases, verify the reworked head against the current PR base in this thread. Run the regression gate and [paired benchmarks](../../references/imported/benchmark-checklist/MAIN.md) with the frozen harness. Confirm the harness measures the intended commit on each run.

If the result fails the user's criteria or [hillclimb's keep criteria](../hillclimb/SKILL.md#4-loop-one-hypothesis-at-a-time), stop and report the failure.

From the reworked checkout, open the PR with [$pr](../pr/SKILL.md). Run [$shepherd-pr](../shepherd-pr/SKILL.md) with the review handoff. After each verified push, update the PR body with the paired benchmark result. Report how the final gain compares with the experiment.
