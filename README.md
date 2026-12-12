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

In a repo with `monke.yml`, create a Session and review your changes. Spawn
prepares the repo's worktrees, environment, and dependencies.

```bash
mt spawn banana
mt diff
mt swing '^'             # Return to the Source checkout
mt swing banana          # Return to the Session
```

When finished, run `mt chop banana`. Chop preserves local branches and deletes
ignored files with the worktrees. To find Sessions eligible for removal across
repos, run `mt cleanup --dry-run` before `mt cleanup`. The [Session guide](skills/internal/monke-worktrees/SKILL.md)
covers branch selection, worktree adoption, PR navigation, and cleanup recovery.

### Diff delivery

`mt diff` opens desktop Codiff by default. Run `mt diff configure` to save a
different adapter. With Monke See installed and configured, `mt diff --adapter ms`
prints a browser review link for that invocation.

`mt diff` can use a Session's remembered base or infer one from `main` or `master`
history. On either branch, `mt diff` shows local changes. Run
`mt diff --pick` to choose a base or review local changes only. See
`mt diff --help` for explicit comparisons and the [Diff guide](skills/internal/monke-diff/SKILL.md)
for time-based comparisons.

## Use checkout resources

With resources configured in `monke.yml`, run these commands in a
[Source checkout or Session worktree](GLOSSARY.md#session-topology).

```bash
mt setup
# Start any infrastructure required by the repo's resource modules.
mt resources acquire
mt resources exec -- <command>
mt resources release
```

Release keeps the checkout and its infrastructure. See [resource commands](skills/references/internal/RESOURCES.md)
for reuse and recovery.

## Run post-merge after external merges

In T3 Code, create and track a PR in one command.

```bash
mt prs create --thread <thread-id> --checkout <checkout> -- \
  --base main --head <branch> --title <title> --body-file <body-file>
```

Use `mt prs track` for an existing PR. When a tracked PR merges outside its
owning thread, `mt prs poll` asks the thread to run post-merge. If delivery
fails, the poller tries to start a new thread for the PR on the first
[`post-merge` model](#model-roles). Run `mt prs untrack <url>` before merging
a PR yourself. The [post-merge skill](skills/internal/post-merge/SKILL.md) describes
cleanup and when verification needs a separate thread.

## Configure a repo

Add `monke.yml` at the repo root. This example maps an assigned Session port into
`PORT` in `apps/api/.env`.

```yaml
apps:
  api:
    path: apps/api
    mappings:
      - port: API_PORT
        env: PORT
```

See the [configuration reference](skills/internal/monke-config/references/monke-yml.md)
for dependencies, env files, seed paths, and resources. For `PR.md` and
`POST_MERGE.md`, see the [repo configuration guide](skills/internal/monke-config/SKILL.md).

## Agent skills

Run `mt skills configure` to select agents or change the saved targets. Select
**All built-in agents, including future ones** to cover every built-in agent
across releases. Codex, Claude, and Antigravity also receive Global agent
instructions in a Managed instruction section.

To use skills from a local checkout in one project, run `mt skills add` inside the Consumer repo:

```bash
mt skills add ../banana-workflows --project
```

See the [skills guide](skills/internal/monke-skills/SKILL.md) to create or adopt a
global skill, import personal skills, or sync project installs to other worktrees.

Imported guidance is generated from the commit pins in `monke.yml`. See [maintain imported guidance](docs/skill-imports.md) for restoration, complete update review, and review-cache cleanup.

### Model roles

Choose a preset once per machine. `default` is active on a fresh install.
Use `work` where Astra and Fable are unavailable.

```bash
mt models preset              # Show the active preset
mt models preset work         # Switch to work
mt models get council         # Show the regular council
mt models get council-smart   # Show the smart council
mt models preset default      # Switch back
```

| Role            | Default                                     | Work                                      |
| --------------- | ------------------------------------------- | ----------------------------------------- |
| `council`       | Opus 5.5 XHigh, Astra 6.3 High, Neon XHigh  | Opus 5.5 XHigh, Sol 6.2 High, Neon XHigh  |
| `council-smart` | Fable 5.2 High, Astra 6.3 XHigh, Neon XHigh | Opus 5.5 XHigh, Sol 6.2 XHigh, Neon XHigh |
| `reviewer`      | Opus 5.5 High, fallback Neon High           | Sol 6.2 High, fallback Neon High          |

Both councils run every listed member in parallel. Both presets use Neon High
with Opus 5.5 High as fallback for `writer` and Opus 5.5 High for `post-merge`.

We prefer cross-model review so a different model family can challenge
assumptions the implementer made. The default preset pairs Astra implementation
with Opus review. Work pairs Opus implementation with Sol review. If you change
your usual implementation model, choose a reviewer from another family.

To customize one role in the active preset, pass its full list in order.
Switching presets preserves each preset's overrides.

```bash
mt models set council claudeAgent:claude-opus-5-5:xhigh codex:gpt-6.2-sol:high
mt models get council
mt models reset council       # Restore this preset's council
```

Each entry is `provider:model:effort`. Run `mt models set --help` for supported
providers and efforts. Use canonical model IDs and at most one model per
family (the part before the first hyphen, such as `claude` or `gpt`).
Skills can use any provider serving the requested model. When `mt prs poll`
starts a post-merge thread, it uses only the first entry and its T3 provider.

`$(mt home)/config.yml` stores the selection in `modelPreset` and role overrides
in `models` for the default preset or `workModels` for work. These settings
apply to Monke roles. The main thread still uses the model selected in your
agent harness.

## Update

```bash
mt update --check         # Check without changing the install
mt update                # Activate the latest stable release
```

Updating a Local tool install switches to a Release install and preserves the Source
checkout. Changes to installed release guidance block updates. See the
[update recovery guide](skills/internal/monke-install/SKILL.md#update-and-recovery).

## Development

Install [Vite+](https://viteplus.dev/guide/), then run these commands from this checkout.

```bash
vp install
vpr install:local
```

Rerun the local install after CLI changes before testing from another repo.
See [repository instructions](AGENTS.md) for checks, terminology, and issue tracking.
