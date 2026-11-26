---
name: shepherd-pr
description: 'Use when the user says things like "shepherd this PR", "babysit this PR", "get this PR merge-ready", "poll for reviews"'
---

# Shepherd PR

If no PR exists yet, create it with `$pr`. Otherwise pick up the existing PR
and mark it ready for review. Track CI and review coverage against its current
head commit.

When `watch_pull_request` is available (such as in T3 Code), use it while
waiting for CI or reviews.

Unwatch when you hand off. A watched thread stays in Working and out of the
user's inbox. Before stopping because the PR is ready, blocked, or waiting on a
user question, call `unwatch_pull_request`. A merge or close ends the watch on
its own.

## Observe

On each run, check PR state before CI or reviews.

If merged or closed, report the terminal state and available merge details,
and stop.

For an open draft, run `gh pr ready <pr>`. Fetch the live base and head. If the
base is not an ancestor of the head, rebase a clean PR checkout, push with
`--force-with-lease`, and restart
observation. Review and CI evidence must cover the new head after any push.

## Resolve CI failures

Diagnose failed checks before requesting or waiting for reviews. Read the logs
and use targeted checks to distinguish a PR regression, baseline defect,
repo-owned flake, or external infrastructure failure.

Fix repo-owned failures at their root cause per
[principle-fix-root-causes](../../imported/principle-fix-root-causes/SKILL.md).
Verify flake fixes with repeated targeted runs. A passing retry alone does not
resolve a flake. Retries without code changes are diagnostic probes or recovery
from an evidenced external failure. If a durable fix would materially expand
scope, report the diagnosis and ask about that scope.

## Gather complete reviews

Once CI has no unresolved failure, inspect each reviewer's coverage before
triggering a missing review. Read mutable bot comment bodies and update times,
command replies, and covered commits. A check context alone is insufficient.
Processing text or an accepted trigger for this head means review has started.

Optional integrations are best-effort. Record an optional reviewer as
unavailable for this head when it has not started by the time CI finishes. A
check description or comment can report a rate limit even on a passing check.
For CodeRabbit, follow [CodeRabbit rate limits](RATE-LIMITS.md). Record any
other rate-limited reviewer as unavailable. Triage existing comments from
unavailable reviewers. Avoid empty commits, PR-state toggles, and repeated
triggers to wake reviewers. A required reviewer that cannot start is a blocker.

## Address feedback

Follow [Review fixes](../../references/internal/REVIEW_FIXES.md), replacing its
[Local review loop](../../references/internal/REVIEW_FIXES.md#local-review-loop)
with this skill's observation and finish loop, including after advisory-only
fixes. Use the linked Spec, issue, and user request as the requirements,
falling back to the PR description only when none exist and excluding any added
scope notes.

Reply on each review thread with the concrete reason for any dismissed or
deferred finding, and update the PR body with any scope note. For a human
reviewer's requested changes or required review, reply with evidence or
escalate to the user rather than dismissing unilaterally.

Run the [documentation review](../../references/internal/DOC_REVIEW.md) before
committing and pushing a fix that changes documentation, comments, or
user-facing messages. Push fixes and return to observation. The push normally
triggers re-review, so inspect reviewer state before requesting anything
manually.

## Finish

Before declaring readiness, refresh PR state, base, and head. If they changed,
return to observation. For the current head, require all of the following:

- The PR is not a draft.
- CI is green and every observed failure has a verified repo-owned fix or an
  evidenced external cause.
- Required reviews and automatic reviews that started have finished. Optional
  non-starters are recorded as unavailable, and existing feedback is triaged.
- Every reviewer thread you replied to has an answer, or five minutes have
  passed without one.
- No required changes or unresolved blockers remain, and the PR is mergeable.

Report any scope notes and the triage ledger, including non-thread dismissals
or deferrals such as local CLI reviews or top-level summary comments. With
explicit merge authorization, including standing instructions such as "merge
when ready", run `$merge-pr`. Otherwise report merge-ready. Shepherding
requests, acknowledgments, and green checks alone do not authorize merging.
