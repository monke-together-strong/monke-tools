import { mkdirSync } from "node:fs";
import path from "node:path";

import { CheckoutResourceStore, resourceOwner } from "../src/checkout-resource-store.ts";
import { getExpectedWorktreePath } from "../src/git.ts";
import { getSessionStateFilePath, saveSessionState } from "../src/session-state-store.ts";
import {
  completeSessionState,
  createConfiguredRepo as createRepo,
  git,
  makeTempDir,
  materializedRepoState,
  write
} from "./helpers.ts";

/** Git command that reads a checkout's roots and branch. A race after it is too late for that read. */
export const REPO_CONTEXT_READ =
  "rev-parse --path-format=absolute --show-toplevel --// --git-common-dir --// --symbolic-full-name HEAD";

export type DirtyKind = "modified" | "staged" | "untracked";

export function dirtyWorktree(worktreePath: string, dirtyKind: DirtyKind) {
  if (dirtyKind === "untracked") {
    write(worktreePath, "scratch.txt", "untracked\n");

    return;
  }

  write(worktreePath, "README.md", `${dirtyKind}\n`);

  if (dirtyKind === "staged") {
    git(worktreePath, ["add", "README.md"]);
  }
}

export function createMultiRepoSessionFixture(prefix: string, session = "banana") {
  const sandbox = makeTempDir(prefix);
  const binDirectory = path.join(sandbox, "bin");
  mkdirSync(binDirectory);
  const home = path.join(sandbox, "home");
  const cleanupLog = path.join(sandbox, "cleanup.log");

  const depRoot = createRepo(path.join(sandbox, "dep"), {
    "README.md": "dependency\n"
  });

  const root = createRepo(path.join(sandbox, "root"), {
    "README.md": "root\n"
  });

  const depWorktree = getExpectedWorktreePath(home, depRoot, session);
  const rootWorktree = getExpectedWorktreePath(home, root, session);
  git(depRoot, ["branch", session]);
  git(depRoot, ["worktree", "add", depWorktree, session]);
  git(root, ["branch", session]);
  git(root, ["worktree", "add", rootWorktree, session]);

  /** Save the Session as Spawn does when legacy resource modules hand release to cleanupCommand. */
  const recordCleanup = ({
    dep = `printf "dep|%s|%s|%s\\n" "$PWD" "$DEP_RESOURCE" "$MONKE_SESSION" >> "${cleanupLog}"`,
    root: rootCommand = `printf "root|%s|%s|%s|%s\\n" "$PWD" "$ROOT_RESOURCE" "$ROOT_DYNAMIC" "$MONKE_SESSION" >> "${cleanupLog}"`
  } = {}) => {
    const resources = new CheckoutResourceStore(home);
    resources.save({
      legacyCleanupCommand: dep,
      owner: resourceOwner(depRoot, depWorktree, session),
      resourceCommandOutputs: [],
      resourceValues: [{ env: "DEP_RESOURCE", value: `dep-${session}` }],
      version: 1
    });
    resources.save({
      legacyCleanupCommand: rootCommand,
      owner: resourceOwner(root, rootWorktree, session),
      resourceCommandOutputs: [
        { name: "root-dynamic", outputs: [{ env: "ROOT_DYNAMIC", value: `dynamic-${session}` }] }
      ],
      resourceValues: [{ env: "ROOT_RESOURCE", value: `root-${session}` }],
      version: 1
    });
    saveSessionState(
      home,
      completeSessionState({
        repos: [
          materializedRepoState({
            cleanupCommand: dep,
            cleanupObligated: true,
            sourceRoot: depRoot,
            worktreePath: depWorktree
          }),
          materializedRepoState({
            cleanupCommand: rootCommand,
            cleanupObligated: true,
            sourceRoot: root,
            worktreePath: rootWorktree
          })
        ],
        rootSourceRoot: root,
        session
      })
    );
  };

  recordCleanup();

  return {
    binDirectory,
    cleanupLog,
    depRoot,
    depWorktree,
    home,
    recordCleanup,
    root,
    rootWorktree,
    sandbox,
    session,
    statePath: getSessionStateFilePath(home, root, session)
  };
}
