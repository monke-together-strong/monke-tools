# Cleanup recovery

Preview with `mt cleanup --dry-run` and inspect the blockers. For report
formats and selection options, run `mt cleanup --help`.

## Generated output

Verify that the changes, including staged versions, can be reproduced from
preserved inputs. Restore those tracked paths from `HEAD` in both the index and
working tree. Delete verified untracked output. Recheck status and preserve
authored or uncertain changes.

## Discovery and recovery

Cleanup checks the invoking checkout's Source checkout and those recorded in
retained Sessions. Pass `--source <repo>` to include another Source checkout or
linked worktree, including when running outside a repo. Paths resolve from
the invoking directory.

`--archive-untracked` archives only untracked files. Handle tracked changes
separately because they still block Cleanup. Restore archived files from the
reported archive's `files/` directory.

A missing directory can still have staged changes, other work, or resources to recover.

### Missing Session worktree

**One member path selects the whole Session.** For a missing member with
Cleanup obligations, choose one of these options.

- Restore the worktree and retry.
- Run `mt chop <session> --cleanup-from-source` only after verifying that each
  missing member's Source checkout has the code, credentials, and infrastructure
  configuration to run the recorded cleanup and release safely.
- Preview `mt cleanup <worktree> --recover-with '<command>' --dry-run --json`.
  Check `plannedActions` before rerunning without `--dry-run --json`. The
  command replaces cleanup and resource release for each member with a Cleanup
  obligation, saved Resource command outputs, or a recorded legacy cleanup
  command, even if its worktree still exists. It must be safe to retry from
  each member's Source checkout with that member's saved values and outputs.
  Success clears that member's saved Resource command outputs.

### Ordinary worktree

For a live Ordinary worktree, verify ownership. Recovery runs from the Source
checkout with `MONKE_SESSION`, `MONKE_SOURCE_ROOT`, and `MONKE_WORKTREE_PATH`
but no saved resource values. Keep `docker compose down` out of the recovery
command. It can read the Source `.env` and stop the Source stack.

Run `mt cleanup` with `--include-unowned`, the explicit worktree path, and
`--recover-with '<command>'` using a retry-safe command. After recovery
succeeds, Cleanup stops and removes the worktree's Compose-labeled containers.

### Retry after failure

Preserve state and fix the cause before retrying. Earlier cleanup commands
may run again. Follow reported recovery commands for retained detached commits.
