import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  getExpectedWorktreePath,
  resolveRepoContext,
  validateWorktreeForSession
} from "../src/git.ts";
import { createRuntime } from "../src/runtime.ts";
import { createRepo, git, makeTempDir } from "./helpers.ts";

describe("Git operations", () => {
  it("identifies a slash-delimited Session and rejects a same-named repository as its owner", () => {
    const sandbox = makeTempDir("git-repo-identity");
    const sourceRoot = createRepo(path.join(sandbox, "first", "root"), { "note.txt": "base\n" });
    const otherRoot = createRepo(path.join(sandbox, "second", "root"), { "note.txt": "other\n" });
    const home = path.join(sandbox, "home");
    const worktreePath = getExpectedWorktreePath(home, sourceRoot, "feature/foo");
    git(sourceRoot, ["worktree", "add", "-b", "feature/foo", worktreePath]);

    const runtime = createRuntime({ cwd: sourceRoot, env: { MONKE_HOME: home } });
    expect(resolveRepoContext(runtime, worktreePath, home).sessionName).toBe("feature/foo");
    expect(() => {
      validateWorktreeForSession(runtime, otherRoot, worktreePath, "feature/foo");
    }).toThrow(/Expected worktree .* to belong to /u);
  });

  it("reads the roots and branch of a checkout whose path contains a newline", () => {
    const sandbox = makeTempDir("git-newline-path");
    const sourceRoot = createRepo(path.join(sandbox, "line one\nline two "), { "a.txt": "a\n" });
    const branch = git(sourceRoot, ["symbolic-ref", "--short", "HEAD"]);

    expect(resolveRepoContext(createRuntime({ cwd: sourceRoot }), sourceRoot, null)).toMatchObject({
      currentBranch: branch,
      gitCommonDir: path.join(sourceRoot, ".git"),
      isSourceCheckout: true,
      worktreeRoot: sourceRoot
    });
  });

  it("reports a detached checkout as HEAD", () => {
    const sourceRoot = createRepo(path.join(makeTempDir("git-detached"), "root"), {
      "a.txt": "a\n"
    });

    git(sourceRoot, ["checkout", "--detach"]);

    expect(
      resolveRepoContext(createRuntime({ cwd: sourceRoot }), sourceRoot, null).currentBranch
    ).toBe("HEAD");
  });

  it.each([
    { error: /unknown revision/u, kind: "without commits", setup: ["init"] },
    { error: /must be run in a work tree/u, kind: "that is bare", setup: ["init", "--bare"] },
    { error: /not a git repository/u, kind: "that Git does not recognize", setup: ["--version"] },
    {
      env: { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" },
      error: /dubious ownership[\s\S]*safe\.directory/u,
      kind: "owned by another user",
      setup: ["init"]
    }
  ])("passes on Git's explanation for a repository $kind", ({ env, error, setup }) => {
    const root = makeTempDir("git-unreadable");
    git(root, setup);

    const runtime = createRuntime({
      cwd: root,
      env: { ...env, GIT_CEILING_DIRECTORIES: path.dirname(root) }
    });

    expect(() => resolveRepoContext(runtime, root, null)).toThrow(error);
  });
});
