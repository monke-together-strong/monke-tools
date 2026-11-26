# Review fixes

## Requirements

Requirements are the caller's task scope as written: the Spec, ticket, or
request, plus any plan or requirement changes the user agreed to. Keep them
unchanged across rounds unless the user approves a change. Keep earlier fixes,
agent decisions, scope notes, and the triage ledger separate from the
requirements. Propose any unapproved requirement change as a proposed-change
scope note, and surface all scope notes in the final report and PR body.

## Finding criteria

A defect finding is **reachable** when real callers, users, attackers, existing
data, or production conditions can produce its case after this change. A
synthetic state, reviewer-built reproduction, severity label, or cited rule
alone does not prove reachability. When reachability depends on existing
records, check the real data read-only if accessible. Otherwise note the
uncertainty and treat plausible persisted states conservatively, or ask the
user.

Classify confirmed findings by impact. Defect and failure-mode findings must be
reachable.

- **Blocking:** missing requirements, missing or failing required evidence or
  checks, regressions of existing behavior, likely production correctness,
  security, data integrity, concurrency, or recovery defects, rare defects with
  severe impact such as data loss, corruption, security, or money, and
  meaningful standards breaches in live production code.
- **Advisory:** unlikely recoverable edge cases, maintainability findings, and
  test-only style, naming, ordering, or judgment calls without production
  impact.

## Triage and fix

1. Verify each finding against the requirements and actual code, data, or
   observable behavior. Dismiss a finding only with a concrete reason:
   - Outside the requirements, including pre-existing or separately tracked
     issues.
   - Contradicts a settled decision or repo convention.
   - Unreachable.
   - Declined advisory work where complexity outweighs risk or value.

   Keep one deduplicated triage ledger across rounds. Record each dismissal
   with its reason and each deferral with its reason and owner. Deferred
   in-scope work needs a tracked issue or explicit acceptance from the caller
   or user. Dismissals and declined advisory findings need no tracked issue.

2. Fix all validated blockers, plus worthwhile local advisory findings, within
   scope in one batch. Use the smallest root-cause fix per
   [principle-fix-root-causes](../../imported/principle-fix-root-causes/SKILL.md).
   - When a defect sits in code an earlier fix batch added, or repeated
     findings hit the same new mechanism, narrow, revert, or redesign it before
     patching it again.
   - Defer out-of-area findings the requirements do not need in the triage
     ledger, plus a tracked issue when warranted. When the requirements need a
     focused out-of-area fix that preserves existing behavior for other
     callers, make it and record an applied-expansion scope note with its
     reason. Stop and escalate to the caller or user instead of expanding when
     meeting the requirements would change unrelated callers' behavior or
     introduce a major new subsystem outside the agreed plan.
   - Fix wrong docs, comments, or API descriptions in edit mode of
     [documentation standards](../../internal/documentation-standards/SKILL.md),
     whose Accuracy rule cuts or generalizes a wrong claim before adding a
     case.

   Run affected checks and commit the fixes, preserving unrelated checkout
   edits.

## Local review loop

For local pre-PR review loops, such as `$implement` and `$ship-spec`, use the
caller's recorded review base and required reviews:

1. If the batch fixed any blockers, rerun required reviews on the updated
   candidate and repeat [Triage and fix](#triage-and-fix). Each code review
   compares the full current change set against the same recorded review base
   and receives the separate context from [Requirements](#requirements).
2. If the batch fixed only advisory findings, finish without another review
   round. If those fixes introduce a blocker or fail a required check, return
   to [Triage and fix](#triage-and-fix).

Completion requires no unresolved blockers, committed task changes, passing
required checks, and completed required reviews. Report the reviewed candidate,
final `HEAD`, scope notes, and the triage ledger. Any changes after the last
review must contain only reported advisory fixes.
