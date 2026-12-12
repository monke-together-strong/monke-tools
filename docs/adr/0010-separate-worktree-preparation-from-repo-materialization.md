# Separate worktree preparation from repo materialization

Worktree preparation can run independently across repos. Repo materialization
needs the paths and assigned ports of direct dependencies. Separate concurrency
limits let a ready repo start materialization while unrelated worktrees are
still in preparation.

One writer checkpoints Session state so concurrent completions cannot overwrite
each other. Retrying an incomplete generation reuses successful materializations
to avoid repeating external work. A prepared directory alone says nothing about
resources to release, so teardown relies on recorded Cleanup obligations even
when a worktree has disappeared.
