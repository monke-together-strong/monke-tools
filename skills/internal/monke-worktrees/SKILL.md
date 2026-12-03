---
name: monke-worktrees
description: Use mt when creating, navigating, resuming, or removing worktrees and Sessions, acquiring, using, or releasing checkout resources, or recovering failed materialization and cleanup. Use for worktree tasks in repos with monke.yml or instructions requiring Monke.
---

# Monke worktrees and Sessions

Use the Session name as its branch name. Follow the repo's branch naming rules.
Run `mt <command> --help` for flags.

## Create and resume work

Run `mt spawn feature/banana` when you need a new isolated checkout yourself.
By default, the root starts at the invoking checkout's `HEAD` and dependencies
start from their Source checkouts. Existing worktrees retain their contents.
Source checkouts provide local configuration and seed files.

Start from default branches with `mt spawn feature/banana -m`, or pass an
explicit base with `mt spawn feature/banana --from origin/main`. `--from`
resolves local refs before `origin`, and fetches branches or tags that exist
only on `origin`.

After a failure, fix the cause and run the reported retry command from the
original checkout, or from the checkout an error names. Wait for materialization
to succeed before using the new Session.

Inside an existing Ordinary worktree (such as a T3 `isolation: "worktree"` or
manual `git worktree add` checkout), run `mt materialize` when the task needs
bootstrapping, dependencies, ports, checkout resources, or Compose services;
do not spawn a second worktree. Materialize adopts the worktree in place as the
Root repo's Session worktree for its branch and creates Dependency worktrees
under Monke home.

Let Monke write managed identifiers (`COMPOSE_PROJECT_NAME`, ports, resource
values) via `mt materialize` or `mt setup`. Never copy `.env` from the Source
checkout into a linked worktree, hand-write `COMPOSE_PROJECT_NAME`, or override
Compose `-p` on repo stacks. Prefer repo-defined Compose services; if an ad-hoc
`docker run` container is necessary, run with `--rm` where possible and stop and
remove it before finishing.

## Navigate

Use `mt swing feature/banana` for an existing Session or worktree, `mt swing ^`
for its Source checkout, and `mt swing -` for the previous target. For shell
adapter setup or repair, read [Monke installation](../monke-install/SKILL.md).

Use `mt swing pr:123` or a PR URL for a same-repo PR. Swing can materialize its
Session when needed. If the local branch has diverged from the PR head, preserve
that work before resolving the divergence.

## Release and remove

To use or release allocations, follow the
[resource procedure](../../references/internal/RESOURCES.md).

Run `mt chop` inside a Session or Ordinary worktree to remove it (for a Session,
this removes the whole Session), or run `mt chop <target>` from the Source
checkout with a Session name, branch, or worktree path. Both Session removal
(`mt chop` and `mt cleanup`) and live Ordinary `mt chop` stop and remove
Compose-labeled containers created from live worktree paths. Unlabeled ad-hoc
`docker run` containers still require explicit removal. A thread bound to a
removed worktree can never open again, so remove your own thread's worktree only
as its final action, and run work that continues afterward from the Source
checkout. Before removing a worktree or Session,
[clear reproducible generated changes](../../references/internal/CLEANUP_RECOVERY.md#generated-output)
in each member and preserve the remaining work.

Preview global Cleanup with `mt cleanup --dry-run` before running `mt cleanup`.
Cleanup stops attached process trees over a day old and skips Sessions with
processes under a day old. For archives, missing or Ordinary worktrees, or
failed teardown, follow [cleanup recovery](../../references/internal/CLEANUP_RECOVERY.md).
