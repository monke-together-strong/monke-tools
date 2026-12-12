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
});
