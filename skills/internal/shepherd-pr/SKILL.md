---
name: shepherd-pr
description: 'Use when the user says things like "shepherd this PR", "babysit this PR", "get this PR merge-ready", "poll for reviews"'
---

# Shepherd PR

If no PR exists yet, create it with `$pr`. Otherwise pick up the existing PR
and mark it ready for review. Track CI, required reviews, and open feedback
against the PR.

When `watch_pull_request` is available (such as in T3 Code), use it while
waiting for CI or reviews.

Unwatch when you hand off. A watched thread stays in Working and out of the
user's inbox. Before stopping because the PR is ready, blocked, or waiting on a
user question, call `unwatch_pull_request`. A merge or close ends the watch on
its own.

Run [terminology review](../../references/internal/TERMINOLOGY_REVIEW.md)
for every follow-up push. Resolve findings before documentation review and
committing. Repeat terminology review on any later edits before pushing.
Run the [documentation review](../../references/internal/DOC_REVIEW.md) before
committing and pushing a fix that changes documentation, comments, or
user-facing messages.

## Observe

On each run, check PR state before CI or reviews.

If merged or closed, report the terminal state and available merge details,
and stop.

For an open draft, run `gh pr ready <pr>`. Fetch the live base and head. If the
base is not an ancestor of the head, rebase a clean PR checkout, push with
`--force-with-lease`, and restart observation. After any push, CI and required
reviews must cover the new head, and any human reviewer who requested changes
must be satisfied. One review on any PR head satisfies coverage for an optional
automated bot.

## Resolve CI failures

Diagnose failed checks before requesting or waiting for reviews. Read the logs
and use targeted checks to distinguish a PR regression, baseline defect,
repo-owned flake, or external infrastructure failure.

Fix repo-owned failures at their root cause per
[principle-fix-root-causes](../../references/imported/principle-fix-root-causes/MAIN.md).
Verify flake fixes with repeated targeted runs. A passing retry alone does not
resolve a flake. Retries without code changes are diagnostic probes or recovery
from an evidenced external failure. If a durable fix would materially expand
scope, report the diagnosis and ask about that scope.

## Gather complete reviews

Once CI has no unresolved failure, inspect each reviewer's coverage before
triggering a missing review. Read mutable bot comment bodies and update times,
command replies, and covered commits. A check context alone is insufficient.
Processing text or an accepted trigger means review has started.

Optional integrations are best-effort. Once an optional automated bot (such as
Codex or CodeRabbit) has reviewed any PR head, do not manually request another
re-review on a later push unless the user asks or a required check demands it.
If an optional reviewer has not started on any head by the time CI finishes,
record it as unavailable. If one is rate-limited before reviewing any head
(check descriptions and comments can report rate limits even on passing checks),
follow [CodeRabbit rate limits](RATE-LIMITS.md) for CodeRabbit and record any
other rate-limited reviewer as unavailable. Triage existing comments from
unavailable reviewers. Avoid empty commits, PR-state toggles, and repeated wake
triggers. A required reviewer that cannot start is a blocker.

For behavior changes, including agent guidance, wait for pending reviews first.
If neither the PR nor the [Review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff)
then shows an independent review, run [code review](../code-review/SKILL.md).

## Address feedback

Follow [Review fixes](../../references/internal/REVIEW_FIXES.md), carrying
forward any
[Review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff) state
from implementation and replacing
[Local review loop](../../references/internal/REVIEW_FIXES.md#local-review-loop)
with PR observation. Use the linked Spec, issue, and user request as the
requirements, falling back to the PR description only when none exist and
excluding any added scope notes.

Handle automated review bots separately from human and required reviews:

- **Automated review bots (hosted bots and CLI fallbacks).** Triage all bot
  comments on a head together against unmodified requirements. Push only for
  validated loop-worthy findings, never solely for non-loop-worthy comments.
  Reply on each dismissed or deferred thread with the concrete reason, and add
  any scope note to the PR body. At the 10-round cap or on a `disputed` ledger
  item, unwatch and hand off to the human user before another autonomous push.
  Ignore bot replies on declined threads that add no new empirical evidence.
- **Human reviewers and required reviews.** These reviews are uncapped and
  never dismissed unilaterally. Reply with evidence, fix the issue, or escalate
  to the user.

Push warranted fixes and return to observation.

## Finish

Before declaring readiness, refresh PR state, base, and head. If they changed,
return to observation. For the current head, require all of the following:

- The PR is not a draft.
- CI is green and every observed failure has a verified repo-owned fix or an
  evidenced external cause.
- Required reviews cover the current head. Optional automated bots have
  reviewed at least one PR head (or are recorded as unavailable), any automatic
  bot review already running on the current head has finished, and all existing
  feedback is triaged.
- Every human or required reviewer thread you replied to has an answer, or five
  minutes have passed without one. Optional bot threads need no reply wait.
- No required changes, unresolved loop-worthy findings, or unresolved
  `disputed` ledger items remain, and the PR is mergeable.

Report the
[Review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff)
fields, including non-thread dismissals or deferrals such as local CLI reviews
or top-level summary comments. With explicit merge authorization, including
standing instructions such as "merge when ready", run `$merge-pr`. Otherwise
report merge-ready. Shepherding requests, acknowledgments, and green checks
alone do not authorize merging.
