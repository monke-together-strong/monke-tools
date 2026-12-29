# @monke-together-strong/evals

Run skill evals from private GitHub repositories. A project can share a collection with the team. Each contributor can add personal collections without editing the project.

## Preview a change

Use Git and Node.js 24.8+ or Bun 1.5+ on a Unix system. Install the package as a dev dependency, then add a script to the project's `package.json`.

```json
{ "scripts": { "evals": "mts-evals" } }
```

Commit `evals.yaml` in the project root to share a collection. That file exposes each collection's repository name and commit ID to everyone who can read the project. Use the same GitHub owner as the project's `origin`. For personal collections only, omit this file.

```yaml
version: 1
collections:
  - repo: example/team-evals
    rev: "0123456789abcdef0123456789abcdef01234567"
```

After editing a skill, preview the selection from the project root. With npm, replace `bun run evals` in any example with `npm run evals --`.

```sh
bun run evals affected --dry-run
bun run evals all --dry-run --json
```

The first preview uses your existing HTTPS or SSH Git credentials to fetch the collection's default branch into a private Git cache. The pinned commit must belong to that history. Later previews of the same pin work offline. Review the new revision before updating a pin. No command executes code from a collection.

`affected` compares the working tree, including non-ignored untracked files, with the merge base of HEAD and the default branch. Use `--base <ref>` to choose another base. A change to a watched path, an input, or the required read selects that suite. Changing `evals.yaml` selects every suite. Use `--checkout <dir>` to select a different checkout.

## Add personal checks

```sh
bun run evals add my-account/extra-evals --rev <full-commit-sha>
bun run evals affected --dry-run
bun run evals remove my-account/extra-evals
```

Repeat `add` to update a pin. Suite names must be unique across collections. Linked worktrees share settings. Another clone starts with only the team list. Removing a collection leaves its cache on disk.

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

Run only trusted projects and pins. Approve a Responses API endpoint and model for this clone. Supply `MONKE_EVALS_API_KEY` through the environment. Live runs can cost money.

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
