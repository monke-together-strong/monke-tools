# Speed discovery

Find speed candidates across the repo and route each one to an execution path. [Performance fixes](../../references/internal/PERFORMANCE.md) and [hillclimb](../hillclimb/SKILL.md) own measuring and fixing one target.

## Ground the workload

Rank by what real use spends time on. Read these before any code:

- Recent performance commits and the regressions or complaints behind them.
- Existing benchmark scripts and their stored results.
- Live or demo telemetry, traces, and call-frequency logs.

A path with no evidence of real traffic is cold. Leave it out.

## Discover with two models

Trace and profile the hot paths yourself. In parallel, run a [cross-vendor pass](SKILL.md#cross-vendor-passes) over the same workload evidence, withholding your leads. Merge the two lists and keep each lead's source.

## Prove

Before measuring, set the threshold to the smallest end-to-end gain that would justify a PR. A lead is `Strong` only with both of these, measured on the base SHA:

- A paired A/B run that passes [benchmark-checklist](../../references/imported/benchmark-checklist/MAIN.md) and clears the threshold.
- An output-equivalence check: the fast side returns the same results on the same inputs.

Build the fast side as a throwaway patch in a scratch worktree, and hand its evidence to the delegate. When a lead works around a third-party dependency, also measure the eligible upstream upgrade that the [worth-it gate](SKILL.md#2-gate-and-batch) checks for, so the gate can compare the two.

## Permanent benchmarks

Discovery patches and scratch harnesses are throwaway. Keep them out of git and off the wave's branches, in the run's `runs/<run-id>/` directory per [State](SKILL.md#state).

Before a speed PR is published ready, audit its hot path against the repo's existing benchmark suite. When the path lacks permanent coverage, or its measurement fits an existing benchmark script, add a reproducible benchmark to the PR that owns the path, so a regression is caught after merge.

## Route

| Lead | Execution path |
| --- | --- |
| One localized fix (algorithm, index, batching) | `$implement` following [performance fixes](../../references/internal/PERFORMANCE.md). |
| Layered limiters in one hot path measured by one benchmark | [hillclimb](../hillclimb/SKILL.md). |
| Stochastic latency (model calls, prompts, agent loops, and live workers where quality trades against speed) | No PR from this loop. Report the lead to the user and recommend taking it to a smart [council](../council/SKILL.md) with a pre-registered paired evaluation design. Convene that council only when the user asks. |

## Re-benchmark after fixes

Rerun the paired benchmark and the output-equivalence check on the PR's current head and base after either of these:

- A correctness or review fix to the PR.
- A landed PR that touched the workload or could affect the gain.

Compare the result with the threshold. The [value re-check](SKILL.md#4-publish-and-shepherd) owns what happens to a PR that falls short.
