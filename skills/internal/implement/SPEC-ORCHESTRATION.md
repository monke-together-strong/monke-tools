# Spec orchestration

Use this workflow when `$implement` is given a Spec that has implementation issues attached.

The goal is the entire Spec implemented on one integration branch. The Spec
`$implement` agent coordinates tickets. Each ticket runs `$implement` and owns
its implementation, code review, and fixes.

The tickets are not a list of steps. They are a **task graph** with blocking
relationships. The **frontier** is the set of tickets whose blockers are complete
and integrated. Tickets without blockers are ready immediately.

Delegate with the prompt below, including a supplied review base when applicable.
Add user constraints only when the worker cannot obtain them from the ticket or
repo instructions. Use **context pointers** to supporting evidence. Use a handoff
only for necessary state outside the ticket and checkout, such as ownership of
an active runtime.

Run **implementer subagents** in the background where possible for maximum
concurrency.

One worker may use the current checkout and branch; give every additional
concurrent worker its own worktree and branch, starting from a commit on the
integration branch that includes its completed dependencies. Only that worker
may change its checkout while implementing and reviewing. The coordinator merges
completed work into the integration branch only while no worker is using that
checkout. In repos with `monke.yml`, a worker in an isolated T3 worktree
prepares it with [$monke-worktrees](../monke-worktrees/SKILL.md).

## Process

1. Use the Spec and discovered implementation tickets to understand the task
   graph.
2. (Optional) Use an exploration subagent for codebase or documentation research
   shared by the tickets. Save its notes outside the repo, accessible to future
   implementers, and pass a pointer to them.
3. Record the integration review base before any ticket starts, for the
   combined Spec review.
   Use the user-supplied review base, or the branch point from the intended PR
   base branch. Resolve and record its full commit SHA with
   `git rev-parse <review base>^{commit}`. Stop to ask if none can be identified.
4. Launch a fresh implementer subagent for each ticket on the frontier,
   using the delegation prompt below.
5. After a worker finishes implementation, review, and fixes, collect its
   [Review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff),
   concise verification summary, and remaining integration work. Relay any
   worker escalation (10-round cap, proposed requirement change, or `disputed`
   ledger entry) to the human user rather than self-approving. Merge
   completed tickets one at a time into the integration branch, waiting for any
   worker using that checkout to finish first.
   Work already on that branch needs no merge. Check that the combined changes
   work before treating a ticket as integrated.
   After verified integration, run `mt chop <session>` or `mt chop <path>` from
   the Source checkout to remove each separate worker Session or Ordinary
   worktree.
6. If integration changes the frontier, launch implementer subagents for the
   newly ready tickets immediately, while unrelated tickets continue. A blocked
   ticket pauses only its dependents. Record newly discovered dependencies
   before scheduling affected tickets. Repeat until all tickets are integrated.
7. Record newly discovered cross-ticket requirements and findings in the owning
   ticket before delegating it, with links to source evidence. Findings that
   block the current ticket remain its responsibility until fixed or explicitly
   reassigned.
8. Complete remaining Spec acceptance and integration work using scoped checks.
   Assign code fixes to an implementer. Resolve each deferred finding through
   a fix, verification, or explicit user acceptance of exclusion from scope, and
   commit any remaining changes.
9. Run a combined-branch `$code-review <review base> <Spec>` against the
   recorded integration review base from the coordinator, giving reviewers the
   absolute checkout path plus the merged compact triage ledger and scope notes
   from the tickets. Follow
   [Review fixes](../../references/internal/REVIEW_FIXES.md), starting the
   Spec-level
   [Shared round cap](../../references/internal/REVIEW_FIXES.md#shared-round-cap)
   at Round 1 and assigning code fixes to an implementer. Return the integration
   branch, the
   [Review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff)
   fields, and a concise verification summary.

## Delegation prompt

```text
$implement <ticket URL>

Parent Spec: <Spec URL>
Checkout: <absolute checkout path>
```
