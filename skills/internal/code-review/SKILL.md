---
name: code-review
description: Review changes since a fixed point along separate Standards and Spec axes. Use for branch, PR, or work-in-progress reviews against an issue or Spec.
---

Before starting a review, read and follow
[Matt Pocock's base review workflow](../../references/imported/code-review/MAIN.md).

Add these instructions to both sub-agent briefs:

- Complete the full diff even after finding a blocker. Report all confirmed
  findings together, overriding the word limit.
- Report defect and failure-mode findings only when real callers, users,
  attackers, existing data, or production conditions can produce the case after
  this change, not merely a synthetic state or reproduction. Judge standards
  breaches against live production code, and Spec gaps against the unmodified
  requirements.
- When a correctness finding exposes a broken invariant, inspect analogous
  reachable states and directly affected production paths. Report the defect
  class and all confirmed instances together, separating pre-existing or
  out-of-area instances from defects of this change.
- State the concrete trigger and real-world impact or recoverability for each
  finding.
- If a triage ledger is supplied, re-raise a settled item only with a new
  reachable case or concrete evidence refuting its recorded reason. Unapproved
  requirement omissions always qualify.

Follow [Requirements](../../references/internal/REVIEW_FIXES.md#requirements)
when briefing sub-agents: pass the unmodified requirements to the Spec
sub-agent as verbatim chat or plan text, an exact file path, or unmodified
fetched issue text with its reference. Pass any separate context from that
section to both sub-agents without folding it into the Spec sub-agent's
requirements.

When the base workflow identifies coding-standards sources, include:

- [Team coding baseline](../../references/internal/CODING_STANDARDS.md)
- [principle-fix-root-causes](../../imported/principle-fix-root-causes/SKILL.md), for changes that fix a defect
- Repo coding standards discovered by the base workflow

Apply the Team coding baseline as defaults. Repo coding standards take precedence on conflicts.
