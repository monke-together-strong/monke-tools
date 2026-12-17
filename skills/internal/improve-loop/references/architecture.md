# Architecture

`$improve-loop architecture`

## Discover candidates

Follow [improve-codebase-architecture](../../../imported/improve-codebase-architecture/SKILL.md) through Explore. Apply its recommendation strength and ADR conflict rules. Return only `Strong` candidates backed by actual callers, change history, or a reproduction.

## Build the planned PRs

Delegate each planned PR to [$implement](../../implement/SKILL.md) in a separate clean worktree at [that PR's base](../SKILL.md#build-and-verify). Run independent PRs in parallel.

Pass the checkout path, starting commit as the review base, planned change, evidence, and acceptance criteria. Ask for the reviewed branch, review handoff, and verification results.
