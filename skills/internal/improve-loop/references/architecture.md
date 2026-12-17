# Architecture

`$improve-loop architecture`

## Discover candidates

Follow [improve-codebase-architecture](../../../imported/improve-codebase-architecture/SKILL.md) through Explore. Have its discovery agent rate each candidate's recommendation strength and flag conflicts with recorded decisions. Run the HTML report and grilling steps only on request.

Return only `Strong` candidates backed by actual callers, change history, or a reproduction.

## Build the planned PRs

After council plans the PRs, delegate each one to [$implement](../../implement/SKILL.md) in a separate clean worktree at [that PR's base](../SKILL.md#build-and-verify). Run independent PRs in parallel.

Pass the checkout path, starting commit as the review base, planned change, evidence, and acceptance criteria. Ask for the reviewed branch, review handoff, and verification results.
