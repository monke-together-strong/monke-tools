# Preserve local branches on worktree removal

Chop and Cleanup reclaim worktrees but leave the local branches in place.
A branch gives the user a way to recover the original commits, even after a
squash merge has replaced them with a single commit on the default branch.

## Considered options

Git can refuse `git branch -d` after a squash merge because the original commits
are outside the merged history. Force-deleting the branch would discard that
recovery path when the user only asked to remove a checkout.
