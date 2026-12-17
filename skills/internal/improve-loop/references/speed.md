# Speed

`$improve-loop speed`

## Find the bottlenecks

Choose a real workload from recent regressions, existing benchmarks, traces, or usage data. Have two models independently profile or inspect it, then compare their findings.

Rank bottlenecks by share of end-to-end time. For each, define a reproducible workload and the minimum gain worth shipping.

When a dependency dominates the workload, check upgrades allowed by the repo's pinning and release-age rules before writing a workaround.

## Run experiments

- For repeated attempts to improve one metric, run [hillclimb](../../hillclimb/SKILL.md) from the coordinator's thread in a clean worktree. Let it delegate attempts. Skip its PR step and keep the report even if no change survives.
- For a single hypothesis, delegate a [performance experiment](../../../references/internal/PERFORMANCE.md) in its own worktree. Supply the workload, bottleneck evidence, and target gain. Ask for measurements and any retained branch or diff.
- When latency varies with model output or trades off against quality, report the lead separately. Recommend a [smart council](../../council/SKILL.md) to design a paired evaluation with agreed quality criteria. Start that work only on request.

Keep experiments local unless the user requests draft PRs for early CI. After council decides, reuse or close those drafts.

## Build and verify the production PRs

Require [paired benchmarks](../../../references/imported/benchmark-checklist/MAIN.md) for each PR and the combined changes. Reuse results that cover the final changes against the current base. Confirm equivalent output for the same inputs. Rerun affected benchmarks after fixes, rebases, or base changes.

Judge a shared foundation's gain together with its dependents. Drop optimizations that fall short of the target.

If the repo's benchmark suite misses an improved path, extend an existing benchmark or add a reproducible case in the owning PR. Keep scratch scripts and experiment logs out of Git.
