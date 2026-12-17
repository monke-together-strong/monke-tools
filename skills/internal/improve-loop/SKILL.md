---
name: improve-loop
description: Find worthwhile codebase improvements and land PRs in waves.
disable-model-invocation: true
---

# Improve loop

Prepare one wave at a time. A wave includes all PRs from one discovery pass, even when they land in separate batches.

Identify the user's goal and how to verify it. Ask if the goal is unclear.

## Gather evidence

Fetch the base branch and check open PRs and active worktrees for overlap. Defer conflicting work and report anything you couldn't inspect. Start independent work in clean worktrees at the same base commit. Keep edits and builds out of the Source checkout.

For [architecture](references/architecture.md) or [speed](references/speed.md), follow only the matching reference throughout the wave. For other goals, find candidates and test them against the user's criteria.

## Plan the PRs with council

If there are no results to review, [finish the wave](#finish-the-wave).

Give [$council smart](../council/SKILL.md) all candidate results, evidence, and available branches together, even when no branch survives.

Have council compare candidates with the simplest existing solution and check for conflicting assumptions and unsafe shortcuts. Council decides what to keep, which shared code to rework, and how to split and order PRs, including any foundation PR.

Give PRs that need isolated verification their own batch. If planning or any later check leaves no PRs, [finish the wave](#finish-the-wave).

## Build and verify

Reuse verified work that fits council's plan. Build and test the remaining changes. Stack dependents on their foundation PR. Keep dependents local or in draft until the foundation and independent PRs land and pass verification.

For multiple PRs, merge the branches in dependency order in a disposable worktree. Run static checks and affected tests together. Fix blocking failures reproduced on the base branch in a separate PR first.

Before marking PRs ready, verify the outcome against the user's goal and run any checks specified in the matching reference.

## Wait for `go`

Publish the first batch with [$pr](../pr/SKILL.md). Use [$shepherd-pr](../shepherd-pr/SKILL.md) only to reach merge readiness. After fixes or rebases, repeat affected checks and drop changes that no longer justify their cost.

Show the user the full wave, including dependents, evidence, and merge order. Wait for `go` to merge the PRs in that plan.

## Land the approved wave

1. Recheck each PR against the current base. If a head changes, shepherd that PR again and rerun affected combined checks with the new head. Once checks pass, merge in order, pinning each PR to its reviewed head. Follow the [merge checklist](../merge-pr/SKILL.md#checklist) through confirmation only.
2. Run [post-merge](../post-merge/SKILL.md) in the coordinator's thread for each batch, including partial batches. Skip the [handoff](../post-merge/SKILL.md#hand-off) and protect the coordinator's checkout. Run shared checks once on the combined tip. Complete each PR's specific checks and cleanup.
3. Stop on failure. Once verification passes, rebase only the dependent commits onto the updated base. Retarget any dependent drafts, then publish, shepherd, and land the next batch.

## Finish the wave

Report what landed and why other candidates were dropped or deferred. Remove disposable worktrees and wait for `continue`.

On `continue`, start one new wave on the updated base. Revisit rejected ideas only when the evidence changes. Wait for a fresh `go` before merging.
