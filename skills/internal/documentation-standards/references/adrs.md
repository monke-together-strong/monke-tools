# ADR standards

Use domain-modeling's [`ADR-FORMAT.md`](../../../imported/domain-modeling/ADR-FORMAT.md) to decide
when to write a new ADR. This reference takes precedence over `ADR-FORMAT.md` on conflicts.

## Structure and conventions

- **Follow the repository convention first.** Use the repository's existing ADR directory,
  filename scheme, and template when present. Fall back to `ADR-FORMAT.md` only for conventions
  the repository has not set.
- **Keep the repository's ADR template unchanged during routine work.** Edit it only when the user
  asks.
- **Match headings to content.** Give incident history, experimental findings, and rollout notes
  their own headings. Do not place them under an unrelated section such as
  `Pros and Cons of the Options`.
- **Size ADRs by decision complexity.** Give complex decisions dedicated subsections, failure
  modes, and worked examples. Keep simple decisions short.

## What belongs in an ADR

Each ADR is a self-contained record of why the project chose a design. A future engineer must be
able to reconstruct that reasoning from the ADR collection alone.

- **Keep durable rationale.** Record the decision, original context, constraints, rejected
  alternatives, and why each alternative lost. Include non-obvious consequences, failure modes,
  and measurements or worked examples that make subtle rules concrete.
- **Leave volatile mechanics to their owners.** Cut method inventories, step-by-step algorithms
  already owned by code or a living reference doc, and gitignored or per-run investigation logs.
  State the decision and link to the owning doc or module instead.

## Updating, replacing, and consolidating

- **Keep active standalone ADRs, even if the decision looks reversible in hindsight.** Delete a
  superseded or overlapping ADR only after absorbing it. Delete an ADR without absorbing it only
  when its feature or constraint is gone, or when the ADR never recorded a real trade-off.
- **Make targeted edits to standalone ADRs.** Outside a consolidation, keep the ADR's original
  framing. Add a short dated note for a later exception or fill in unresolved placeholders. Do not
  rewrite the file or backfill newer mechanics into its original context.
- **Carry full reasoning forward when consolidating or replacing ADRs.** When you merge
  overlapping ADRs or absorb a superseded ADR, preserve these details in the surviving ADR:
  - Why the project chose the prior approach, and what concrete failure or evidence caused the
    change.
  - Every still-active decision, constraint, exception, and rejected alternative.
  - The measurements or worked examples needed to understand the rule.
- **Verify preservation against the ADR collection alone.** Git history, code comments, and agent
  rules do not substitute for removed ADR reasoning.

## Links

- **Keep reasoning self-contained.** State the contract, interface, or evidence in the ADR so the
  decision stays understandable even if linked files change or disappear.
- **Use relative links for living docs, agent rules, and other ADRs.** Commit URLs keep readers on
  stale revisions or break after history rewrites.
- **Pin historical evidence to a Git commit URL.** Link deleted files, retired plans, and past
  revisions to an exact commit SHA. Verify that the commit resolves, and label the link as
  historical.
- **Link current code by relative file path, without line ranges.** Relative paths work locally,
  and line ranges drift as code changes.
