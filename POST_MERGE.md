# Post-merge contract

- **Scope:** merges and direct pushes to `main` that change `src/`, `scripts/`,
  `skills/`, `instructions/`, `monke.yml`, `package.json`, `bun.lock`, or
  `tsconfig.json`. Other changes need only routine cleanup.
- **Authority:** a change in scope authorizes refreshing the Active tool install
  on this machine and on every reachable linked host. Stop for the user only for
  a Customized release install, an Installed source checkout that has uncommitted
  changes or is not on `main`, or a concrete risk this contract misses.
- **Hosts:** this machine and each reachable environment from
  `t3_environment_links`, accessed over `ssh <label>`. Report an unreachable host
  or a host without `mt` as pending.

## Refresh each host

Run `mt --version` on the host to identify the install kind.

- **Local tool install.** When `mt --version` starts with `local+`, change to the
  host's Installed source checkout from `sourceCheckout` in
  `$(mt home)/current/install-manifest.json`. Run `git pull --ff-only origin main`.
  When `package.json` or `bun.lock` changed, run `vp install --frozen-lockfile`.
  Then run `vpr install:local`.
- **Release install.** When `mt --version` prints a semantic version, wait for
  the release gate on the merge commit:

  ```sh
  mt prs wait-for-gate --repo monke-together-strong/monke-tools --sha <mergeCommit> \
    --workflow 'Publish monke-tools Release' --job 'Publish Mainline Release'
  ```

  When it prints `passed`, run `mt update`. When it prints `skipped`, report the
  host as unchanged.

## Verify each host

1. `mt --version` reports `local+<short-sha>` for the merge commit or a later
   `main` commit on a Local tool install, or the published release on a Release
   install that updated.
2. Every relative link that resolves from a skill's source also resolves from
   its installed path:

   ```sh
   bun -e '
   import { existsSync, realpathSync } from "node:fs";
   import path from "node:path";
   const home = process.env.HOME;
   let unresolved = 0;
   for (const root of [".claude/skills", ".codex/skills", ".cursor/skills", ".gemini/config/skills"]) {
     if (!existsSync(path.join(home, root))) continue;
     for (const file of new Bun.Glob("**/SKILL.md").scanSync({ cwd: path.join(home, root), followSymlinks: true, onlyFiles: false })) {
       const skill = path.join(home, root, file);
       const source = path.dirname(realpathSync(skill));
       for (const [, link] of (await Bun.file(skill).text()).matchAll(/\]\((?![a-z][a-z0-9+.-]*:|[/#])([^)#\s]+)/giu)) {
         const installed = path.normalize(path.join(path.dirname(skill), link));
         if (existsSync(path.join(source, link)) && !existsSync(installed)) {
           unresolved += 1;
           console.log(`${skill}: ${link}`);
         }
       }
     }
   }
   process.exit(unresolved ? 1 : 0);
   '
   ```

Report each unresolved link as pending, with the host, `SKILL.md` path, and link
target. Do not repair installed copies by hand.
