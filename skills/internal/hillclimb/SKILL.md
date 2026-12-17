---
name: hillclimb
description: Run a sustained keep-or-revert optimization loop against one frozen metric and target.
disable-model-invocation: true
---

# Hillclimb

Use Hillclimb for repeated attempts to improve one metric against a target.
For a one-off performance fix, follow [performance fixes](../../references/internal/PERFORMANCE.md).
Keep the metric, harness integrity, diff review, and measurements in the main thread.
Measure each hypothesis separately. Never stack untested changes or claim a gain from code inspection.

## 1. Ground the workload and stop rule

Trace the target and name the realistic workload dimensions that move the result (data size, history, state, concurrency). Select a case that reproduces the slowness or symptom. If none does, fix the reproduction first.

Lock three rules before editing code (use the user's values when given, otherwise agree on them):

- One metric and the direction that counts as better.
- A regression gate (the tests that must stay green).
- A checkable stop predicate that pairs a target with a minimum attempt floor (for example, at least 50% better than baseline and at least 10 iterations) so one lucky early win cannot end the run.

## 2. Build, prove, and freeze the harness

Build one repeatable command that emits the metric sampled enough to clear noise (median of repeated runs, not a single run). Prove its sensitivity by running contrasting realistic workloads so the target case reproduces the symptom while easier cases separate as expected.

Vet the harness with [benchmark-checklist](../../references/imported/benchmark-checklist/MAIN.md) before freezing it. Make the harness print its error count and work count on every run so each iteration verifies correctness and executed work automatically. Record the baseline metric and a green regression gate run before any change.

## 3. Open the decision log

Use [show-me-your-work](../show-me-your-work/SKILL.md) for every attempt, kept or reverted. Log the hypothesis, change, before-and-after delta, regression gate status, keep-or-revert decision, and evidence pointer. Read the log before planning each new attempt.

## 4. Loop one hypothesis at a time

Ground every hypothesis in the trace from step 1 so it names a concrete mechanism rather than a vague tweak. For performance metrics, order hypotheses by the [performance mantras](../../references/internal/PERFORMANCE.md#performance-mantras), borrowing only their order and not the one-off stop rule.

For each iteration:

1. Delegate one tightly scoped change to a fresh subagent, then review its diff. When subagents are barred, implement the change directly. For independent hypotheses, run parallel subagents in separate worktrees so concurrent attempts never share mutable state. Create worktrees with [monke-worktrees](../monke-worktrees/SKILL.md), or use `delegate_task` with `isolation: "worktree"` in T3 Code.
2. Measure before and after with the frozen harness and run the regression gate.
3. Keep the change only when the error count is zero, the work count matches the baseline, the metric moves past run-to-run noise, and the regression gate stays green. Otherwise revert the change in full. Keep a simplification that holds the metric. Revert any gain that breaks behavior.
4. Make one commit per kept win, staging only the changed files.

## 5. Push past the first plateau

After several consecutive rejects, pivot category, combine near-misses, reread the trace and source, or try a deeper structural change before concluding the metric has plateaued. Stop when the stop predicate holds or when remaining ideas are marginal for their cost. Do not relax the stop predicate to declare success, and surface blockers instead of spinning.

## Report

Leave the kept commits local. Include the following in your report.

- Metric and stop rule
- Baseline and final values with percent delta
- Kept and reverted iteration counts
- Checkout path, starting SHA, and each kept commit's SHA and one-line summary
- Frozen harness file paths, harness command, and regression gate command
- Decision log path
- Strongest untried idea
