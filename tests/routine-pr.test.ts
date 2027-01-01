import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { getExpectedWorktreePath } from "../src/git.ts";
import { cleanMergedPr, isRoutinePr } from "../src/routine-pr.ts";
import { getMonkeHome } from "../src/runtime.ts";
import { saveSessionState } from "../src/session-state-store.ts";
import {
  completeSessionState,
  materializedRepoState,
  createRepo,
  git,
  makeTempDir,
  write,
  writeExecutable
} from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

function fixture(files: Record<string, string> = {}) {
  const root = makeTempDir("routine-pr");
  const sourceCheckout = createRepo(path.join(root, "source"), { "README.md": "Hello.", ...files });
  git(sourceCheckout, ["remote", "add", "origin", "git@github.com:o/r.git"]);
  const headRefOid = git(sourceCheckout, ["rev-parse", "HEAD"]);

  const runtime = createTestRuntime({
    cwd: sourceCheckout,
    env: { MONKE_HOME: path.join(root, "home") },
    onStdout: () => {}
  });

  const pr = { number: 3, repo: "o/r", sourceCheckout, url: "https://github.com/o/r/pull/3" };

  const view = {
    baseRefName: "main",
    body: "",
    changedFiles: 1,
    headRefName: "feature/docs",
    headRefOid,
    isCrossRepository: false,
    mergeCommit: { oid: headRefOid },
    state: "MERGED" as const
  };

  runtime.env.PATH = [root, runtime.env.PATH].join(path.delimiter);

  function github(pages: unknown[][], checks = [{ bucket: "pass", state: "SUCCESS" }]) {
    writeExecutable(
      path.join(root, "gh"),
      `#!/bin/sh
case "$1 $2" in
  "api repos/o/r/pulls/3/files"*) echo '${JSON.stringify(pages)}' ;;
  "pr checks") echo '${JSON.stringify(checks)}' ;;
  *) exit 1 ;;
esac`
    );
  }

  return { github, pr, runtime, view };
}

describe("routine PRs", () => {
  it("accepts docs, guidance and tests when CI passed and the complete diff qualifies", async () => {
    const { github, pr, runtime, view } = fixture();
    github([
      [
        { filename: "apps/web/docs/guide.md", status: "added" },
        { filename: "CODING_STANDARDS.md", status: "modified" },
        { filename: "plans/backend.md", status: "added" },
        { filename: ".agents/rules/error-handling.md", status: "modified" }
      ],
      [{ filename: "apps/true-ice/tests/unit/check.test.ts", status: "modified" }]
    ]);
    await expect(isRoutinePr(runtime, pr, { ...view, changedFiles: 5 })).resolves.toBe(true);
  });

  it("requires complete paths on both sides of a rename and a successful CI run", async () => {
    const { github, pr, runtime, view } = fixture();
    const docs = [[{ filename: "README.md", status: "modified" }]];
    github(docs);
    await expect(isRoutinePr(runtime, pr, { ...view, changedFiles: 2 })).resolves.toBe(false);
    await expect(isRoutinePr(runtime, pr, { ...view, isCrossRepository: true })).resolves.toBe(
      false
    );
    github([[{ filename: "docs/old.md", previous_filename: "src/index.ts", status: "renamed" }]]);
    await expect(isRoutinePr(runtime, pr, view)).resolves.toBe(false);
    github([[{ filename: "src/app.ts", status: "modified" }]]);
    await expect(isRoutinePr(runtime, pr, view)).resolves.toBe(false);

    for (const checks of [
      [],
      [{ bucket: "skipping", state: "SKIPPED" }],
      [
        { bucket: "pass", state: "SUCCESS" },
        { bucket: "fail", state: "FAILURE" }
      ]
    ]) {
      github(docs, checks);
      await expect(isRoutinePr(runtime, pr, view)).resolves.toBe(false);
    }
  });

  it("honors repository and PR contracts independently at the merged revision", async () => {
    const { github, pr, runtime, view } = fixture({ "POST_MERGE.md": "Verify every change." });
    github([[{ filename: "README.md", status: "modified" }]]);
    write(pr.sourceCheckout, "POST_MERGE.md", "<!-- mt: routine-ci -->\n");
    const waiver = "## Post-Merge Verification\n\nNot required: Only documentation.";
    await expect(isRoutinePr(runtime, pr, { ...view, body: waiver })).resolves.toBe(false);
    git(pr.sourceCheckout, ["commit", "-am", "Allow docs"]);
    const mergeCommit = { oid: git(pr.sourceCheckout, ["rev-parse", "HEAD"]) };
    await expect(isRoutinePr(runtime, pr, { ...view, body: waiver, mergeCommit })).resolves.toBe(
      true
    );
    await expect(
      isRoutinePr(runtime, pr, {
        ...view,
        body: "## Post-Merge Verification\nCheck the public docs page.",
        mergeCommit
      })
    ).resolves.toBe(false);
  });

  it("limits opt-in to the contract's listed paths on both sides of a rename", async () => {
    const { github, pr, runtime, view } = fixture({
      "POST_MERGE.md": "<!-- mt: routine-ci docs/ tests/ README.md -->"
    });

    github([[{ filename: "tests/cli.test.ts", status: "added" }]]);
    await expect(isRoutinePr(runtime, pr, view)).resolves.toBe(true);
    github([[{ filename: "README.md", status: "modified" }]]);
    await expect(isRoutinePr(runtime, pr, view)).resolves.toBe(true);
    github([[{ filename: "src/cli.test.ts", status: "added" }]]);
    await expect(isRoutinePr(runtime, pr, view)).resolves.toBe(false);
    github([
      [
        {
          filename: "docs/intro.md",
          previous_filename: "skills/internal/README.md",
          status: "renamed"
        }
      ]
    ]);
    await expect(isRoutinePr(runtime, pr, view)).resolves.toBe(false);
    github([[{ filename: "docs/setup.ts", status: "added" }]]);
    await expect(isRoutinePr(runtime, pr, view)).resolves.toBe(false);
  });

  it("falls back when the only applicable contract is local and ignored", async () => {
    const { github, pr, runtime, view } = fixture({ ".gitignore": "POST_MERGE.md\n" });
    github([[{ filename: "README.md", status: "modified" }]]);
    write(pr.sourceCheckout, "POST_MERGE.md", "Check demo.");
    await expect(isRoutinePr(runtime, pr, view)).resolves.toBe(false);
  });

  it("removes only the clean PR checkout and unchanged branch", () => {
    const { pr, runtime, view } = fixture();
    const checkout = path.join(path.dirname(pr.sourceCheckout), "docs");
    git(pr.sourceCheckout, ["worktree", "add", "-b", view.headRefName, checkout]);
    const tracked = { ...pr, checkout };
    expect(cleanMergedPr(runtime, { ...tracked, repo: "other/repo" }, view)).toContain(
      "is a checkout of other/repo"
    );
    expect(cleanMergedPr(runtime, tracked, { ...view, headRefOid: "1".repeat(40) })).toContain(
      "merged head"
    );
    write(checkout, "notes", "Keep this.");
    expect(cleanMergedPr(runtime, tracked, view)).toContain("dirty worktree");
    expect(readFileSync(path.join(checkout, "notes"), "utf-8")).toBe("Keep this.");
    unlinkSync(path.join(checkout, "notes"));
    expect(cleanMergedPr(runtime, tracked, view)).toBeNull();
    expect(existsSync(checkout)).toBe(false);
    expect(git(pr.sourceCheckout, ["branch", "--list", view.headRefName])).toBe("");
    expect(cleanMergedPr(runtime, tracked, view)).toBeNull();
  });

  it("keeps a checkout until its ignored plans and reports are in the Source checkout", () => {
    const { pr, runtime, view } = fixture({ ".gitignore": "plans/\nreports/\n" });
    const source = pr.sourceCheckout;
    const checkout = path.join(path.dirname(source), "docs");
    git(source, ["worktree", "add", "-b", view.headRefName, checkout]);
    const tracked = { ...pr, checkout };
    write(checkout, "plans/stops.md", "Move stops first.");
    write(checkout, "packages/e2e/reports/run.json", "{}");
    write(source, "reports/.state/ledger.json", "{}");
    mkdirSync(path.join(checkout, "reports"));
    symlinkSync(path.join(source, "reports/.state"), path.join(checkout, "reports/.state"));
    expect(cleanMergedPr(runtime, tracked, view)).toContain("plans/stops.md");
    write(source, "plans/stops.md", "An older plan.");
    expect(cleanMergedPr(runtime, tracked, view)).toContain("plans/stops.md");
    expect(readFileSync(path.join(checkout, "plans/stops.md"), "utf-8")).toBe("Move stops first.");
    write(source, "plans/stops.md", "Move stops first.");
    write(checkout, "reports/audit.md", "Two stops missed.");
    expect(cleanMergedPr(runtime, tracked, view)).toContain("reports/audit.md");
    write(source, "reports/audit.md", "Two stops missed.");
    expect(cleanMergedPr(runtime, tracked, view)).toBeNull();
    expect(existsSync(checkout)).toBe(false);
  });

  it("keeps a branch checked out concurrently with its deletion", () => {
    const { pr, runtime, view } = fixture();
    const source = pr.sourceCheckout;
    const other = path.join(path.dirname(source), "concurrent");
    git(source, ["branch", view.headRefName]);
    const { exec } = runtime;
    runtime.exec = (command, args, options) => {
      if (command === "git" && args?.[0] === "update-ref" && args.includes("-d")) {
        git(source, ["worktree", "add", other, view.headRefName]);
      }

      return exec(command, args, options);
    };

    expect(cleanMergedPr(runtime, { ...pr, checkout: source }, view)).toContain(
      "still checked out"
    );
    expect(git(other, ["rev-parse", "HEAD"])).toBe(view.headRefOid);
  });

  it("keeps every member of a Session when only one PR is known to have landed", () => {
    const { pr, runtime, view } = fixture();
    const home = getMonkeHome(runtime);
    const session = view.headRefName;

    const dep = createRepo(path.join(path.dirname(pr.sourceCheckout), "dep"), {
      "README.md": "Dependency."
    });

    const repos = [dep, pr.sourceCheckout].map((sourceRoot) => {
      const worktreePath = getExpectedWorktreePath(home, sourceRoot, session);
      git(sourceRoot, ["worktree", "add", "-b", session, worktreePath]);

      return materializedRepoState({ sourceRoot, worktreePath });
    });

    saveSessionState(
      home,
      completeSessionState({ repos, rootSourceRoot: pr.sourceCheckout, session })
    );
    const checkout = getExpectedWorktreePath(home, pr.sourceCheckout, session);
    expect(cleanMergedPr(runtime, { ...pr, checkout }, view)).toContain("other repos");

    for (const repo of repos) {
      expect(git(repo.worktreePath, ["branch", "--show-current"])).toBe(session);
    }

    git(pr.sourceCheckout, ["worktree", "remove", checkout]);
    expect(cleanMergedPr(runtime, { ...pr, checkout }, view)).toContain("other repos");
    expect(git(pr.sourceCheckout, ["rev-parse", session])).toBe(view.headRefOid);
  });
});
