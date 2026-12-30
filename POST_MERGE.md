# Post-merge

<!-- mt: routine-ci docs/ tests/ AGENTS.md CLAUDE.md GLOSSARY.md README.md -->

For changes to `main`, run the following with full commit IDs. On `false`, only clean up.

```sh
bun scripts/release-bundle.ts relevant --before <previousMain> --after <mergeCommit>
```

Refresh this machine and each reachable host from `t3_environment_links`.
Pipe remote commands to `ssh <label> '$SHELL -lis'`. If SSH can't connect,
use `delegate_task` with that host's ID in `target.environmentId` to refresh
and verify that host alone. Mark unreachable hosts or missing `mt` as pending.

## Refresh by `mt --version`

**Local builds** (`local+`). Use `sourceCheckout` from
`$(mt home)/current/install-manifest.json`. Stop if `git status --porcelain`
shows changes. Switch clean checkouts without asking. Never force a switch or pull.

```sh
git switch main &&
git pull --ff-only origin main &&
git merge-base --is-ancestor HEAD origin/main &&
bun install --frozen-lockfile &&
bun run install:local
```

Verify the new manifest with `git merge-base --is-ancestor <mergeCommit> <sourceCommit>`.

**Releases**. Stop for customized installs. Run the gate once per merge.

```sh
mt prs wait-for-gate --repo monke-together-strong/monke-tools --sha <mergeCommit> \
  --workflow 'Publish monke-tools Release' --job 'Publish Mainline Release'
```

On `passed`, run `mt update`. Verify `mt --version` is the published version or newer.
On `skipped`, leave the install unchanged.

## Check installed links

Run `bun scripts/check-installed-skill-links.ts "$(mt home)"` on each host.
For hosts without a checkout, build once with
`bun build scripts/check-installed-skill-links.ts --target=bun` and pipe the
output to `bun - "$(mt home)"` on the host.

Check custom roots and external sources separately. Mark incomplete checks
as pending. Report broken links by host, file, and target. Never edit installed copies.

Summarize verified hosts in one count. Name only exceptions.
