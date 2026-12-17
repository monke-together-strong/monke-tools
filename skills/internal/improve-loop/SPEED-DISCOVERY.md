# Speed discovery

## Find the bottlenecks

Choose a real workload from recent regressions, existing benchmarks, traces, or usage data. Have two models independently profile or inspect it, then compare their findings.

Rank bottlenecks by share of end-to-end time. Give each implementer the reproduction, bottleneck evidence, and minimum gain worth shipping. Let the implementer measure the baseline and test fixes.

When a dependency dominates the workload, check upgrades allowed by the repo's pinning and release-age rules before writing a workaround.

## Choose the method

- For a localized fix, use [$implement](../implement/SKILL.md) with [performance fixes](../../references/internal/PERFORMANCE.md).
- For repeated experiments against one metric, give each target its own [hillclimb](../hillclimb/SKILL.md) worktree. Return kept commits to the coordinator for batch review before publishing a ready PR.
- When latency varies with model output or trades off against quality, report the lead separately. Recommend a [smart council](../council/SKILL.md) to design a paired evaluation with agreed quality criteria. Start that work only on request.

## Decide what to ship

Require a [paired benchmark](../../references/imported/benchmark-checklist/MAIN.md) that clears the target and confirms equivalent output for the same inputs. Repeat the comparison after fixes, rebases, or changes to the base that could affect the gain. Drop changes that fall short.

If the repo's benchmark suite misses an improved path, extend an existing benchmark or add a reproducible case in the owning PR. Keep scratch scripts and experiment logs out of git.
