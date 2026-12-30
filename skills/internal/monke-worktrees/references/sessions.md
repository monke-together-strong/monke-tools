# Monke Sessions

## Branches and navigation

`mt spawn` starts the Root repo at the invoking checkout's HEAD and dependencies
at their Source checkouts. Existing worktrees retain their contents.

- Use `mt spawn <branch> -m` for default branches or `mt spawn <branch> --from origin/main`
  for an explicit root base. `--from` checks local refs first and fetches branches
  or tags found only on `origin`.
- `mt materialize` adopts an Ordinary worktree in place as the Session's root
  and creates Dependency worktrees under Monke home. Adoption persists even if
  later materialization fails.
- Use `mt swing <branch>` for an existing worktree, `mt swing ^` for its Source
  checkout, and `mt swing -` for the previous target. For shell integration,
  see [Monke installation](../../monke-install/SKILL.md).
- Use `mt swing pr:123` or a PR URL for a same-repo PR. `mt swing` can
  materialize the PR's Session. Preserve divergent local work before reconciling
  branches.

## Setup failures

Piping through `tail` can hide a failed `mt` command. Settings and dependencies
can exist even when bootstrap failed. Wait for setup to succeed before testing.

- **Lock timeout.** Several commands share the lock. If it is unclear which
  command timed out, check the job log. Leave the lock intact and wait for its
  owner to finish. Then retry that command and verify its exit status. If
  timeouts persist, report the lock path and recorded process IDs.
- **Missing managed file.** Identify the affected repo and path. If its Source
  checkout lacks the file, use the repo's approved provisioning procedure or
  report the blocker. A different checkout's settings can target other services.
- **Failed bootstrap.** Fix the reported cause in the affected repo, then run
  the receipt's retry command from the original checkout unless the error names
  another checkout.

If the task requires a clean environment, use its documented standalone
steps, such as generating clients with placeholders.

## Containers

Prefer repo-defined Compose services. Let Monke set ports, resource values, and
`COMPOSE_PROJECT_NAME`. Run `mt setup` for resource values in the Source
checkout. `mt spawn` and `mt materialize` set ports and resource values in
Session worktrees. Keep `COMPOSE_PROJECT_NAME` intact and omit `-p`. For ad hoc
`docker run` containers, use `--rm` where possible and stop and remove them
before finishing.

## Removal

Check every member for active T3 threads. Removing a bound worktree breaks
running turns and can block later ones. Finish or settle the thread first,
or continue from the Source checkout. `mt chop --force` bypasses the thread
check and discards local changes.

[Clear reproducible generated changes](../../../references/internal/CLEANUP_RECOVERY.md#generated-output)
in each member and preserve remaining work, including needed ignored files.

- For one target, run `mt chop` inside the worktree or `mt chop <target>` from
  the Source checkout with a Session name, branch, or worktree path. `mt chop`
  removes the whole Session or a single Ordinary worktree.
- For global cleanup, preview `mt cleanup --dry-run` before `mt cleanup`. Cleanup
  can stop attached process trees at least a day old and skips Sessions with
  processes under a day old.

Before deleting a worktree, both commands stop and remove its Compose-labeled
containers. For archives, missing or Ordinary worktrees, or failed teardown,
follow [cleanup recovery](../../../references/internal/CLEANUP_RECOVERY.md).
