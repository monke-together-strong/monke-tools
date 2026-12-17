---
name: improve-loop
description: Find worthwhile codebase improvements and land PRs in waves.
disable-model-invocation: true
---

# Improve loop

A wave starts with discovery on the latest base branch and ends when the merged changes pass verification.

`$improve-loop speed, 2 waves, ask before merging`

Use only the permissions and PR or wave limits in the current request. `autonomous` lets you proceed between waves. Merges and fresh threads each require separate authorization.

## Discover

Fetch the base branch and start clean worktrees at the same commit. Keep edits and builds out of the Source checkout. Check open PRs and active worktrees for overlap. Defer conflicting work and report anything you couldn't inspect.

Use the requested focus. Ask if it's unclear.

- **Architecture.** Follow [Explore](../../imported/improve-codebase-architecture/SKILL.md#1-explore). Pursue only `Strong` candidates backed by actual callers, change history, or a reproduction. Skip the report and grilling unless requested.
- **Speed.** Follow [speed discovery](SPEED-DISCOVERY.md) to find bottlenecks, choose the method, and measure the result.
- **Custom.** Define an observable outcome for the user's goal and test it.

## Choose and implement

Have an independent reviewer challenge the proposed changes against the simplest existing solution. Narrow or drop changes whose benefit doesn't justify their cost.

Group tightly coupled changes in one PR. Delegate independent PRs in parallel in separate worktrees with clear file ownership. Use [$implement](../implement/SKILL.md) unless the focus calls for another method. Have delegates return committed branches for batch review. Open draft PRs early when CI helps.

## Review the batch

For related PRs, run a [smart council](../council/SKILL.md) over the whole batch. Look for duplicated logic, conflicting assumptions, and shortcuts that compromise correctness. For independent work, use each branch's own review.

If several PRs introduce the same logic, extract it into a foundation PR and stack dependents on it. Land the foundation and independent PRs first. Keep dependents local or in draft until that batch passes verification. If a failure also blocks the base branch, fix it in a separate PR first.

For multiple PRs, merge the branches in dependency order in a disposable worktree. Run static checks and affected tests together. For speed, benchmark the combined result. Resolve interactions before marking PRs ready.

## Shepherd and land

Publish each batch with [$pr](../pr/SKILL.md). Tell [$shepherd-pr](../shepherd-pr/SKILL.md) to stop at merge readiness, even with standing merge approval. After fixes or rebases, repeat affected checks and reassess the benefit. Drop changes that no longer justify their cost.

Merge only with user authorization. Under `auto-merge clean`, ask separately about behavior changes, large refactors, and newly discovered bugs. Give any PR that needs isolated verification its own batch.

1. Use the [merge checklist](../merge-pr/SKILL.md#checklist) through merge confirmation only. Merge one PR at a time, pinned to the reviewed and authorized head. Recheck remaining PRs against the updated base. If a head changes, shepherd it again and confirm authorization still applies.
2. When the batch ends or stops early, run [post-merge](../post-merge/SKILL.md) for all landed PRs in the coordinator's thread. Skip the [handoff](../post-merge/SKILL.md#hand-off) and protect the coordinator's checkout from cleanup and branch switches. Run shared checks once on the combined tip. Complete each PR's specific checks and cleanup.
3. Stop on failure. Wait for all required checks to pass before rebasing dependents onto the updated base. Publish, shepherd, and land them as the next batch.

## Repeat

Report landed PRs, evidence, and reasons for dropping or deferring work. Remove disposable worktrees. Carry these notes into the next wave so rejected ideas stay closed until the evidence changes.

Rescan the updated base while the request covers more waves and worthwhile work remains. Stop at the user's limits, when progress is blocked, or when no candidate justifies another PR.
