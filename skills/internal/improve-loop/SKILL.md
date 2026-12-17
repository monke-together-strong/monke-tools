---
name: improve-loop
description: Find worthwhile codebase improvements and land PRs in waves.
disable-model-invocation: true
---

# Improve loop

Run one wave at a time. A wave includes every PR from one discovery pass, even across batches.

Identify the user's goal. Ask if it's unclear. For [architecture](references/architecture.md) or [speed](references/speed.md), follow the matching reference throughout the wave.

## Discover candidates

Fetch the base branch and check open PRs and active worktrees for overlap. Defer conflicting work and report anything you couldn't inspect.

Start independent candidates for the wave in separate clean worktrees at the same base commit. Keep edits and builds out of the Source checkout.

For goals without a reference, define acceptance criteria, then find and test candidates against them.

## Plan the PRs with council

If discovery yields nothing to review, [finish the wave](#finish-the-wave). Otherwise give [$council smart](../council/SKILL.md) all candidate results, evidence, and any branches together.

Ask council to compare candidates with the simplest existing solution and check for conflicting assumptions and unsafe shortcuts. Have it decide what to keep, which shared code to rework, and how to split and order PRs, including any foundation PR.

If council proposes no PRs, [finish the wave](#finish-the-wave). Give PRs that need isolated verification their own batch.

## Build and verify

Reuse verified work that fits council's plan. Build and test the remaining changes. Stack dependents on the foundation branch and target it with any requested drafts. Keep dependents local or in those drafts until the foundation and independent PRs land and pass verification.

For multiple PRs, merge the branches in dependency order in a disposable worktree. Run static checks and affected tests together. Fix blocking failures reproduced on the base branch in a separate PR first.

Before marking PRs ready, verify the goal and run any checks in the matching reference. Drop changes that no longer justify their cost.

## Wait for `go`

If any PRs pass verification, publish the first batch with [$pr](../pr/SKILL.md), then run [$shepherd-pr](../shepherd-pr/SKILL.md). Stop shepherding at merge readiness, even after `go`.

After any head change, [rerun affected checks](#build-and-verify), including combined and reference checks, before presenting the plan or merging.

If no PRs remain, [finish the wave](#finish-the-wave). Otherwise show the full plan, including dependents, evidence, and merge order. Wait for `go` to merge the planned PRs.

## Land the approved wave

1. Recheck each PR against the current base with `$shepherd-pr`. If a head has changed since verification, [verify it again](#build-and-verify). Merge in order, pinning each verified head. Follow the [merge checklist](../merge-pr/SKILL.md#checklist) through confirmation only.
2. Run [post-merge](../post-merge/SKILL.md) in the coordinator's thread for each batch, including partial batches. Skip the [handoff](../post-merge/SKILL.md#hand-off). Protect the coordinator's checkout and keep the thread open under its original name. Run shared checks once on the combined tip. Complete each PR's specific checks and cleanup.
3. Stop on failure. After verification passes, rebase only the dependent commits onto the updated base and retarget any drafts. [Verify](#build-and-verify), publish, shepherd, and land the next batch.

## Finish the wave

Report what landed and why other candidates were dropped or deferred. Remove disposable worktrees and wait for `continue`.

On `continue`, start one new wave on the updated base. Revisit rejected ideas only when the evidence changes. Wait for a fresh `go` before merging.
