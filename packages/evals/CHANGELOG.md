## @monke-together-strong/evals@0.1.0

### Follow the latest evals by default

`rev` is now optional in `evals.yaml` and `mts-evals add`. Without it, each run uses the latest commit on the collection's default branch and prints which one. Offline runs use the last commit fetched. Set `rev` to stay on one commit.

Earlier versions reject an `evals.yaml` entry without `rev`.

### Run shared and personal skill evals

Use `mts-evals affected` to run checks for a change or `mts-evals all` to run every registered suite. Team collections live in `evals.yaml`. Personal additions stay outside the checkout.

Edit cases in a sibling clone or a matching branch worktree and run the same command. Pass `--pinned` to reproduce the registered revisions.

### Ignore non-repository `.git` directories for eval storage

`mts-evals` no longer refuses eval storage when an ancestor directory contains a non-repository `.git` directory, such as the one GitKraken leaves in the home directory.
