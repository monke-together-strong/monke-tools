---
name: ship-spec
description: Ship an agreed Spec, given as its URL or the thread that agreed it, through implementation, independent review, PR creation, and shepherding. Use when asked to ship a Spec or the work agreed in a thread.
---

# Ship a Spec

1. Read the supplied Spec or source thread, and any Spec it links. Use the
   agreed requirements and acceptance criteria as the Spec.
2. Prepare the implementation checkout with `$monke-worktrees`:
   - If already running inside a dedicated worktree for the Spec, run
     `mt materialize` there when the repo has `monke.yml` instead of spawning a
     second worktree.
   - Otherwise run `mt spawn <repo-conforming-branch-name>` (if the Spec names a
     `Working branch:`, start from that branch or spawn it directly so its
     committed docs are included) and use the returned checkout path.
3. Run `$implement <Spec URL or source thread reference>` directly.
   - If `$implement` stops after setup, planning, or branch creation without
     commits and verification, treat it as incomplete and resume or report the
     blocker.
4. After implementation, code review, and fixes finish, delegate
   [$autoreview](../../imported/autoreview/SKILL.md) on the committed HEAD from
   this thread to a subagent on the reviewer model (`mt models get reviewer`),
   passing the recorded review base and the compact triage ledger from
   `$implement`. Keep the `autoreview` CLI's default engine, model, and effort
   instead of overriding them with the reviewer model. Always run AutoReview. Do
   not treat `$implement`, `$code-review`, tests, or lint as a substitute.

   When the Spec changes observable user, CLI, API, UI, or generated-artifact
   behavior, delegate
   [$behavior-validator](../../imported/behavior-validator/SKILL.md)
   concurrently from this thread to a fresh source-blind subagent on the
   reviewer model, using the Spec as the behavior contract (do not pass the
   triage ledger). Skip behavior validation for pure internal refactors,
   doc-only Specs, or config-only Specs, and note the skip reason. Freshness
   applies to agent context. Select and own the validation environment in this
   thread, reuse suitable runtimes and fixtures, and confirm the code version
   under test. Create new environments only when the contract or isolation
   requires them, and clean up temporary resources after validation. Do not
   treat tests or implementation screenshots as a substitute when behavior
   validation applies.

   Resolve findings and verify completion using
   [Review fixes](../../references/internal/REVIEW_FIXES.md), continuing the
   [Review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff)
   state from `$implement`.
5. Create the PR with `$pr` and shepherd it with `$shepherd-pr`, carrying over
   the [Review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff)
   state.
