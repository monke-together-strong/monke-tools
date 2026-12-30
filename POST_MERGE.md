# Post-merge contract

<!-- mt: routine-ci docs/ tests/ AGENTS.md CLAUDE.md GLOSSARY.md README.md -->

- **Scope:** merges and direct pushes to `main` that change a release input, as
  decided by `hasReleaseOwnedChangesBetween` in `src/release-bundle.ts`. Other
  changes need only routine cleanup.
- **Authority:** a change in scope authorizes refreshing the Active tool install
  on this machine and on every reachable linked host. This includes switching a
  clean Installed source checkout to `main` without asking for approval. Stop for
  the user only for a Customized release install, uncommitted changes, local
  `main` commits missing from `origin/main` after the pull, or a concrete risk
  this contract misses.
- **Hosts:** this machine and each reachable host from `t3_environment_links`.
  Pipe remote commands to `ssh <label> '$SHELL -lis'` to find the right `mt`.
  If SSH can't connect, use `delegate_task` with `target.environmentId` set to
  that host's ID to refresh and verify only that host. Report unreachable
  hosts or missing `mt` as pending.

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
