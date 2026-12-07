# Post-merge contract

- **Scope:** merges and direct pushes to `main` that change a release input, as
  decided by `hasReleaseOwnedChangesBetween` in `src/release-bundle.ts`. Other
  changes need only routine cleanup.
- **Authority:** a change in scope authorizes refreshing the Active tool install
  on this machine and on every reachable linked host. Stop for the user only for
  a Customized release install, an Installed source checkout that has uncommitted
  changes or is not on `main`, or a concrete risk this contract misses.
- **Hosts:** this machine and each reachable environment from
  `t3_environment_links`. On a linked host, pipe each command below to
  `ssh <label> '$SHELL -lis'` on stdin, which returns the command's exit status.
  A non-interactive ssh `PATH` can miss `~/.local/bin/mt` or find an unrelated
  `mt`. Report an unreachable host or a host without `mt` as pending.

## Refresh each host

Run `mt --version` on the host to identify the install kind.

- **Local tool install.** When `mt --version` starts with `local+`, change to the
  host's Installed source checkout from `sourceCheckout` in
  `$(mt home)/current/install-manifest.json`. Run `git pull --ff-only origin main`,
  `bun install --frozen-lockfile`, and `bun run install:local`.
- **Release install.** When `mt --version` prints a semantic version, wait for
  the release gate on the merge commit:

  ```sh
  mt prs wait-for-gate --repo monke-together-strong/monke-tools --sha <mergeCommit> \
    --workflow 'Publish monke-tools Release' --job 'Publish Mainline Release'
  ```

  When it prints `passed`, run `mt update`. When it prints `skipped`, report the
  host as unchanged.

## Verify each host

Each item is a check. A host that fails one fails post-merge verification.

1. On a Local tool install, the merge commit is an ancestor of the install's
   `sourceCommit` from `$(mt home)/current/install-manifest.json`:
   `git -C <sourceCheckout> merge-base --is-ancestor <mergeCommit> <sourceCommit>`.
   On a Release install that updated, `mt --version` prints the release the gate
   published.
2. Every relative link in Markdown that `mt` installed resolves from its installed
   path whenever it resolves from its source. This covers files under each
   agent's `skills` and `references` folders whose real path is inside
   `$(mt home)` or the Installed source checkout. On a Release install without
   `bun`, report this check as pending.

   ```sh
   bun -e '
   import { existsSync, readFileSync, realpathSync } from "node:fs";
   import path from "node:path";
   const [mtHome] = process.argv.slice(1);
   const home = process.env.HOME;
   const { sourceCheckout } = JSON.parse(readFileSync(path.join(mtHome, "current/install-manifest.json"), "utf8"));
   const managed = [mtHome, sourceCheckout].filter(Boolean).map((root) => realpathSync(root) + path.sep);
   let unresolved = 0;
   for (const agent of [".claude", ".codex", ".cursor", ".gemini/config"]) {
     for (const folder of ["skills", "references"]) {
       const root = path.join(home, agent, folder);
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
   }
   process.exit(unresolved ? 1 : 0);
   ' "$(mt home)"
   ```

   Report each unresolved link with the host, file path, and link target. Do not
   repair installed copies by hand.
