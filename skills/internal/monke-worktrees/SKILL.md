---
name: monke-worktrees
description: Checkout setup and missing .env files.
---

# Monke worktrees

Use `mt` in repos with `monke.yml` or instructions requiring Monke. Skip setup
for read-only work, ready checkouts, or tasks that restrict copying `.env` files.

- **New worktree.** Run `mt spawn <branch>` using the repo's branch naming rules.
- **Existing linked checkout.** Run `mt materialize` here when the app, tests,
  or `agent:login` need settings, dependencies, generated clients, ports, or
  services. Materialization adopts the worktree into a Session named after its
  branch. Wait for pending branch renames. A detached HEAD needs a branch before
  adoption.

Both commands copy missing `.env` and `.env.*` files from the Source checkout
and run the configured bootstrap command. Never manually copy, link, or source
another checkout's `.env`. Check that `mt` itself succeeded before proceeding.
For lock timeouts or incomplete setup, follow [setup failure recovery](references/sessions.md#setup-failures).

- [Choose a base for `mt spawn` or navigate with `mt swing`](references/sessions.md#branches-and-navigation).
- [Start containers](references/sessions.md#containers) or [manage checkout resources](../../references/internal/RESOURCES.md).
- [Check for active threads and unsaved work](references/sessions.md#removal) before `mt chop` or `mt cleanup`.
