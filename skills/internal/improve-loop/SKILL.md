---
name: improve-loop
description: Find worthwhile codebase improvements and land PRs in waves.
disable-model-invocation: true
---

# Improve loop

Run one wave at a time. A wave includes every PR from one discovery pass, even across batches.

Identify the user's goal and define acceptance criteria. Ask if the goal is unclear. For [architecture](references/architecture.md) or [speed](references/speed.md), follow the matching reference throughout the wave.

## Discover candidates

Fetch the base branch and check open PRs and active worktrees for overlap. Defer conflicting work and report anything you couldn't inspect.

When testing independent candidates, use separate clean worktrees at the wave's base commit. Keep edits and builds out of the Source checkout.

For goals without a reference, find and test candidates against the acceptance criteria.

## Plan the PRs with council

If discovery yields nothing to review, [finish the wave](#finish-the-wave). Otherwise convene [$council smart](../council/SKILL.md) once with all candidate diffs, branches, results, and evidence.

Have every council member inspect all candidate changes together, compare each with the simplest existing solution, and check for conflicting assumptions and unsafe shortcuts. Council decides the final code plan:

- Which improvements to keep or drop
- What shared code to extract or rework into a common base or foundation PR
- Which benchmarks or helpers to keep or share
- The PR split and batch order
- Each PR's acceptance criteria

Council places each dependent PR in a later batch than all its prerequisites. It gives each PR that needs isolated verification its own batch.

If council proposes no PRs, [finish the wave](#finish-the-wave).

## Build and verify

Delegate each planned PR to [$implement](../implement/SKILL.md) on the implementer model (`mt models get implementer`) in a separate clean worktree at that PR's base. Run independent PRs in parallel and dependents in dependency order. Reuse verified experiment commits that fit council's plan.

Pass the checkout path, the starting commit as the review base, council's planned change, evidence, and that PR's acceptance criteria. From `mt models get reviewer`, pick the first model outside the implementer's model family. If none matches, use the first listed reviewer. Have the delegate run code review and code cleanup on that reviewer model. Require the reviewed branch, [review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff), and verification results.

Start independent PRs at the wave's base commit. For one direct prerequisite, use its branch tip. For several, use a branch that combines them all. Keep dependents local or in requested drafts targeting that base until their prerequisites land and pass verification.

For multiple PRs, merge the branches in dependency order in a disposable worktree. Run static checks and affected tests together. Fix blocking failures reproduced on the base branch in a separate PR first.

Before marking PRs ready, check the acceptance criteria and run any checks in the matching reference. Drop changes that no longer justify their cost.

## Wait for merge approval

If any PRs pass verification, publish the first batch with [$pr](../pr/SKILL.md), then run [$shepherd-pr](../shepherd-pr/SKILL.md) carrying each PR's review handoff. Stop shepherding at merge readiness, even after approval.

After any head change, [rerun affected checks](#build-and-verify), including combined and reference checks, before presenting the plan or merging.

If no PRs remain, [finish the wave](#finish-the-wave). Otherwise show the full plan, including dependents, evidence, and merge order. Wait for `merge` or `merge and continue`. Both approve only the current wave.

## Land the approved wave

1. Recheck each PR against the current base with `$shepherd-pr`. Merge in order, pinning each verified head. Follow the [merge checklist](../merge-pr/SKILL.md#checklist) through confirmation only.
2. Run [post-merge](../post-merge/SKILL.md) in the coordinator's thread for each batch, including partial batches. Skip the [handoff](../post-merge/SKILL.md#hand-off). Protect the coordinator's checkout and keep the thread open under its original name. Run shared checks once on the combined tip. Complete each PR's specific checks and cleanup.
3. Stop on failure. After verification passes, rebase each PR in the next batch onto the updated base, replaying only its own commits. Retarget any drafts for that batch, then [verify](#build-and-verify), publish, shepherd, and land it.

## Finish the wave

Report what landed and why other candidates were dropped or deferred. Remove disposable worktrees.

If the user approved this wave with `merge and continue`, proceed once all batches land and pass verification. Otherwise wait for `continue`.

Start one new wave on the updated base. Revisit rejected ideas only when the evidence changes. Wait for fresh merge approval.
