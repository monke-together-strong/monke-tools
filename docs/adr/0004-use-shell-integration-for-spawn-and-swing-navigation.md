# Use shell integration for Spawn and Swing navigation

A subprocess cannot change its parent shell's working directory. Spawn and
Swing pass a path through a temporary file to a shell adapter that runs
`cd` after `mt` exits. Passing the path in a file keeps stdout available for
command output and limits the adapter to directory changes. Accepting shell
commands would let the child execute arbitrary code in the user's shell.

Swing navigates between checkouts. Switching the branch in an existing
checkout could disrupt work there. Creating a missing worktree usually
requires an explicit Spawn because worktree creation can allocate resources
and run bootstrap commands. A same-repo PR is the exception because its
verified head supplies a remote starting point that a branch name alone
cannot.

## Consequences

The adapter honors a directory request even when `mt` fails and preserves
the command's failure status. A removal can already have deleted the shell's
working directory when a later step fails.
