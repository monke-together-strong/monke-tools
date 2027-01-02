# monke-tools

`monke-tools` gives each Session its own Git worktrees, ports, and environment values across a repo and its dependencies. It also distributes shared agent skills to Codex, Claude, Cursor, Antigravity, and custom targets.

## Install

Install the latest stable release on macOS arm64 or Linux x64.

```bash
curl -fsSL https://raw.githubusercontent.com/monke-together-strong/monke-tools/main/install.sh | sh
```

Follow the installer's shell instructions before starting a Session. For unattended
installation, custom targets, and recovery, see the [installation guide](skills/internal/monke-install/SKILL.md).

## Start a Session

Start in a repo with [`monke.yml`](#configure-a-repo).

```bash
mt spawn banana
mt diff
mt swing '^'             # Return to the Source checkout
mt swing banana          # Return to the Session
```

When finished, run `mt chop banana`. Chop preserves local branches and deletes
ignored files with the worktrees. If a worktree directory is missing, Git may
still hold staged changes. Recover them before using `mt chop --force`.

Preview removal across repos with `mt cleanup --dry-run`. See the
[Session guide](skills/internal/monke-worktrees/SKILL.md) for adoption,
PR navigation, and recovery.

### Diff delivery

`mt diff` opens Codiff by default. Use `mt diff --pick` to choose a base or
review local changes. With Monke See configured, `mt diff --adapter ms`
prints a browser review link. See the [Diff guide](skills/internal/monke-diff/SKILL.md)
for time-based comparisons.

## Use checkout resources

Follow the [resource commands](skills/references/internal/RESOURCES.md) to
acquire allocations, run a command with their values, and release them.
Legacy release hooks can stop infrastructure.

## Track PRs for post-merge

Use [`mt prs create`](skills/internal/pr/SKILL.md#publish-and-verify) to create
and track a GitHub PR, or register an existing PR with its T3 thread and checkout.

```bash
mt prs track "$pr_url" --thread "$thread_id" --checkout "$checkout"
```

On macOS and Linux, `mt prs poll` runs every five minutes. It groups tracked
merges by repository and base branch and starts one
[verification thread](skills/internal/post-merge/SKILL.md) per group in the
Source checkout, on the first [post-merge model](#model-roles). Later merges
join the active batch, and failed starts retry on the next poll.

Link each PR to its T3 thread and keep automatic settlement on. Once the thread
settles and CI passes, the poller cleans up
[routine changes](skills/internal/post-merge/SKILL.md#load-the-contracts) without
a thread when safe. It hands off other checkouts for verification. A Git-ignored
file in root `plans/` or `reports/` triggers a handoff unless the Source
checkout has an identical copy at that path. The poller skips symlinks there.
The verification thread [decides which files to keep](skills/internal/post-merge/SKILL.md#finish-the-merge)
before removing the checkout.

`mt prs list` shows outstanding work. A stopped verification thread keeps its
batch: resume it, or give the batch ID to a new verification thread if it was
deleted. Later merges start a new batch.

If you plan to handle post-merge yourself, run
`mt prs untrack "$pr_url"` before merging to avoid a second handoff.

## Configure a repo

Set `PORT=3000` in `apps/api/.env` in the Source checkout. With this
`monke.yml` at the repo root, Monke replaces that value with the assigned
port in each Session worktree.

```yaml
apps:
  api:
    path: apps/api
    mappings:
      - port: API_PORT
        env: PORT
```

See the [configuration reference](skills/internal/monke-config/references/monke-yml.md)
for dependencies and resources, and the [repo guide](skills/internal/monke-config/SKILL.md)
for `PR.md` and `POST_MERGE.md`.

## Agent skills

Run `mt skills configure` to choose which agents receive skills.
To link a local skill source to one project, run this in the Consumer repo.

```bash
mt skills add ../banana-workflows --project
```

See the [skills guide](skills/internal/monke-skills/SKILL.md) for global and
project installs. For imports pinned in `monke.yml`, see
[maintain imported guidance](docs/skill-imports.md).

### Model roles

Monke presets configure [model roles](docs/reference/agent-guidance.md) on
this machine. Your harness selects the main thread's model. A fresh install
uses `default`. Try `work` if Astra is unavailable.

```bash
mt models preset              # Show the active preset
mt models preset work
mt models get reviewer        # Reviewer and fallbacks
mt models get council         # Parallel members
```

When the reviewer has fallbacks, `mt models get reviewer` asks the calling
agent to pick the first available model outside its own family.

To replace a role's full list, pass at most one `provider:model:effort` per model
family. Switching presets preserves each preset's overrides.

```bash
mt models set council claudeAgent:claude-opus-5-6:xhigh codex:gpt-6.2-sol:high
mt models reset council       # Restore this preset's council
mt models preset default      # Switch back
```

## Run skill evals

Run `mt evals` from any project that uses [shared or personal eval collections](packages/evals/README.md). Monke bundles the same commands as `mts-evals`, so you don't need to install a separate CLI.

```bash
mt evals affected --dry-run           # Preview suites selected by project or eval edits
mt evals all --dry-run --pinned       # Preview every suite without local eval edits
mt evals all --suite greetings        # Run one suite by its exact name
mt evals affected                     # Run selected suites with your approved model
```

## Update

Check with `mt update --check` and install with `mt update`. Updating a Local
tool install activates a Release install and preserves the Source checkout.
See [update recovery](skills/internal/monke-install/SKILL.md#update-and-recovery)
if local edits block the update.

## Development

Install [Vite+](https://viteplus.dev/guide/), then run these commands from this checkout.

```bash
vp install
vpr install:local
```

Rerun the local install after CLI changes before testing from another repo.

After changing a skill, preview the affected evals with `bun run evals affected --dry-run`.
Eval commands use a [matching local eval checkout](packages/evals/README.md#edit-a-skill-and-its-eval-together) when available. Add `--pinned` to ignore it.
Run `vpr skills:check` to check links and then run the affected evals against your
[configured model](packages/evals/README.md#run-against-a-model). Live runs can use model quota.
CI runs `vpr skills:check-links`, which works without collection or model access.

See [repository instructions](AGENTS.md) for checks, terminology, and issue tracking.
