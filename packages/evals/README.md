# @monke-together-strong/evals

Run skill evals from private GitHub repositories. A project can share a collection with the team. Each contributor can add personal collections without editing the project.

## Preview a change

If you have Monke installed, skip the standalone install below and use `mt evals`. Replace `bun run evals` or `mts-evals` with `mt evals` in any example. `mt evals` and `mts-evals` share the same settings, cache, and run summaries.

For a standalone install, use Git and Node.js 24.8+ or Bun 1.5+ on a Unix system. Install the package as a dev dependency, then add a script to the project's `package.json`.

```json
{ "scripts": { "evals": "mts-evals" } }
```

Commit `evals.yaml` in the project root to share a collection. That file exposes each collection's repository name, and any fixed commit ID, to everyone who can read the project. Use the same GitHub owner as the project's `origin`. For personal collections only, omit this file.

```yaml
version: 1
collections:
  - repo: example/team-evals
```

Each run uses the latest commit on the collection's default branch and prints its short ID. A changed eval can therefore fail a skill that nobody edited. To control when evals change, add `rev` with a full commit SHA and update it yourself.

```yaml
- repo: example/team-evals
  rev: "0123456789abcdef0123456789abcdef01234567"
```

After editing a skill, preview the selection from the project root. With npm, replace `bun run evals` in any example with `npm run evals --`.

```sh
bun run evals affected --dry-run
bun run evals all --dry-run --json
bun run evals all --suite greetings --dry-run
```

The runner uses your HTTPS or SSH credentials to fetch the collection's default branch into a private Git cache. Without `rev`, it checks GitHub on every run. If GitHub is unavailable, it uses the last commit fetched and says so. A fixed commit must belong to the default branch's history, and later runs with it work offline. No command executes code from a collection.

`affected` compares the working tree, including non-ignored untracked files, with the merge base of HEAD and the default branch. Use `--base <ref>` to choose another base. A change to a watched path, an input, or the required read selects that suite. Changing `evals.yaml` selects every suite. Use `--checkout <dir>` to select a different checkout.

Use `all --suite greetings` to run just the `greetings` suite and its judge controls. With `affected --suite greetings`, the suite runs only if changes select it. Use the exact name from `pack.yaml`. An unknown name exits with code 2, even in a dry run.

## Edit a skill and its eval together

Suppose you have `project` and `team-evals` side by side. Edit `project/skills/greet/SKILL.md` and add a case in `team-evals/examples.json`. From `project`, compare both versions of the eval against your current skill.

```sh
bun run evals affected --dry-run
bun run evals affected --dry-run --pinned
```

The first preview includes the new case before you commit it. The second preview ignores your clone and uses the registered commit, which is the latest one when `rev` is omitted. If you edit only the case file, the first preview selects its suite and `--pinned` selects nothing. Remove `--dry-run` to run the selected suites. Use `all --pinned` to run every suite at its registered commit.

The runner looks beside the project's source checkout, the original working copy, for a clone whose directory name and GitHub `origin` match a registered collection. A local checkout must contain the registered commit in its history. Newer commits count as local changes, including after a push if `rev` is fixed. A clean checkout behind the registered commit uses the registered commit.

When the runner uses a local checkout or skips one for lack of a branch match, it reports the count. Review local changes before running against a model. A local `pack.yaml` can change which project files the provider sees.

`affected` compares local case and control files with the registered commit and selects every suite that uses a changed file. Editing `pack.yaml` selects the whole collection. `--base` affects only project files.

### Work on two branches at once

In a linked project worktree, the runner looks for the same full branch name in the eval clone's Git worktree list. For example, with a project worktree on `feature/greet`, create the matching eval worktree from the parent of the two clones.

```sh
git -C team-evals worktree add -b feature/greet ../greet-evals origin/HEAD
```

Run the usual eval command from the project worktree. Git records where the eval worktree lives, so the two paths can be unrelated. The runner only reads existing checkouts. Removing the project worktree leaves the eval worktree intact.

An unmatched linked worktree or a detached project uses the registered commit. From the project's source checkout, an exact branch match wins. Otherwise, the runner uses the eval source checkout when both source checkouts are on branches and either is on its default branch. Set `MTS_EVALS_PINNED=1` to bypass local discovery in scripts.

## Add personal checks

```sh
bun run evals add my-account/extra-evals
bun run evals affected --dry-run
bun run evals remove my-account/extra-evals
```

Add `--rev <full-commit-sha>` to stay on one commit. Repeat `add` to change it, or omit `--rev` to follow the latest again. Suite names must be unique across collections. Linked worktrees share settings. Another clone starts with only the team list. Removing a collection leaves its cache on disk.

An interrupted save can leave a `.yaml.lock` file in `monke-evals/` under the XDG config directory. Confirm that no command is saving settings before you remove a stale lock.

## Write a collection

For a project at `github.com/example/project`, put these two files in the private collection. Keep case files outside the project.

`pack.yaml`

```yaml
target: example/project
suites:
  - name: greetings
    watch: ["skills/greet/**"]
    read: skills/greet/SKILL.md
    cases: [examples.json]
    runs: 2
```

`examples.json`

```json
{
  "skill_name": "greet",
  "evals": [{ "id": 1, "prompt": "Greet Sam.", "assertions": ["Uses Sam's name."] }]
}
```

Case IDs must be unique within the suite. Use `inputs` to list additional project files. The runner skips Git-ignored files except explicitly named Markdown guides under `skills/imported/` or `skills/references/imported/`.

`affected` skips all Git-ignored files. If `inputs` or `read` names a Git-ignored guide, add the tracked file that pins it to `watch`. For example, add `monke.yml` for imported guides.

Use `controls` to name a JSON file of judge checks, for example `[{"case":1,"answer":"Hello!","mustFail":[1]}]`. Each listed assertion must fail, counting from one. An empty list requires every assertion to pass.

## Run against a model

Run only trusted projects and collections. Approve a Responses API endpoint and model for this clone. Supply `MONKE_EVALS_API_KEY` through the environment. Live runs can cost money.

```sh
bun run evals provider --base-url https://api.openai.com/v1 --model <model>
bun run evals affected
```

The provider receives prompts, grading data, and requested contents from the suite's watched files, inputs, and required read. Review those paths for sensitive files. The model can read only from an in-memory snapshot.

Judge controls run first. A required read must happen before the answer. A case passes only if every assertion passes on every run. The built-in runner tests the model and skill text directly. Agent skill discovery requires a separate test.

Exit 0 means every matching suite passed or none matched. Exit 1 means a case failed. Exit 2 means the run was unavailable, including missing Git access or failed calibration. The CLI prints aggregate counts. Under the XDG config, cache, and state directories, `monke-evals/` stores clone settings, private Git data, and per-run summaries respectively. Protect all three.

## Use another runner

```ts
import { checkoutRoot, plan } from "@monke-together-strong/evals";

const { summary } = plan(checkoutRoot("."), "affected", "origin/main");
```

Only the summary is suitable for shared logs. `mts-evals export --checkout <dir> --output <empty-dir>` writes numbered collection directories with the approved provider and private cases. Use an absolute, owner-only directory outside Git and delete it after use.

By default, `export` ignores local collections so older runners can select suites from project changes alone. Set `MTS_EVALS_EXPORT_LOCAL=1` to enable local discovery. Each `local` entry in the version 1 receipt has a zero-based collection `index` and `changed` suite indexes. Include those `changed` suites alongside suites matched by project changes. `skippedLocal` counts unmatched checkouts. The receipt omits `local` when empty and `skippedLocal` when zero. `--pinned` and `MTS_EVALS_PINNED=1` override `MTS_EVALS_EXPORT_LOCAL=1`.
