---
name: improve-loop
description: Find worthwhile codebase improvements and land PRs in waves.
disable-model-invocation: true
---

# Improve loop

Prepare one wave at a time. A wave includes all PRs from one discovery pass, even when they land in separate batches.

Identify the user's goal and how to verify it. Ask if the goal is unclear. For [architecture](references/architecture.md) or [speed](references/speed.md), follow only the matching reference throughout the wave.

## Discover and test candidates

Fetch the base branch and start clean worktrees at the same commit. Keep edits and builds out of the Source checkout. Check open PRs and active worktrees for overlap. Defer conflicting work and report anything you couldn't inspect.

Find candidates that address the goal. Have an independent reviewer compare each with the simplest existing solution. Delegate promising candidates in parallel, each in a separate worktree. Pass the goal, how to verify it, and any matching reference. Have each delegate test its candidate and return a branch with evidence.

## Plan the PRs with council

Have [$council smart](../council/SKILL.md) review all branches and their evidence together. Ask it to check for conflicting assumptions and unsafe shortcuts, then decide what to keep and which shared code to rework. Have council plan the PRs and merge order, including any foundation PR and its dependents. Give PRs that need isolated verification their own batch.

## Build and verify

Have delegates build and test the agreed PRs. If the plan calls for a foundation PR, build it first and stack dependents on it. Keep dependents local or in draft until the foundation and independent PRs land and pass verification.

For multiple PRs, merge the branches in dependency order in a disposable worktree. Run static checks and affected tests together. Fix blocking failures reproduced on the base branch in a separate PR first.

Before marking PRs ready, verify the outcome against the user's goal and run any checks specified in the matching reference.

## Wait for `go`

Publish the first batch with [$pr](../pr/SKILL.md). Use [$shepherd-pr](../shepherd-pr/SKILL.md) only to reach merge readiness. After fixes or rebases, repeat affected checks and drop changes that no longer justify their cost.

If no PR remains, report why and stop. Otherwise show the user the full wave, including dependents, evidence, and merge order. Wait for `go` to merge the PRs in that plan.

## Land the approved wave

1. Recheck each PR against the current base. If a head changes, shepherd that PR again and rerun affected combined checks with the new head. Once checks pass, merge in order, pinning each PR to its reviewed head. Follow the [merge checklist](../merge-pr/SKILL.md#checklist) through confirmation only.
2. Run [post-merge](../post-merge/SKILL.md) in the coordinator's thread for each batch, including partial batches. Skip the [handoff](../post-merge/SKILL.md#hand-off) and protect the coordinator's checkout. Run shared checks once on the combined tip. Complete each PR's specific checks and cleanup.
3. Stop on failure. Once verification passes, rebase dependents onto the updated base, then publish, shepherd, and land the next batch.

## Wait for `continue`

Report what landed and why other candidates were dropped or deferred. Remove disposable worktrees and stop.

On `continue`, start one new wave on the updated base. Revisit rejected ideas only when the evidence changes. Wait for a fresh `go` before merging.
