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
integration branch that includes its completed dependencies. In repos with
`monke.yml`, when a worker runs in an isolated T3 worktree and needs
bootstrapping, dependencies, ports, or Compose services, it runs
`mt materialize` inside that worktree first instead of copying Source `.env` or
starting ad-hoc containers. Only that worker may change its checkout while
implementing and reviewing. The coordinator merges completed work into the
integration branch only while no worker is using that checkout.

## Process

1. Use the Spec and discovered implementation tickets to understand the task
   graph.
2. (Optional) Use an exploration subagent for codebase or documentation research
   shared by the tickets. Save its notes outside the repo, accessible to future
   implementers, and pass a pointer to them.
3. Record the integration review base before any ticket starts, for the final
   shipping review.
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
   After verified integration, run `mt chop <worker-session-or-worktree-path>`
   from the Source checkout to remove each separate worker Session or Ordinary
   worktree. Do not materialize an Ordinary worktree solely to delete it.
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
   a fix, verification, or explicit user acceptance of exclusion from scope.
   Return the integration branch, final `HEAD` SHA, recorded review base SHA,
   concise verification summary, merged compact triage ledger, merged scope
   notes, and any open escalations. Each ticket carries its own 10-round cap per
   [Shared round cap](../../references/internal/REVIEW_FIXES.md#shared-round-cap),
   so the Spec's shipping phase starts at round 0.

## Delegation prompt

```text
$implement <ticket URL>

Parent Spec: <Spec URL>
Checkout: <absolute checkout path>
```
