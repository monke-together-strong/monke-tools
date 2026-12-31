# Review fixes

## Requirements

Requirements are the written Spec, ticket, or request, plus any changes the
human user approved. Keep them unchanged across rounds unless the human user
approves a change. Keep earlier fixes, agent decisions, scope notes, and the
triage ledger separate from requirements. Record any unapproved requirement
change as a `proposed-change` scope note, and surface all scope notes in the
handoff and PR body.

## Empirical reopening bar

Ground triage in **empirical** evidence: actual callers, production data or
captures, observed runtime behavior, or documented external-system behavior
within this workflow's real exposure. A constructed reproduction proves a code
defect, not that its trigger occurs in production. When reachability depends on
existing records or runtime behavior, inspect real data read-only or run a
focused experiment. Decline ungrounded triggers that fail closed or recover
cleanly. Ignore reviewer or bot severity and blocking labels.

A finding is **loop-worthy** (reopening a local review loop or warranting an
automated PR fix push) only when it is one of the following:

1. **Written requirement or check gap.** An unmodified requirement is missing
   or fails on its stated case, or a required check or evidence fails.
   Approximate optimizations, early-refusal heuristics, and best-effort
   diagnostics are not correctness invariants when an authoritative check or
   fail-closed fallback covers missed cases. False refusals of valid inputs and
   measured resource exhaustion still qualify.
2. **Real-flow regression.** Existing behavior breaks on an actual caller path
   or an existing test fails.
3. **Empirical real-flow defect.** Materially wrong behavior on a likely
   production flow backed by cited trigger evidence.
4. **Empirical irreversible harm.** Data loss, persistent corruption, money
   loss, or an access-control or security breach within the threat model (an
   actor controlling the input) from an empirically realistic trigger. Rare
   defects that fail closed or recover cleanly (retry, refresh, an unavailable
   or unknown status, or an authoritative fallback) are not loop-worthy.

Everything else is **non-loop-worthy** (standards notes, code smells,
maintainability or test-style preferences, doc polish, and ungrounded or rare
recoverable edge cases). Non-loop-worthy findings never reopen a loop or
trigger an automated PR push. Fix them only as small local cleanups inside an
existing batch, dismiss them, or file an issue. Human and required PR reviews
follow the PR workflow's own rules.

## Shared round cap

Autonomous review loops share a **10-round cap per task**:

- Count one round per `$code-review` pass (both axes on one candidate), per
  `$ship-spec` behavior-validation pass (`$behavior-validator`), and per
  `$shepherd-pr` automated bot fix push.
- Human PR reviews, required PR reviews, and CI fixes are uncapped.
- In multi-ticket Spec orchestration, each ticket gets its own 10-round cap;
  the Spec-level cap starts at Round 1 with the combined Spec review.

At **10 rounds**, stop before another autonomous fix batch or review round and
hand off to the human user with the [Review handoff](#review-handoff) fields.
Only the human user may authorize more rounds.

## Triage and fix

1. Verify each finding against unmodified requirements and actual code, data,
   or behavior. Dismiss only with a concrete reason:
   - Outside requirements, including pre-existing or separately tracked work.
   - Contradicts a settled decision or repo convention.
   - Lacks empirical trigger evidence.
   - Declined non-loop-worthy work whose complexity outweighs its value.

   Maintain one compact, deduplicated **triage ledger** across the task: one
   line per mechanism or settled decision
   (`mechanism | evidence | disposition | what would change it`). Deferred
   in-scope work needs a tracked issue or human-user acceptance. Dismissals
   need no issue.

   **Settled decisions.** Settled decisions do not auto-reopen the loop. If new
   empirical evidence refutes one, mark it `disputed`, stop, and escalate to the
   human user before shipping or merging. Unapproved omissions of written
   requirements still qualify as loop-worthy and reopen the loop.

2. Check [Shared round cap](#shared-round-cap) before editing. At 10 rounds
   with open loop-worthy findings, stop and hand off instead of fixing.

   Otherwise fix all validated loop-worthy findings, plus small local cleanups
   (preferring subtractive edits), in one batch. Fix root causes per
   [principle-fix-root-causes](../imported/principle-fix-root-causes/MAIN.md)
   in this **fix order**:
   1. **Delete or narrow** the offending code.
   2. **Fail closed** (refuse, return an unavailable or unknown status, or
      defer to an authoritative check).
   3. **Reuse** an existing component or seam.
   4. **Add new logic.**

   - **No stacking across rounds.** If a mechanism added or expanded by an
     earlier review fix, or any best-effort, diagnostic, or heuristic layer
     with a contract-valid fallback, draws another loop-worthy finding in any
     later round or phase, never stack another additive patch or run an
     unattended redesign. Shrink it, fail closed, revert it, or escalate to the
     human user.
   - **Scope boundaries.** Defer unneeded out-of-area findings in the ledger
     (with an issue when warranted). When requirements need a focused
     out-of-area fix that preserves other callers' behavior, apply it with an
     `applied-expansion` scope note. A fix not in the requirements is a
     **proposed requirement change** when it does any of the following:
     - Adds a database table, runtime dependency, or cross-component protocol.
     - Adds startup or background behavior.
     - Changes an unrelated format or domain.
     - Expands a best-effort, diagnostic, or heuristic layer instead of failing
       closed.

     Take the subtractive or fail-closed fix with a `proposed-change` scope
     note, and escalate to the human user only when neither satisfies a written
     requirement. Only the human user may approve a proposed requirement change
     (delegated workers escalate through their coordinator).
   - **Wrong docs, comments, or API descriptions.** Fix in edit mode of
     [documentation standards](../../internal/documentation-standards/SKILL.md),
     cutting or generalizing wrong claims before adding cases.

   Run affected checks and commit fixes, preserving unrelated checkout edits.

## Local review loop

For local pre-PR loops (`$implement`, `$ship-spec`, `$pr`), use the recorded review
base and required reviews:

1. After fixing any loop-worthy finding below the 10-round cap, rerun required
   reviews against the same review base, passing separate context from
   [Requirements](#requirements) and the compact triage ledger (omit the ledger
   for source-blind `$behavior-validator`), then repeat
   [Triage and fix](#triage-and-fix).
2. After non-loop-worthy cleanups only, finish without another review round. If
   those edits break a check or introduce a loop-worthy defect, return to
   [Triage and fix](#triage-and-fix).

Completion requires no unresolved loop-worthy or `disputed` findings (or a
10-round cap handoff), committed changes, passing required checks, and
completed required reviews. Post-review edits may contain only reported
non-loop-worthy cleanups.

## Review handoff

Carry and report across `$implement`, `$ship-spec`, `$pr`, and `$shepherd-pr`:

- Review base SHA, last reviewed SHA, and final `HEAD` SHA
- Cumulative round count
- Compact triage ledger
- Scope notes (`applied-expansion`, `proposed-change`)
- Open loop-worthy or `disputed` findings needing human decision
