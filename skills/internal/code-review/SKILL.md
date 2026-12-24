---
name: code-review
description: Review changes since a fixed point along separate Standards and Spec axes. Use for branch, PR, or work-in-progress reviews against an issue or Spec.
---

Before starting a review, read and follow
[Matt Pocock's base review workflow](../../references/imported/code-review/MAIN.md).
Use the reviewer model (`mt models get reviewer`) for both review axes.

For each `$implement` review round, including combined Spec reviews, pin the
current `HEAD` SHA as the candidate. Use `git diff <review-base>...<candidate>`
and `git log <review-base>..<candidate> --oneline` for the initial check and
both reviewer briefs. Exclude uncommitted and untracked files, which may
belong to other work. Read candidate files with `git show <candidate>:<path>`
when local edits overlap. Keep the base workflow's scope for work-in-progress
reviews.

Keep sub-agent briefs free of severity or blocking tiers, and add these
instructions to both sub-agent briefs:

- Review the full diff in one pass and report all confirmed findings concisely
  together, overriding the word limit.
- Report defect and failure-mode findings only with **empirical** grounding in
  actual callers, real data or captures, observed runtime behavior, or
  documented external-system behavior within the product's threat model, not
  merely a constructed reproduction or speculative state. Judge standards
  against live production code, and Spec gaps against the unmodified
  requirements.
- When an empirically evidenced correctness finding exposes a repeated defect
  class in the diff, report the class and its confirmed instances together,
  separating pre-existing instances from defects of this change.
- For each finding, state: (a) the concrete trigger and cited evidence source
  (capture, caller path, external doc, or the cited standard or requirement
  line), (b) what fails or is lost and whether it recovers cleanly, and
  (c) provenance (`requirement`, `this change`, `prior fix`, or
  `pre-existing`). Leave triage to the caller and keep reports free of severity
  or blocking tiers.
- If a triage ledger is supplied, re-raise a settled item only with concrete new
  empirical evidence refuting its recorded reason, or an unapproved omission of
  a stated written requirement.

Follow [Requirements](../../references/internal/REVIEW_FIXES.md#requirements)
when briefing sub-agents: pass the unmodified requirements to the Spec
sub-agent as verbatim chat or plan text, an exact file path, or unmodified
fetched issue text with its reference. Pass any separate context from that
section to both sub-agents without folding it into the Spec sub-agent's
requirements.

When the base workflow identifies coding-standards sources, include:

- [Team coding baseline](../../references/internal/CODING_STANDARDS.md)
- [Testing standards](../../references/internal/TESTING_STANDARDS.md), for changes that add or modify tests
- [Preferred libraries](../preferred-libraries/SKILL.md), for changes that add dependencies or custom utility helpers
- [principle-fix-root-causes](../../references/imported/principle-fix-root-causes/MAIN.md), for changes that fix a defect
- Repo coding standards discovered by the base workflow

Apply the Team coding baseline as defaults. Repo coding standards take precedence on conflicts.
