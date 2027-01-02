# Terminology review

Ask a separate reviewer (`mt models get reviewer`) to review names read-only. Start with the diff against the PR base, including pending edits and new files. For later passes, send only the changes since the last reviewed version. If that version is unknown, send the full diff. When subagents are barred, run this pass yourself.

## Reviewer brief

Read the entire supplied diff, even when it changes no documentation. Follow changed concepts to their definitions and callers. Include existing names whose meaning changed.

Look at private variables and parameters, properties, functions and methods, types and enum members, events, stored and API fields, filenames, tests, fixtures, labels, and prose. Use the [glossary guidance](../../internal/documentation-standards/SKILL.md#glossary-and-terminology) to compare the vocabulary within each domain context.

Ask what a reader would infer at the point of use. Where could they confuse two concepts or miss that two names mean the same thing? Does the name still express the right promise, units, scope, and level of detail? Propose a simpler or more precise name when it helps, even if the glossary is silent or the established term itself misleads.

For each finding, cite the use and the behavior that contradicts or obscures it. Explain the likely misunderstanding and propose a replacement. Separate unrelated drift. Report when you found no issues.

## Resolve the findings

Wait for concurrent reviewers before editing. Check compatibility before renaming a public contract or stored field. Apply accepted renames across callers, tests, documentation, and labels. Regenerate affected clients and search for old uses. Record lasting distinctions and misleading synonyms in the owning glossary when useful.

Typecheck and run affected tests. If a rename changes behavior or a contract, repeat the required code review and behavior checks on the revised candidate. Follow [Local review loop](REVIEW_FIXES.md#local-review-loop).

Before documentation review, account for each finding in the [review handoff](REVIEW_FIXES.md#review-handoff). Explain retained names, including compatibility constraints. Leave unrelated cleanup for separate work.

Before the first push and every follow-up push, compare the final diff with what the reviewer saw. Repeat the pass on any later edits, including review fixes and documentation changes, until the reviewer has covered everything you will push.
