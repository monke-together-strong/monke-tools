# Terminology review

Ask a separate reviewer (`mt models get reviewer`) to review names read-only. Give it the same base and candidate as code review, including pending edits and new files for a working-tree review. When subagents are barred, run this pass yourself.

## Reviewer brief

Read the full diff, even when it changes no documentation. Follow changed concepts to their definitions and callers. Include existing names whose meaning changed.

Look at private variables and parameters, properties, functions and methods, types and enum members, events, stored and API fields, filenames, tests, fixtures, labels and prose. Use the [glossary guidance](../../internal/documentation-standards/SKILL.md#glossary-and-terminology) to compare the vocabulary within each domain context.

Ask what a reader would infer at the point of use. Where could they confuse two concepts or miss that two names mean the same thing? Does the name still express the right promise, units, scope and level of detail? Propose a simpler or more precise name when it helps, even if the glossary is silent or the established term itself misleads.

For each finding, cite the use and the behavior that contradicts or obscures it. Explain the likely misunderstanding and propose a replacement. Separate unrelated drift. Report when you found no issues.

## Resolve the findings

Apply accepted renames across callers, tests, documentation and labels. Regenerate affected clients. Check compatibility before changing a public contract or stored data. Record lasting distinctions and misleading synonyms in the owning glossary when useful. Pass the naming decisions to the documentation reviewer.

Search for old uses and explain any intentional ones. Typecheck and run affected tests. Leave unrelated cleanup for separate work.
