---
name: ape-hillclimb
description: Run hillclimb, rework the kept changes for production, and shepherd a verified PR.
disable-model-invocation: true
---

# Ape hillclimb

1. Run [hillclimb](../hillclimb/SKILL.md) in this thread or use the completed run the user names. If hillclimb kept no commits, return the report and stop.
2. Create a clean [worktree](../monke-worktrees/SKILL.md) at the intended PR base. Delegate the production rework to the first model from `mt models get performance` at its listed effort.
3. Give the delegate the checkout path, base SHA, original request, hillclimb report, and decision log. Have it use [$implement](../implement/SKILL.md) to build the simplest production fix from the kept commits listed in the report. Ask it to return the reworked branch and review handoff without opening a PR.
4. Before each push, including fixes and rebases, verify the reworked head against the current PR base in this thread. Use the frozen harness, regression gate, and [hillclimb's keep criteria](../hillclimb/SKILL.md#4-loop-one-hypothesis-at-a-time). If verification fails, stop and report the result.
5. Open the PR with [$pr](../pr/SKILL.md) and run [$shepherd-pr](../shepherd-pr/SKILL.md) with the review handoff. Keep the PR measurements current and report how the final gain compares with the experiment.
