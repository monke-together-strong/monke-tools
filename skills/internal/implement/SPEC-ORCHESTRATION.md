# Spec orchestration

For a Spec with implementation tickets, coordinate the whole Spec on one
integration branch. Each worker runs `$implement` and owns its ticket's
implementation, code review, and fixes.

## Process

1. Use the Spec and its tickets to map dependencies.
   Tickets without blockers are ready immediately. Others are ready once
   all blockers are complete and integrated.
2. (Optional) Use an exploration subagent for codebase or documentation research
   shared by the tickets. Save its notes outside the repo, accessible to future
   implementers, and pass a pointer to them.
3. Before starting tickets, identify the user-supplied review base or the
   branch point from the intended PR base. Resolve and record its full commit
   SHA with `git rev-parse <review base>^{commit}`. Stop to ask if none can be
   identified.
4. Launch a fresh implementer subagent for each ready ticket with the
   [delegation prompt](#delegation-prompt). Run them concurrently in the
   background where possible.
   One worker may use the current checkout and branch. Give each additional
   concurrent worker its own worktree and branch from an integration commit
   containing its dependencies. Only the assigned worker may change its
   checkout during implementation and review. In repos with `monke.yml`,
   workers prepare isolated T3 worktrees with
   [$monke-worktrees](../monke-worktrees/SKILL.md).
5. After a worker finishes implementation, review, and fixes, collect its
   [Review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff),
   concise verification summary, and remaining integration work. Relay every
   worker escalation (the
   [shared round cap](../../references/internal/REVIEW_FIXES.md#shared-round-cap),
   proposed requirement changes, or `disputed` ledger entries) to the human
   user without self-approving.
   Merge completed branches one at a time while no worker uses the integration
   checkout. Work already on the integration branch needs no merge.
   Verify the combined changes before treating any ticket as integrated.
   After verified integration, run `mt chop <session>` or `mt chop <path>` from
   the Source checkout to remove each separate worker Session or Ordinary
   worktree.
6. A blocked ticket pauses only its dependents. Record new dependencies
   before scheduling affected tickets. Launch newly ready tickets immediately
   while unrelated work continues. Repeat until all tickets are integrated.
7. Record newly discovered cross-ticket requirements and findings in the owning
   ticket before delegating it, with links to source evidence. Findings that
   block the current ticket remain its responsibility until fixed or explicitly
   reassigned.
8. Complete remaining Spec acceptance and integration work using scoped checks.
   Assign code fixes to an implementer. Resolve each deferred finding through a
   fix, verification, or explicit user acceptance of exclusion from scope, and
   commit any remaining changes.
9. Run a combined-branch `$code-review <review base> <Spec>` against the
   recorded integration review base from the coordinator, giving reviewers the
   absolute checkout path plus the merged compact triage ledger and scope notes
   from the tickets. Follow
   [Review fixes](../../references/internal/REVIEW_FIXES.md), starting the
   Spec-level
   [Shared round cap](../../references/internal/REVIEW_FIXES.md#shared-round-cap)
   at Round 1. Assign code fixes to an implementer. Return the integration
   branch, the
   [Review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff)
   fields, and a concise verification summary.

## Delegation prompt

Include any supplied review base and pointers to supporting evidence.
Add user constraints only when absent from the ticket and repo instructions.
Hand off only necessary state outside the ticket and checkout, such as
ownership of an active runtime.

```text
$implement <ticket URL>

Parent Spec: <Spec URL>
Checkout: <absolute checkout path>
```
