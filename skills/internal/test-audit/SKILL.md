---
name: test-audit
description: "Audit or clean up existing tests with mutation proof, repairing weak assertions and removing redundant tests and test-only production seams."
argument-hint: "[path]"
disable-model-invocation: true
---

# Test audit

Apply [testing standards](../../references/internal/TESTING_STANDARDS.md) in owner batches. Contract coverage outranks reduction goals. Keep discovery read-only. Both modes complete steps 1–3 and report findings before editing. Only cleanup applies changes.

## 1. Baseline

Pin a commit and record:

- Test and support LOC separately, counting shared support once.
- Separate counts for declarations and expanded runner cases.
- Pass or fail for every in-scope test file. Reproduce and report baseline failures separately. Keep those tests.
- Any reduction target and baseline in the requested units.

## 2. Ledger

Read the full tests, siblings, overlapping coverage, production owner, entry points, callers, and callees. Check CI routing, Git history, and applicable repo instructions. Verify dependency claims against source and types.

Record each declaration's exact name, location, detectable failure, and one mark. Split `it.each` rows only when their marks differ.

Check each declaration for `F` first. Trace each assertion from its source through helpers, fixtures, mocks, parsers, and schemas to the observable result. Name the regression it most likely misses.

- `R` — Retain. Name the contract and bug caught. Note any file move.
- `F` — Keep the contract. Repair assertions that miss the regression or break on a behavior-preserving refactor.
- `C` — Consolidate. Name the owner that absorbs the assertion.
- `D` — Delete. Cite remaining proof. Omit the failure, keeper, and probe only if you show no contract exists. Mark weak coverage of a real contract `F`.
- `F+C` — Repair and consolidate. Both requirements apply.

For `F`, `C`, and `D`, record the test's purpose, the seam's non-test callers, stronger proof or why none is needed, possible deletions, risk, and a focused validation command.

In a second read-only pass, group tests by contract across layers. Look for duplicate coverage, repeated setup, redundant rows, and removable test-only seams. Correct the ledger and choose one **keeper** suite per contract. Prefer real transport with a fake network over a mocked collaborator.

For each contract under `C` or `D`, compare the original with its keeper. Preserve every meaningful input, state, ordering, or boundary difference or retain the test. Name a regression per distinction and justify grouping equivalent rows.

## 3. Preservation proof

Probe in a throwaway Session via `$monke-worktrees`, never in the user's checkout. Restore production source byte for byte after each probe. After the last probe, save results and run `mt chop`.

- **`C` and `D`** — Build keeper changes in the probe worktree first. For each distinct behavior the original catches, mutate the production owner to break only that behavior. The original and keeper must both pass without the mutation and fail for the intended reason with it. Equivalent rows can share a probe.
  - To prove a timeframe change at an unchanged price, ignore only same-price updates. Disabling all updates would also break the price-change case.
- **`F`** — Introduce the missed regression and confirm the original test passes. For refactor coupling, confirm a behavior-preserving change fails the test.
- **`F+C`** — Use `C` probes for existing coverage. Verify the keeper reverses the `F` result for the gap.

Check for lost coverage and assertions that cannot fail. Downgrade unproven `C` or `D` to `R` or `F`, and unproven `F` to `R`.

Repeat discovery and proof in full passes.

- **With a reduction goal**, stop when proven changes meet it or a pass finds no further safe reductions.
- **Without a goal**, stop when a pass finds no new safe repairs, consolidations, or deletions.

## 4. Cleanup only

- Repair each `F`. Rerun its probe to confirm the test fails on the regression or passes after the refactor.
- Apply proven consolidations and deletions. Move retained regressions to their owner. Remove obsolete paths and test-only injection parameters, getters, reset exports, and indirection.
- Prefer net-negative production LOC. Keep uncertain cases. Never replace behavioral proof with implementation tests.
- Fix baseline failures only when asked, at the owner in a separate commit. Revert the fix in a control run to demonstrate the old behavior.

**Independent review.** With a reduction goal, have a fresh subagent review all edits against the pinned baseline. Otherwise, require this review only for substantial or risky edits, such as consolidation across owners or layers, or changes to shared fixtures or production seams.

Have the reviewer check the full diff for lost distinctions, test interference, and broken callers or outputs. Fix gaps or restore tests and seams. Rerun affected probes and update the ledger. If fixes leave the goal unmet, resume discovery and review new edits unless safe reductions are exhausted.

## 5. Validate and report

In both modes, run:

- Owner and sibling tests. If a source grep or plan assertion was removed, exercise the owning executable or a dry run.
- Targeted format, lint, typecheck, and the repo's dead-code checks where available.
- `git diff --check` and `git diff --numstat`.

Save the full ledger outside the diff and link it. In chat, summarize `R` rows and report:

- Full evidence for `F`, `C`, and `D`, including causes, proof, and cost.
- Removed categories and seams, retained false positives, and follow-ups.
- Production, test, and support LOC separately.
- For reduction goals, report proven potential savings from the audit ledger or actual cleanup reductions in the original units. Explain any shortfall.

Commit, push, or open a PR only with task authority. Open PRs with `$pr`.
