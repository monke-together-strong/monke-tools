# Basic implementation

Use this workflow for direct work, a Spec without attached tickets, or one ticket of a
larger Spec. Implement the Work target's scope and acceptance criteria.

Before editing, resolve the user-supplied review base or current `HEAD` to its
full commit SHA. Keep this review base for the implementation and its fixes.

Use `$tdd` where possible at pre-agreed seams, following [testing standards](../../references/internal/TESTING_STANDARDS.md). Run focused tests, typechecking,
and linting for the changed scope as you work, following the repo's instructions.

Commit the task's changes before review, preserving unrelated checkout edits.

Read [Review fixes](../../references/internal/REVIEW_FIXES.md) before review so
requirements, the compact triage ledger, and the shared round count start at
Round 1. Run `$code-review <review base> <Work target>` (omitting the target
when absent) directly from the implementation agent, giving reviewers the
absolute checkout path.

Return the [Review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff)
fields, a concise verification summary, and any remaining integration work.
