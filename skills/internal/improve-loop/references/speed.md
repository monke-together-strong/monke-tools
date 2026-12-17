# Speed

`$improve-loop speed`

## Find the bottlenecks

Choose a real workload from recent regressions, existing benchmarks, traces, or usage data. Have each model from `mt models get performance` independently profile or inspect it at the listed effort. Compare their findings.

Rank bottlenecks by share of end-to-end time. For each, define a reproducible workload and the minimum gain worth shipping.

When a dependency dominates the workload, check upgrades allowed by the repo's pinning and release-age rules before writing a workaround.

## Run experiments

- For repeated attempts, run [hillclimb](../../hillclimb/SKILL.md) in the coordinator's thread. Supply the user's metric, regression gate, and stop rule. Derive missing values from the workload without pausing for approval and report them with the results. Start subsequent attempts from the latest kept commit. Skip hillclimb's PR step. Retain the report and decision log as candidate evidence even if no change survives.
- For a single hypothesis, have a delegate follow [performance fixes](../../../references/internal/PERFORMANCE.md). Supply the workload, bottleneck evidence, and minimum gain. Ask for measurements and any retained branch or diff.
- When latency varies with model output or trades off against quality, report the lead separately. Recommend a [smart council](../../council/SKILL.md) to design a paired evaluation with agreed quality criteria. Start that work only on request.

Keep experiments local unless the user requests draft PRs for early CI. Reuse matching drafts for planned PRs. Close any unused experiment drafts when [finishing the wave](../SKILL.md#finish-the-wave).

## Verify the production PRs

Require [paired benchmarks](../../../references/imported/benchmark-checklist/MAIN.md) for each PR and the combined changes. Reuse results only when they cover the final changes against the current base. Confirm equivalent output for the same inputs.

Judge a shared foundation's gain together with its dependents. Drop optimizations that fall short of the minimum gain.

If the repo's benchmark suite misses an improved path, extend an existing benchmark or add a reproducible case in the owning PR. Keep scratch scripts and experiment logs out of Git.
