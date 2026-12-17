# Speed

`$improve-loop speed, 2 waves, ask before merging`

## Find the bottlenecks

Choose a real workload from recent regressions, existing benchmarks, traces, or usage data. Have two models independently profile or inspect it, then compare their findings.

Rank bottlenecks by share of end-to-end time. Give each delegate a reproducible workload, evidence of the bottleneck, and the minimum gain worth shipping.

When a dependency dominates the workload, check upgrades allowed by the repo's pinning and release-age rules before writing a workaround.

## Run experiments

- For repeated attempts to improve one metric, run [hillclimb](../../hillclimb/SKILL.md). Skip its final PR step. Return the kept commits, measurements, and decision log.
- For a single hypothesis, test it with [performance fixes](../../../references/internal/PERFORMANCE.md).
- When latency varies with model output or trades off against quality, report the lead separately. Recommend a [smart council](../../council/SKILL.md) to design a paired evaluation with agreed quality criteria. Start that work only on request.

Open draft PRs when early CI helps. Bring the experimental branches and measurements to council.

## Build and verify the production PRs

Reuse, combine, or rewrite experimental changes to fit council's design. Rerun the [paired benchmarks](../../../references/imported/benchmark-checklist/MAIN.md) against the current base for each PR and the combined changes. Confirm equivalent output for the same inputs. Repeat after fixes, rebases, or changes to the base that could affect the gain. Drop changes that fall short of the target.

If the repo's benchmark suite misses an improved path, extend an existing benchmark or add a reproducible case in the owning PR. Keep scratch scripts and experiment logs out of Git.
