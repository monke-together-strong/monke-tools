# Performance fixes

Tie every fix to a measurement on a representative workload. Do not infer performance from reading code alone.

1. **Set the decision rule and baseline.** State the target delta that would change your decision before running anything. Capture a baseline measurement or profile on a workload that reproduces the slowness, and vet it with [benchmark-checklist](../imported/benchmark-checklist/MAIN.md).
2. **Ground hypotheses in the trace.** Profile to find the actual limiter before choosing a fix. Order candidate fixes by the [performance mantras](#performance-mantras), cheapest first, and stop at the first level that meets the target.
3. **Verify one change at a time.** Apply one fix, rerun the same workload, and vet the post-fix number with [benchmark-checklist](../imported/benchmark-checklist/MAIN.md).
4. **Report the measurement.** Report the result per [benchmark-checklist](../imported/benchmark-checklist/MAIN.md#report), including the artifact path. Follow [pr](../../internal/pr/SKILL.md) when including the measurement in a PR.

For sustained, multi-iteration optimization against a target metric rather than a one-off fix, use [hillclimb](../../internal/hillclimb/SKILL.md).

## Performance mantras

Try cheaper categories first:

1. **Don't do it.** Cut work whose result nothing uses rather than making it cheaper.
2. **Do it, but don't do it again.** Cache, reuse, or hoist repeated work.
3. **Do it less.** Shrink input size, call count, allocations, or round-trips.
4. **Do it later.** Defer work off the critical path until needed.
5. **Do it when they're not looking.** Precompute or move work out of the interactive path.
6. **Do it concurrently.** Overlap independent I/O or CPU work safely.
7. **Do it cheaper.** Optimize the remaining hot path or algorithm.
