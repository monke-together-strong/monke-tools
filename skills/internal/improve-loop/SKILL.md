---
name: improve-loop
description: Find worthwhile codebase improvements and land PRs in waves.
disable-model-invocation: true
---

# Improve loop

A wave starts with discovery on the latest base branch and ends when the merged changes pass verification.

Identify the user's goal and how to verify it. Ask if the goal is unclear. For [architecture](references/architecture.md) or [speed](references/speed.md), follow only the matching reference throughout the wave.

Use only the permissions and PR or wave limits in the current request. `autonomous` lets you proceed between waves. Merges and fresh threads each require separate authorization.

## Discover and test candidates

Fetch the base branch and start clean worktrees at the same commit. Keep edits and builds out of the Source checkout. Check open PRs and active worktrees for overlap. Defer conflicting work and report anything you couldn't inspect.

Find candidates that address the goal. Have an independent reviewer compare each with the simplest existing solution. Delegate promising candidates in parallel, each in a separate worktree. Pass the goal, how to verify it, and any matching reference. Have each delegate test its candidate and return a branch with evidence.

## Plan the PRs with council

Have [$council smart](../council/SKILL.md) review all branches and their evidence together. Ask it to check for conflicting assumptions and unsafe shortcuts, then decide what to keep and which shared code to rework. Have council plan the PRs and merge order, including any foundation PR and its dependents.

## Build and verify

Have delegates build and test the agreed PRs. If the plan calls for a foundation PR, build it first and stack dependents on it. Keep dependents local or in draft until the foundation and independent PRs land and pass verification.

For multiple PRs, merge the branches in dependency order in a disposable worktree. Run static checks and affected tests together. Fix blocking failures reproduced on the base branch in a separate PR first.

Before marking PRs ready, verify the outcome against the user's goal and run any checks specified in the matching reference.

## Shepherd and land

Publish each batch with [$pr](../pr/SKILL.md). Tell [$shepherd-pr](../shepherd-pr/SKILL.md) to stop at merge readiness, even with standing merge approval. After fixes or rebases, repeat affected checks and reassess the benefit. Drop changes that no longer justify their cost.

Merge only with user authorization. Under `auto-merge clean`, ask separately about behavior changes, large refactors, and newly discovered bugs. Give any PR that needs isolated verification its own batch.

1. Use the [merge checklist](../merge-pr/SKILL.md#checklist) through merge confirmation only. Merge one PR at a time, pinned to the reviewed and authorized head. Recheck remaining PRs against the updated base. If a head changes, shepherd it again and confirm authorization still applies.
2. When the batch ends or stops early, run [post-merge](../post-merge/SKILL.md) for all landed PRs in the coordinator's thread. Skip the [handoff](../post-merge/SKILL.md#hand-off) and protect the coordinator's checkout from cleanup and branch switches. Run shared checks once on the combined tip. Complete each PR's specific checks and cleanup.
3. Stop on failure. Wait for all required checks to pass before rebasing dependents onto the updated base. Publish, shepherd, and land them as the next batch.

## Repeat

Report landed PRs, evidence, and reasons for dropping or deferring work. Remove disposable worktrees. Carry these notes into the next wave so rejected ideas stay closed until the evidence changes.

Rescan the updated base while the request covers more waves and worthwhile work remains. Stop at the user's limits, when progress is blocked, or when no candidate justifies another PR.
