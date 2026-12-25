# Post-merge contract

<!-- mt: routine-ci docs/ tests/ AGENTS.md CLAUDE.md GLOSSARY.md README.md -->

- **Scope:** merges and direct pushes to `main` that meet either condition.
  Other changes need only routine cleanup.
  - A release input changed in this commit, or in an earlier one that no Release
    includes yet, as decided by `hasUnreleasedChanges` in
    `src/release-bundle.ts`: refresh and verify each host.
  - The `version` changed in `packages/kit/package.json` or
    `packages/oxc-config/package.json`, as in a `Version Packages` PR:
    [confirm the npm packages](#confirm-the-npm-packages).
- **Authority:** a release input change authorizes refreshing the Active tool
  install on this machine and on every reachable linked host. This includes
  switching a clean Installed source checkout to `main` without asking for
  approval. Stop for the user only for a Customized release install, uncommitted
  changes, local `main` commits missing from `origin/main` after the pull, or a
  concrete risk this contract misses.
- **Hosts:** this machine and each reachable environment from
  `t3_environment_links`. On a linked host, pipe each command below to
  `ssh <label> '$SHELL -lis'`. A non-interactive ssh `PATH` can miss
  `~/.local/bin/mt` or find an unrelated `mt`. Report an unreachable host or a
  host without `mt` as pending.

## Confirm the npm packages

1. Wait for the publish job on the merge commit:

   ```sh
   mt prs wait-for-gate --repo monke-together-strong/monke-tools --sha <mergeCommit> \
     --workflow 'Publish Packages' --job 'Version Or Publish'
   ```

   A newer push to `main` cancels this run, and the gate prints `failed` with
   `concluded cancelled`. The run on the newer commit takes over publishing.
   Repeat the command with the `headSha` of the newest run from
   `gh run list --repo monke-together-strong/monke-tools --workflow publish-packages.yml --branch main --limit 1 --json headSha`.

2. After a run finishes without being replaced, check npm for both packages,
   whether the gate passed or failed. The job can pass while a package whose
   earlier publish failed is still missing.

   ```sh
   for package in kit oxc-config; do
     version="$(git show <mergeCommit>:packages/$package/package.json | jq -r .version)"
     npm view "@monke-together-strong/$package@$version" version
   done
   ```

   Each package must print its version. On `E404`, report the check as failed
   with the package and version.

## Refresh each host

- **Local tool install.** When `mt --version` starts with `local+`, change to the
  host's Installed source checkout from `sourceCheckout` in
  `$(mt home)/current/install-manifest.json`. Check `git status --porcelain`.
  When clean and on another branch, run `git switch main`. Keep the previous
  branch and its commits intact. If Git refuses the switch, report the blocker
  without forcing it. On `main`, run `git pull --ff-only origin main` and verify
  `git merge-base --is-ancestor HEAD origin/main` before running
  `bun install --frozen-lockfile` and `bun run install:local`.
- **Release install.** When `mt --version` prints a semantic version, wait for
  the release gate on the merge commit:

  ```sh
  mt prs wait-for-gate --repo monke-together-strong/monke-tools --sha <mergeCommit> \
    --workflow 'Publish monke-tools Release' --job 'Publish Mainline Release'
  ```

  When it prints `passed`, run `mt update`. When it prints `skipped`, report the
  host as unchanged.

## Verify each host

1. On a Local tool install, the merge commit is an ancestor of the install's
   `sourceCommit` from `$(mt home)/current/install-manifest.json`:
   `git -C <sourceCheckout> merge-base --is-ancestor <mergeCommit> <sourceCommit>`.
   On a Release install that updated, `mt --version` prints the release the gate
   published or a later one.
2. Each relative Markdown link that resolves at its source must also resolve
   after installation. This check covers simple paths in built-in targets from
   Monke home or the Installed source checkout. Check custom roots and external
   sources separately. Use a Markdown parser for complex paths such as those
   with spaces or percent encoding. Report incomplete coverage as pending,
   including on hosts without Bun.

   ```sh
   bun -e '
   import { existsSync, readFileSync, realpathSync } from "node:fs";
   import path from "node:path";
   const [mtHome] = process.argv.slice(1);
   const home = process.env.HOME;
   const { sourceCheckout } = JSON.parse(readFileSync(path.join(mtHome, "current/install-manifest.json"), "utf8"));
   const managed = [mtHome, sourceCheckout].filter(Boolean).map((root) => realpathSync(root) + path.sep);
   let unresolved = 0;
   const roots = [".claude", ".codex", ".cursor", ".gemini/config"].flatMap((agent) =>
     ["skills", "references"].map((folder) => path.join(home, agent, folder))
   );
   const config = path.join(home, ".gemini/config/skills.json");
   if (existsSync(config)) {
     for (const entry of JSON.parse(readFileSync(config, "utf8")).entries ?? []) {
       if (entry.managedBy === "monke-tools") roots.push(entry.path);
     }
   }
   for (const root of roots) {
     if (!existsSync(root)) continue;
     for (const file of new Bun.Glob("**/*.md").scanSync({ cwd: root, followSymlinks: true })) {
       const installed = path.join(root, file);
       const source = realpathSync(installed);
       if (!managed.some((prefix) => source.startsWith(prefix))) continue;
       for (const [, link] of readFileSync(installed, "utf8").matchAll(/(?:\]\(|^ {0,3}\[[^\]]+\]:[ \t]*)<?(?![a-z][a-z0-9+.-]*:|[/#])([^)#\s>]+)/gimu)) {
         if (existsSync(path.join(path.dirname(source), link)) && !existsSync(path.join(path.dirname(installed), link))) {
           unresolved += 1;
           console.log(`${installed}: ${link}`);
         }
       }
     }
   }
   process.exit(unresolved ? 1 : 0);
   ' "$(mt home)"
   ```

   Report each unresolved link with the host, file path, and link target. Do not
   repair installed copies by hand.
