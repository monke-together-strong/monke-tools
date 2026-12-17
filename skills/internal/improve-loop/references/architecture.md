# Architecture

`$improve-loop architecture`

## Discover candidates

Follow [improve-codebase-architecture](../../../imported/improve-codebase-architecture/SKILL.md) through Explore. Have its discovery agent rate each candidate's recommendation strength and flag conflicts with recorded decisions. Run the HTML report and grilling steps only on request.

Return only `Strong` candidates backed by actual callers, change history, or a reproduction.

## Build the planned PRs

After council plans the PRs, delegate each one to [$implement](../../implement/SKILL.md) in its own clean worktree. Run independent PRs in parallel from the wave's base commit. Start dependents from the foundation tip.

Pass the checkout path, starting commit as the review base, planned change, evidence, and acceptance criteria. Ask for the reviewed branch, review handoff, and verification results.
