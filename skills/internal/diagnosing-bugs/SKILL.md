---
name: diagnosing-bugs
description: Diagnosis loop for hard bugs, performance regressions, and one-off performance fixes. Use when the user says "diagnose" or "debug this", or reports something broken, throwing, failing, or slow.
---

For checkout setup failures, first follow [monke-worktrees](../monke-worktrees/SKILL.md).

Follow [Matt Pocock's diagnosis workflow](../../references/imported/diagnosing-bugs/MAIN.md).

For performance regressions and one-off performance fixes, also follow
[performance fixes](../../references/internal/PERFORMANCE.md).

In Phase 5, apply the fix at the root cause per
[principle-fix-root-causes](../../references/imported/principle-fix-root-causes/MAIN.md)
and write the regression test per
[testing standards](../../references/internal/TESTING_STANDARDS.md).
