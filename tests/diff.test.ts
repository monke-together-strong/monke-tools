import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { object, string } from "zod";

import { spawnManagedProcess } from "../packages/kit/src/process.ts";
import { getExpectedWorktreePath } from "../src/git.ts";
import { runCliAsync } from "../src/index.ts";
import { loadSessionState, saveSessionState } from "../src/session-state-store.ts";
import { shellQuote } from "../src/shell-quote.ts";
import { SessionStateSchema } from "../src/state-schema.ts";
import type { SelectPrompt } from "../src/types.ts";
import {
  completeSessionState,
  createConfiguredRepo as createRepo,
  git,
  installBrewShim,
  installFakeCodiff,
  installGitShim,
  makeTempDir,
  materializedRepoState,
  readSingleYamlFile,
  runMonke,
  runMonkeAsync,
  writeExecutable
} from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

describe("Diff", () => {
  const installError =
    "Codiff 1.14.0 or newer is required. On an Apple silicon Mac with Homebrew, run brew install --cask --require-sha nkzw-tech/tap/codiff";

  it.each([
    {
      expected: `${installError}\nInstallation guidance: ${path.resolve(import.meta.dirname, "../skills/internal/monke-install/SKILL.md")}`,
      name: "a missing Codiff executable",
      version: null
    },
    {
      expected:
        "Codiff 1.14.0 or newer is required. Found 1.8.9. On Apple silicon Macs with the Homebrew cask, run brew upgrade --cask nkzw-tech/tap/codiff",
      name: "an old Codiff version",
      version: "codiff v1.8.9"
    },
    { expected: installError, name: "an unrelated executable", version: "different v9.0.0" },
    { expected: installError, name: "malformed version output", version: "codiff banana" }
  ])("checks $name before automatic Diff or the base picker", async ({ expected, version }) => {
    const sandbox = makeTempDir("diff-codiff-preflight");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    installGitShim(binDirectory);

    if (version !== null) {
      installFakeCodiff(binDirectory, { version });
    }

    async function assertPreflight(args: string[]) {
      let prompt: SelectPrompt | undefined;
      await expect(
        runMonkeAsync({
          args,
          cwd: repoRoot,
          extraEnv: { PATH: binDirectory },
          monkeHome: home,
          onSelect(value) {
            prompt = value;
          },
          selectValues: ["local"]
        })
      ).rejects.toThrow(expected);
      expect(prompt).toBeUndefined();
    }

    await assertPreflight(["diff"]);
    await assertPreflight(["diff", "--pick"]);
  });

  it("accepts a newer Codiff while its verification overlaps repository and candidate discovery", async () => {
    const sandbox = makeTempDir("diff-concurrent-startup");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    installFakeCodiff(binDirectory, { version: "codiff v2.4.1" });
    let stdout = "";

    const runtime = createTestRuntime({
      cwd: repoRoot,
      env: { MONKE_HOME: home, PATH: [binDirectory, process.env.PATH].join(path.delimiter) },
      onStdout(message) {
        stdout += message;
      }
    });

    let verifying = false;
    let overlapped = false;
    const { exec, execAsync } = runtime;
    runtime.execAsync = async (command, args, options) => {
      verifying = path.basename(command) === "codiff" && args?.[0] === "--version";

      try {
        return await execAsync(command, args, options);
      } finally {
        verifying = false;
      }
    };

    runtime.exec = (command, args, options) => {
      overlapped ||= verifying && command === "git";

      return exec(command, args, options);
    };

    await runCliAsync(["diff"], runtime);
    expect(stdout).toBe("No local changes.\n");
    expect(overlapped).toBe(true);
  });

  it("rejects extra diff targets and unsupported options", async () => {
    const sandbox = makeTempDir("diff-cli-shape");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });

    await expect(
      runMonkeAsync({ args: ["diff", "main", "HEAD", "extra"], cwd: repoRoot, monkeHome: home })
    ).rejects.toThrow(/Expected one Diff/u);
    await expect(
      runMonkeAsync({ args: ["diff", "--against", "main"], cwd: repoRoot, monkeHome: home })
    ).rejects.toThrow(/unknown option '--against'/u);
  });

  it("records the full source ref on fresh attached Spawn and launches it with plain diff from a nested directory", async () => {
    const sandbox = makeTempDir("diff-remembered-base");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    runMonke({ args: ["spawn", "banana"], cwd: repoRoot, monkeHome: home });
    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "banana");
    writeFileSync(path.join(worktreeRoot, "feature.txt"), "feature\n");
    git(worktreeRoot, ["add", "feature.txt"]);
    git(worktreeRoot, ["commit", "-m", "feature"]);
    git(repoRoot, ["commit", "--allow-empty", "-m", "upstream"]);
    git(worktreeRoot, ["rebase", "main"]);
    expect(git(worktreeRoot, ["merge-base", "main", "HEAD"])).toBe(
      git(repoRoot, ["rev-parse", "main"])
    );
    const nestedDirectory = path.join(worktreeRoot, "packages", "app");
    mkdirSync(nestedDirectory, { recursive: true });
    const codiffLog = installFakeCodiff(binDirectory);

    const state = readSingleYamlFile(path.join(home, "sessions"), SessionStateSchema);
    expect(state.repos[0]?.diffBaseRef).toBe("refs/heads/main");

    await runMonkeAsync({
      args: ["diff", "--commit", "HEAD"],
      binDirectory,
      cwd: nestedDirectory,
      monkeHome: home,
      onSelect() {
        throw new Error("explicit source prompted");
      }
    });
    expect(readSingleYamlFile(path.join(home, "sessions"), SessionStateSchema)).toStrictEqual(
      state
    );
    writeFileSync(codiffLog, "");

    await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: nestedDirectory,
      monkeHome: home
    });

    expect(readFileSync(codiffLog, "utf-8")).toBe(`--branch\nrefs/heads/main\n${worktreeRoot}\n`);
  });

  it("infers main in plain Diff for an adopted Session rebased onto its advanced tip", async () => {
    const sandbox = makeTempDir("diff-rebased-adopted-session");
    const binDirectory = path.join(sandbox, "bin");
    const failingBinDirectory = path.join(sandbox, "failing-bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    git(repoRoot, ["branch", "session"]);
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBeUndefined();

    writeFileSync(path.join(sessionWorktree, "feature.txt"), "feature\n", "utf-8");
    git(sessionWorktree, ["add", "feature.txt"]);
    git(sessionWorktree, ["commit", "-m", "feature"]);
    writeFileSync(path.join(repoRoot, "upstream.txt"), "upstream\n", "utf-8");
    git(repoRoot, ["add", "upstream.txt"]);
    git(repoRoot, ["commit", "-m", "upstream"]);
    git(sessionWorktree, ["rebase", "main"]);

    const codiffLog = installFakeCodiff(binDirectory);
    let prompt: SelectPrompt | undefined;
    await runMonkeAsync({
      args: ["diff", "--pick"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      onSelect(value) {
        prompt = value;
      },
      selectValues: ["local"]
    });
    expect(prompt?.message).toBe("Diff base");
    expect(existsSync(codiffLog)).toBe(false);
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBeUndefined();

    installFakeCodiff(failingBinDirectory, { exitCode: 23 });
    await expect(
      runMonkeAsync({
        args: ["diff"],
        binDirectory: failingBinDirectory,
        cwd: sessionWorktree,
        monkeHome: home,
        selectValues: []
      })
    ).rejects.toThrow("Codiff launch failed with exit code 23");
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBeUndefined();

    prompt = undefined;
    await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      onSelect(value) {
        prompt = value;
      },
      selectValues: ["local"]
    });

    expect(prompt).toBeUndefined();
    expect(readFileSync(codiffLog, "utf-8")).toBe(
      `--branch\nrefs/heads/main\n${sessionWorktree}\n`
    );
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(
      "refs/heads/main"
    );
  });

  it.each(["Source", "Ordinary"])(
    "infers main in plain Diff after rebasing a %s checkout without a remembered base",
    async (kind) => {
      const sandbox = makeTempDir("diff-rebased-checkout");
      const binDirectory = path.join(sandbox, "bin");
      const home = path.join(sandbox, "home");
      const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
      git(repoRoot, ["branch", "feature"]);
      git(repoRoot, ["worktree", "add", "-b", "other", path.join(sandbox, "other")]);
      writeFileSync(path.join(repoRoot, "upstream.txt"), "upstream\n");
      git(repoRoot, ["add", "."]);
      git(repoRoot, ["commit", "-m", "upstream"]);
      git(repoRoot, ["switch", "-c", "parking"]);
      let checkout = repoRoot;

      if (kind === "Ordinary") {
        checkout = path.join(sandbox, "ordinary");
        git(repoRoot, ["worktree", "add", checkout, "feature"]);
      } else {
        git(repoRoot, ["switch", "feature"]);
      }

      writeFileSync(path.join(checkout, "feature.txt"), "feature\n");
      git(checkout, ["add", "."]);
      git(checkout, ["commit", "-m", "feature"]);
      git(checkout, ["rebase", "main"]);
      const codiffLog = installFakeCodiff(binDirectory);
      let prompt: SelectPrompt | undefined;

      await runMonkeAsync({
        args: ["diff"],
        binDirectory,
        cwd: checkout,
        monkeHome: home,
        onSelect(value) {
          prompt = value;
        },
        selectValues: ["local"]
      });

      expect(prompt).toBeUndefined();
      expect(readFileSync(codiffLog, "utf-8")).toBe(`--branch\nrefs/heads/main\n${checkout}\n`);

      expect(existsSync(path.join(home, "sessions"))).toBe(false);
    }
  );

  it.each(["main", "master", "feature"])(
    "shows only local changes in plain Diff on %s at the default tip despite other worktrees",
    async (branch) => {
      const sandbox = makeTempDir("diff-default-tip");
      const binDirectory = path.join(sandbox, "bin");
      const home = path.join(sandbox, "home");
      const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });

      if (branch === "master") {
        git(repoRoot, ["branch", "-m", "master"]);
      }

      if (branch === "feature") {
        git(repoRoot, ["switch", "-c", "feature"]);
      }

      git(repoRoot, ["worktree", "add", "-b", "other", path.join(sandbox, "other")]);
      const codiffLog = installFakeCodiff(binDirectory);
      let prompt: SelectPrompt | undefined;

      const options = {
        binDirectory,
        cwd: repoRoot,
        monkeHome: home,
        onSelect(value: SelectPrompt) {
          prompt = value;
        },
        selectValues: ["local"]
      };

      const clean = await runMonkeAsync({ ...options, args: ["diff"] });
      expect(clean.stdout).toBe("No local changes.\n");
      expect(prompt).toBeUndefined();
      expect(existsSync(codiffLog)).toBe(false);

      async function expectLocalReview() {
        writeFileSync(codiffLog, "");
        await runMonkeAsync({ ...options, args: ["diff"] });
        expect(prompt).toBeUndefined();
        expect(readFileSync(codiffLog, "utf-8")).toBe(`${repoRoot}\n`);
      }

      writeFileSync(path.join(repoRoot, "README.md"), "staged\n");
      git(repoRoot, ["add", "README.md"]);
      await expectLocalReview();
      git(repoRoot, ["restore", "--staged", "README.md"]);
      await expectLocalReview();
      git(repoRoot, ["restore", "README.md"]);
      writeFileSync(path.join(repoRoot, "untracked.txt"), "untracked\n");
      await expectLocalReview();

      await runMonkeAsync({ ...options, args: ["diff", "--pick"] });
      expect(prompt?.message).toBe("Diff base");
      expect(existsSync(path.join(home, "sessions"))).toBe(false);
    }
  );

  it("does not infer a default branch in plain Diff from unrelated history", async () => {
    const sandbox = makeTempDir("diff-unrelated-default");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    const tree = git(repoRoot, ["rev-parse", "HEAD^{tree}"]);
    const unrelated = git(repoRoot, ["commit-tree", tree, "-m", "unrelated"]);
    git(repoRoot, ["branch", "session", unrelated]);
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    const codiffLog = installFakeCodiff(binDirectory);
    let prompt: SelectPrompt | undefined;

    await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      onSelect(value) {
        prompt = value;
      },
      selectValues: ["local"]
    });

    expect(prompt?.message).toBe("Diff base");
    expect(existsSync(codiffLog)).toBe(false);
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBeUndefined();
  });

  it("does not infer main in plain Diff for a Session stacked on another branch", async () => {
    const sandbox = makeTempDir("diff-stacked-session");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    git(repoRoot, ["switch", "-c", "parent"]);
    git(repoRoot, ["commit", "--allow-empty", "-m", "parent"]);
    git(repoRoot, ["branch", "session"]);
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    git(sessionWorktree, ["commit", "--allow-empty", "-m", "feature"]);
    const codiffLog = installFakeCodiff(binDirectory);
    let prompt: SelectPrompt | undefined;

    await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      onSelect(value) {
        prompt = value;
      },
      selectValues: ["local"]
    });

    expect(prompt?.message).toBe("Diff base");
    expect(existsSync(codiffLog)).toBe(false);
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBeUndefined();
  });

  describe("plain Diff in an Ordinary checkout ahead of main", () => {
    function createFeatureCheckout() {
      const sandbox = makeTempDir("diff-other-branches");
      const binDirectory = path.join(sandbox, "bin");
      const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
      const root = git(repoRoot, ["rev-parse", "HEAD"]);
      const tree = git(repoRoot, ["rev-parse", "HEAD^{tree}"]);

      const commit = (message: string, parents: string[]) =>
        git(repoRoot, [
          "commit-tree",
          tree,
          "-m",
          message,
          ...parents.flatMap((parent) => ["-p", parent])
        ]);

      const left = commit("left", [root]);
      const right = commit("right", [root]);
      git(repoRoot, ["reset", "--hard", commit("main merge", [left, right])]);
      git(repoRoot, ["switch", "-c", "feature"]);
      git(repoRoot, ["commit", "--allow-empty", "-m", "parent work"]);
      const parent = git(repoRoot, ["rev-parse", "HEAD"]);
      git(repoRoot, ["commit", "--allow-empty", "-m", "feature work"]);

      const setRef = (ref: string, target: string) => git(repoRoot, ["update-ref", ref, target]);

      const codiffLog = installFakeCodiff(binDirectory);

      async function runDiff() {
        let prompt: SelectPrompt | undefined;
        writeFileSync(codiffLog, "");
        await runMonkeAsync({
          args: ["diff"],
          binDirectory,
          cwd: repoRoot,
          monkeHome: path.join(sandbox, "home"),
          onSelect(value) {
            prompt = value;
          },
          selectValues: ["local"]
        });

        return { launched: readFileSync(codiffLog, "utf-8"), prompt: prompt?.message };
      }

      return { binDirectory, commit, left, parent, repoRoot, right, root, runDiff, setRef };
    }

    type FeatureCheckout = ReturnType<typeof createFeatureCheckout>;

    function addBranchesWithoutNewerHistory(checkout: FeatureCheckout) {
      const { commit, repoRoot, root, setRef } = checkout;
      setRef("refs/heads/stale", commit("stale", [root]));
      setRef("refs/remotes/origin/unrelated", commit("unrelated", []));
      setRef("refs/remotes/origin/tree", git(repoRoot, ["rev-parse", "HEAD^{tree}"]));
      writeFileSync(path.join(repoRoot, ".git/refs/heads/missing"), `${"1".repeat(40)}\n`);
    }

    it.each([
      {
        name: "other branches are stale, unrelated, or have no commit",
        prepare: addBranchesWithoutNewerHistory
      },
      {
        name: "another branch has several merge bases, all already in main",
        prepare({ commit, left, repoRoot, right, setRef }: FeatureCheckout) {
          const release = commit("release merge", [right, left]);
          setRef("refs/heads/release", release);
          expect(
            git(repoRoot, ["merge-base", "--all", release, "HEAD"]).split("\n").toSorted()
          ).toStrictEqual([left, right].toSorted());
        }
      }
    ])("infers main when $name", async ({ prepare }) => {
      const checkout = createFeatureCheckout();
      prepare(checkout);

      await expect(checkout.runDiff()).resolves.toStrictEqual({
        launched: `--branch\nrefs/heads/main\n${checkout.repoRoot}\n`,
        prompt: undefined
      });
    });

    it.each([
      {
        name: "one of many remote-tracking branches holds newer shared history",
        prepare(checkout: FeatureCheckout) {
          addBranchesWithoutNewerHistory(checkout);
          checkout.setRef(
            "refs/remotes/origin/parent",
            checkout.commit("parent tip", [checkout.parent])
          );
        }
      },
      {
        name: "a remote-tracking ref points at a tag of newer shared history",
        prepare({ parent, repoRoot, setRef }: FeatureCheckout) {
          git(repoRoot, ["tag", "-a", "-m", "parent", "parent-tag", parent]);
          setRef("refs/remotes/origin/tagged", git(repoRoot, ["rev-parse", "parent-tag"]));
        }
      },
      {
        name: "Git cannot read another branch's history",
        prepare({ commit, repoRoot, root, setRef }: FeatureCheckout) {
          const lost = commit("lost", [root]);
          setRef("refs/heads/truncated", commit("truncated", [lost]));
          rmSync(path.join(repoRoot, ".git/objects", lost.slice(0, 2), lost.slice(2)));
        }
      },
      {
        name: "Git cannot read another branch's tip",
        prepare({ commit, repoRoot, root, setRef }: FeatureCheckout) {
          const corrupt = commit("corrupt", [root]);
          setRef("refs/heads/corrupt", corrupt);

          const objectPath = path.join(
            repoRoot,
            ".git/objects",
            corrupt.slice(0, 2),
            corrupt.slice(2)
          );

          rmSync(objectPath);
          writeFileSync(objectPath, "corrupt");
        }
      }
    ])("asks for a base when $name", async ({ prepare }) => {
      const checkout = createFeatureCheckout();
      prepare(checkout);

      await expect(checkout.runDiff()).resolves.toStrictEqual({
        launched: "",
        prompt: "Diff base"
      });
    });

    it("asks for a base when a rebase lands on another branch during the check", async () => {
      const { binDirectory, commit, parent, repoRoot, runDiff, setRef } = createFeatureCheckout();
      const main = git(repoRoot, ["rev-parse", "main"]);
      const rebased = commit("rebased feature", [parent]);
      setRef("refs/heads/parent", parent);
      setRef("refs/heads/feature", commit("feature", [main]));
      installGitShim(binDirectory, {
        afterCommand: {
          args: "merge-base --all refs/heads/main HEAD",
          occurrence: 1,
          script: `git update-ref refs/heads/feature ${rebased}`
        }
      });

      await expect(runDiff()).resolves.toStrictEqual({ launched: "", prompt: "Diff base" });
      expect(git(repoRoot, ["rev-parse", "HEAD"])).toBe(rebased);
    });

    it("runs the same number of Git processes however many branches exist", async () => {
      const { binDirectory, commit, root, runDiff, setRef } = createFeatureCheckout();
      const gitLog = installGitShim(binDirectory);

      async function countGitProcesses() {
        writeFileSync(gitLog, "");
        const { launched } = await runDiff();
        expect(launched).toContain("refs/heads/main");

        return readFileSync(gitLog, "utf-8").trim().split("\n").length;
      }

      setRef("refs/heads/stale-0", commit("stale 0", [root]));
      const withOneBranch = await countGitProcesses();

      for (let index = 1; index < 10; index += 1) {
        setRef(`refs/heads/stale-${index}`, commit(`stale ${index}`, [root]));
      }

      await expect(countGitProcesses()).resolves.toBe(withOneBranch);
    });
  });

  it("does not infer a default branch in plain Diff with multiple best merge bases", async () => {
    const sandbox = makeTempDir("diff-ambiguous-initial-default");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    git(repoRoot, ["branch", "session"]);
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    writeFileSync(path.join(repoRoot, "main.txt"), "main\n", "utf-8");
    git(repoRoot, ["add", "main.txt"]);
    git(repoRoot, ["commit", "-m", "main-side"]);
    const mainSide = git(repoRoot, ["rev-parse", "HEAD"]);
    writeFileSync(path.join(sessionWorktree, "session.txt"), "session\n", "utf-8");
    git(sessionWorktree, ["add", "session.txt"]);
    git(sessionWorktree, ["commit", "-m", "session-side"]);
    const sessionSide = git(sessionWorktree, ["rev-parse", "HEAD"]);
    git(repoRoot, ["merge", sessionSide, "-m", "main-merge"]);
    git(sessionWorktree, ["merge", mainSide, "-m", "session-merge"]);
    expect(git(sessionWorktree, ["merge-base", "--all", "main", "HEAD"]).split("\n")).toHaveLength(
      2
    );
    const codiffLog = installFakeCodiff(binDirectory);
    let prompt: SelectPrompt | undefined;

    await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      onSelect(value) {
        prompt = value;
      },
      selectValues: ["local"]
    });

    expect(prompt?.message).toBe("Diff base");
    expect(existsSync(codiffLog)).toBe(false);
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBeUndefined();
  });

  it("warns when a Session branch is checked out somewhere else", async () => {
    const sandbox = makeTempDir("diff-swapped-session-branch");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    git(repoRoot, ["branch", "session"]);
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    writeFileSync(path.join(sessionWorktree, "feature.txt"), "feature\n", "utf-8");
    git(sessionWorktree, ["add", "feature.txt"]);
    git(sessionWorktree, ["commit", "-m", "feature"]);
    git(sessionWorktree, ["switch", "--detach"]);
    git(repoRoot, ["switch", "session"]);
    git(sessionWorktree, ["switch", "main"]);
    installFakeCodiff(binDirectory);

    const result = await runMonkeAsync({
      args: ["diff", "--pick"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      selectValues: ["local"]
    });

    expect(result.stderr).toContain(
      `Warning: Session session worktree ${sessionWorktree} is on branch main instead of session; branch session is checked out at ${repoRoot}. Diff reviews the current checkout only.`
    );
  });

  it("replaces a stale remembered base in plain Diff after the Session is rebased onto newer upstream default-branch history", async () => {
    const sandbox = makeTempDir("diff-rebased-new-default-base");
    const binDirectory = path.join(sandbox, "bin");
    const failingBinDirectory = path.join(sandbox, "failing-bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    git(repoRoot, ["switch", "-c", "source-base"]);
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");

    writeFileSync(path.join(sessionWorktree, "feature.txt"), "feature\n", "utf-8");
    git(sessionWorktree, ["add", "feature.txt"]);
    git(sessionWorktree, ["commit", "-m", "feature"]);
    git(repoRoot, ["switch", "-c", "upstream-line", "main"]);
    writeFileSync(path.join(repoRoot, "upstream-before.txt"), "upstream before rebase\n", "utf-8");
    git(repoRoot, ["add", "upstream-before.txt"]);
    git(repoRoot, ["commit", "-m", "upstream-before"]);
    git(repoRoot, ["update-ref", "refs/remotes/upstream/master", "HEAD"]);
    git(sessionWorktree, ["rebase", "refs/remotes/upstream/master"]);
    writeFileSync(path.join(repoRoot, "upstream-after.txt"), "upstream after rebase\n", "utf-8");
    git(repoRoot, ["add", "upstream-after.txt"]);
    git(repoRoot, ["commit", "-m", "upstream-after"]);
    git(repoRoot, ["update-ref", "refs/remotes/upstream/master", "HEAD"]);

    installFakeCodiff(failingBinDirectory, { exitCode: 23 });
    await expect(
      runMonkeAsync({
        args: ["diff"],
        binDirectory: failingBinDirectory,
        cwd: sessionWorktree,
        monkeHome: home
      })
    ).rejects.toThrow("Codiff launch failed with exit code 23");
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(
      "refs/heads/source-base"
    );

    const codiffLog = installFakeCodiff(binDirectory);
    await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home
    });

    expect(readFileSync(codiffLog, "utf-8")).toBe(
      `--branch\nrefs/remotes/upstream/master\n${sessionWorktree}\n`
    );
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(
      "refs/remotes/upstream/master"
    );
  });

  it("preserves the remembered base in plain Diff when the default branch has no newer shared history", async () => {
    const sandbox = makeTempDir("diff-equal-default-merge-base");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    git(repoRoot, ["switch", "-c", "source-base"]);
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    writeFileSync(path.join(sessionWorktree, "feature.txt"), "feature\n", "utf-8");
    git(sessionWorktree, ["add", "feature.txt"]);
    git(sessionWorktree, ["commit", "-m", "feature"]);
    git(repoRoot, ["switch", "main"]);
    writeFileSync(path.join(repoRoot, "upstream.txt"), "not in the Session\n", "utf-8");
    git(repoRoot, ["add", "upstream.txt"]);
    git(repoRoot, ["commit", "-m", "upstream"]);
    const codiffLog = installFakeCodiff(binDirectory);

    await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home
    });

    expect(readFileSync(codiffLog, "utf-8")).toBe(
      `--branch\nrefs/heads/source-base\n${sessionWorktree}\n`
    );
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(
      "refs/heads/source-base"
    );
  });

  it("preserves the remembered base in plain Diff when default-branch history is incomparable", async () => {
    const sandbox = makeTempDir("diff-incomparable-default-merge-base");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    git(repoRoot, ["switch", "-c", "source-base"]);
    writeFileSync(path.join(repoRoot, "parent.txt"), "parent feature\n", "utf-8");
    git(repoRoot, ["add", "parent.txt"]);
    git(repoRoot, ["commit", "-m", "parent-feature"]);
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    writeFileSync(path.join(sessionWorktree, "feature.txt"), "session feature\n", "utf-8");
    git(sessionWorktree, ["add", "feature.txt"]);
    git(sessionWorktree, ["commit", "-m", "session-feature"]);
    git(repoRoot, ["switch", "main"]);
    writeFileSync(path.join(repoRoot, "upstream.txt"), "upstream\n", "utf-8");
    git(repoRoot, ["add", "upstream.txt"]);
    git(repoRoot, ["commit", "-m", "upstream"]);
    git(sessionWorktree, ["merge", "main", "-m", "merge-main"]);
    const codiffLog = installFakeCodiff(binDirectory);

    await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home
    });

    expect(readFileSync(codiffLog, "utf-8")).toBe(
      `--branch\nrefs/heads/source-base\n${sessionWorktree}\n`
    );
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(
      "refs/heads/source-base"
    );
  });

  it("preserves the remembered base in plain Diff when default-branch history has multiple best merge bases", async () => {
    const sandbox = makeTempDir("diff-ambiguous-default-merge-base");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    git(repoRoot, ["switch", "-c", "source-base"]);
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    git(repoRoot, ["switch", "main"]);
    writeFileSync(path.join(repoRoot, "main.txt"), "main\n", "utf-8");
    git(repoRoot, ["add", "main.txt"]);
    git(repoRoot, ["commit", "-m", "main-side"]);
    const mainSide = git(repoRoot, ["rev-parse", "HEAD"]);
    writeFileSync(path.join(sessionWorktree, "session.txt"), "session\n", "utf-8");
    git(sessionWorktree, ["add", "session.txt"]);
    git(sessionWorktree, ["commit", "-m", "session-side"]);
    const sessionSide = git(sessionWorktree, ["rev-parse", "HEAD"]);
    git(repoRoot, ["merge", sessionSide, "-m", "main-merge"]);
    git(sessionWorktree, ["merge", mainSide, "-m", "session-merge"]);
    git(repoRoot, ["branch", "master", mainSide]);
    expect(git(sessionWorktree, ["merge-base", "--all", "main", "HEAD"]).split("\n")).toHaveLength(
      2
    );
    expect(git(sessionWorktree, ["merge-base", "--all", "master", "HEAD"])).toBe(mainSide);
    const codiffLog = installFakeCodiff(binDirectory);

    await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home
    });

    expect(readFileSync(codiffLog, "utf-8")).toBe(
      `--branch\nrefs/heads/source-base\n${sessionWorktree}\n`
    );
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(
      "refs/heads/source-base"
    );
  });

  it.each([false, true])(
    "offers default refs once in the Diff picker with an Ordinary worktree on main attached: %s",
    async (attached) => {
      const sandbox = makeTempDir("diff-default-picker");
      const binDirectory = path.join(sandbox, "bin");
      const home = path.join(sandbox, "home");
      const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
      git(repoRoot, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      git(repoRoot, ["switch", "-c", "feature"]);

      if (attached) {
        git(repoRoot, ["worktree", "add", path.join(sandbox, "main"), "main"]);
      }

      const codiffLog = installFakeCodiff(binDirectory);
      let prompt: SelectPrompt | undefined;

      await runMonkeAsync({
        args: ["diff", "--pick"],
        binDirectory,
        cwd: repoRoot,
        monkeHome: home,
        onSelect(value) {
          prompt = value;
        },
        selectValues: ["ref:refs/remotes/origin/main"]
      });

      expect(prompt?.options).toStrictEqual([
        { label: "refs/heads/main", value: "ref:refs/heads/main" },
        {
          label: "refs/remotes/origin/main",
          value: "ref:refs/remotes/origin/main"
        },
        { label: "Local changes only", value: "local" }
      ]);
      expect(readFileSync(codiffLog, "utf-8")).toBe(
        `--branch\nrefs/remotes/origin/main\n${repoRoot}\n`
      );
      expect(existsSync(path.join(home, "sessions"))).toBe(false);
    }
  );

  it("keeps the forced Diff picker explicit when only local changes are available", async () => {
    const sandbox = makeTempDir("diff-explicit-local-picker");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    git(repoRoot, ["branch", "-m", "feature"]);
    installFakeCodiff(binDirectory);
    let prompt: SelectPrompt | undefined;

    const result = await runMonkeAsync({
      args: ["diff", "--pick"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home,
      onSelect(value) {
        prompt = value;
      },
      selectValues: ["local"]
    });

    expect(prompt?.options).toStrictEqual([{ label: "Local changes only", value: "local" }]);
    expect(result.stdout).toBe("No local changes.\n");
  });

  it("refreshes the picker without persisting a default ref deleted during selection", async () => {
    const sandbox = makeTempDir("diff-default-ref-race");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    git(repoRoot, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const checkout = getExpectedWorktreePath(home, repoRoot, "session");
    const codiffLog = installFakeCodiff(binDirectory);
    const prompts: SelectPrompt[] = [];

    const result = await runMonkeAsync({
      args: ["diff", "--pick"],
      binDirectory,
      cwd: checkout,
      monkeHome: home,
      onSelect(prompt) {
        prompts.push(prompt);
        git(repoRoot, ["update-ref", "-d", "refs/remotes/origin/main"]);
      },
      selectValues: ["ref:refs/remotes/origin/main", "local"]
    });

    expect(prompts).toHaveLength(2);
    expect(prompts[1]?.options.map((option) => option.value)).toStrictEqual([
      "remembered:refs/heads/main",
      "local"
    ]);
    expect(result.stderr).toContain(
      "Selected Diff base refs/remotes/origin/main is no longer valid"
    );
    expect(existsSync(codiffLog)).toBe(false);
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(
      "refs/heads/main"
    );
  });

  it("deduplicates the remembered base in a Session picker and preserves worktree ordering", async () => {
    const sandbox = makeTempDir("diff-picker-persist");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    runMonke({ args: ["spawn", "base-session"], cwd: repoRoot, monkeHome: home });
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    const baseWorktree = getExpectedWorktreePath(home, repoRoot, "base-session");
    const ordinaryWorktree = path.join(sandbox, "ordinary-worktrees", "ordinary-newer");
    git(repoRoot, ["branch", "ordinary-newer"]);
    git(repoRoot, ["worktree", "add", ordinaryWorktree, "ordinary-newer"]);
    git(ordinaryWorktree, ["commit", "--allow-empty", "-m", "newer"], {
      GIT_AUTHOR_DATE: "2035-01-02T00:00:00Z",
      GIT_COMMITTER_DATE: "2035-01-02T00:00:00Z"
    });
    const codiffLog = installFakeCodiff(binDirectory);
    let prompt: SelectPrompt | undefined;

    await runMonkeAsync({
      args: ["diff", "-p"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      onSelect(value) {
        prompt = value;
      },
      selectValues: [`worktree:${baseWorktree}`]
    });

    expect(prompt?.message).toBe("Diff base");
    expect(prompt?.options.map((option) => option.label)).toStrictEqual([
      "refs/heads/main (current Diff base)",
      "ordinary-newer (committed base)",
      "base-session (committed base)",
      "Local changes only"
    ]);
    expect(readFileSync(codiffLog, "utf-8")).toBe(
      `--branch\nrefs/heads/base-session\n${sessionWorktree}\n`
    );
    const currentState = loadSessionState(home, repoRoot, "session");
    expect(currentState.repos[0]?.diffBaseRef).toBe("refs/heads/base-session");
  });

  it.each([
    { base: "refs/heads/source", kind: "Source" },
    { base: "refs/heads/ordinary", kind: "Ordinary" },
    { base: "refs/heads/main", kind: "main" },
    { base: "refs/remotes/origin/main", kind: "origin/main" }
  ])(
    "remembers a selected $kind branch for a Session only after launch succeeds",
    async ({ base, kind }) => {
      const sandbox = makeTempDir("diff-branch-persistence");
      const binDirectory = path.join(sandbox, "bin");
      const failingBinDirectory = path.join(sandbox, "failing-bin");
      const home = path.join(sandbox, "home");
      const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
      git(repoRoot, ["branch", "original-base"]);
      git(repoRoot, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      git(repoRoot, ["switch", "-c", "source"]);
      runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
      const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
      git(sessionWorktree, ["commit", "--allow-empty", "-m", "feature"]);
      const ordinaryWorktree = path.join(sandbox, "ordinary");
      git(repoRoot, ["worktree", "add", "-b", "ordinary", ordinaryWorktree]);
      const state = loadSessionState(home, repoRoot, "session");
      saveSessionState(home, {
        ...state,
        repos: state.repos.map((repo) => ({ ...repo, diffBaseRef: "refs/heads/original-base" }))
      });
      let selection = `ref:${base}`;

      if (kind === "Source") {
        selection = `worktree:${repoRoot}`;
      }

      if (kind === "Ordinary") {
        selection = `worktree:${ordinaryWorktree}`;
      }

      installFakeCodiff(failingBinDirectory, { exitCode: 23 });
      const options = { cwd: sessionWorktree, monkeHome: home, selectValues: [selection] };

      await expect(
        runMonkeAsync({ ...options, args: ["diff", "--pick"], binDirectory: failingBinDirectory })
      ).rejects.toThrow("Codiff launch failed with exit code 23");
      expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(
        "refs/heads/original-base"
      );

      const codiffLog = installFakeCodiff(binDirectory);
      await runMonkeAsync({ ...options, args: ["diff", "--pick"], binDirectory });
      expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(base);
      await runMonkeAsync({ ...options, args: ["diff"], binDirectory });
      expect(readFileSync(codiffLog, "utf-8")).toBe(
        `--branch\n${base}\n${sessionWorktree}\n`.repeat(2)
      );

      writeFileSync(path.join(sessionWorktree, "dirty.txt"), "change\n");
      await runMonkeAsync({
        ...options,
        args: ["diff", "--pick"],
        binDirectory,
        selectValues: ["local"]
      });
      expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(base);
    }
  );

  it("launches nothing and preserves Session state when the standard Diff picker is cancelled", async () => {
    const sandbox = makeTempDir("diff-cancel");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    const codiffLog = installFakeCodiff(binDirectory);

    await expect(
      runMonkeAsync({
        args: ["diff", "--pick"],
        binDirectory,
        cancelSelect: true,
        cwd: sessionWorktree,
        monkeHome: home
      })
    ).rejects.toThrow("Diff base cancelled");
    expect(existsSync(codiffLog)).toBe(false);
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(
      "refs/heads/main"
    );
  });

  it("stays in the Ordinary worktree it runs from and performs no workflow side effects", async () => {
    const sandbox = makeTempDir("diff-ordinary-current");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    const ordinaryWorktree = path.join(sandbox, "ordinary-worktrees", "ordinary");
    git(repoRoot, ["branch", "ordinary"]);
    git(repoRoot, ["worktree", "add", ordinaryWorktree, "ordinary"]);
    writeFileSync(path.join(ordinaryWorktree, "dirty.txt"), "change\n", "utf-8");
    const codiffLog = installFakeCodiff(binDirectory);
    const brewLog = installBrewShim(binDirectory);
    const gitTrace = path.join(sandbox, "git-trace.jsonl");
    const shellDirective = path.join(sandbox, "shell-directive");

    await runMonkeAsync({
      args: ["diff", "--pick"],
      binDirectory,
      cwd: ordinaryWorktree,
      extraEnv: { GIT_TRACE2_EVENT: gitTrace, MONKE_SHELL_DIR_DIRECTIVE: shellDirective },
      monkeHome: home,
      selectValues: ["local"]
    });

    expect(readFileSync(codiffLog, "utf-8")).toBe(`${ordinaryWorktree}\n`);
    expect(existsSync(brewLog)).toBe(false);
    expect(existsSync(shellDirective)).toBe(false);
    expect(existsSync(path.join(home, "swing-history"))).toBe(false);

    const traceEvent = object({ event: string(), name: string().optional() });

    const gitCommands = readFileSync(gitTrace, "utf-8")
      .trimEnd()
      .split("\n")
      .map((line) => traceEvent.parse(JSON.parse(line)))
      .filter(({ event }) => event === "cmd_name")
      .map(({ name }) => name);

    expect(gitCommands.length).toBeGreaterThan(0);
    expect(gitCommands).not.toContain("fetch");
  });

  it("warns in plain and forced remembered Diff when the attached base has local changes", async () => {
    const sandbox = makeTempDir("diff-dirty-remembered");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    git(sessionWorktree, ["commit", "--allow-empty", "-m", "feature"]);
    writeFileSync(path.join(repoRoot, "dirty.txt"), "change\n", "utf-8");
    const codiffLog = installFakeCodiff(binDirectory);

    const result = await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home
    });

    expect(result.stderr).toContain(
      "Warning: main has local changes. Diff ignores them when using this base."
    );

    const forced = await runMonkeAsync({
      args: ["diff", "--pick"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      selectValues: ["remembered:refs/heads/main"]
    });

    expect(forced.stderr).toContain(
      "Warning: main has local changes. Diff ignores them when using this base."
    );
    expect(readFileSync(codiffLog, "utf-8")).toBe(
      `--branch\nrefs/heads/main\n${sessionWorktree}\n`.repeat(2)
    );
  });

  it("still launches remembered Diff when its base worktree is removed while picking", async () => {
    const sandbox = makeTempDir("diff-remembered-worktree-race");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    const baseWorktree = path.join(sandbox, "ordinary-worktrees", "base");
    git(repoRoot, ["worktree", "add", "-b", "base", baseWorktree]);
    const state = loadSessionState(home, repoRoot, "session");
    saveSessionState(home, {
      ...state,
      repos: state.repos.map((repo) => ({ ...repo, diffBaseRef: "refs/heads/base" }))
    });
    const codiffLog = installFakeCodiff(binDirectory);

    await runMonkeAsync({
      args: ["diff", "--pick"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      onSelect() {
        git(repoRoot, ["worktree", "remove", baseWorktree]);
      },
      selectValues: ["remembered:refs/heads/base"]
    });

    expect(readFileSync(codiffLog, "utf-8")).toBe(
      `--branch\nrefs/heads/base\n${sessionWorktree}\n`
    );
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(
      "refs/heads/base"
    );
  });

  it("falls back to the picker without clearing Session state when a remembered ref is deleted", async () => {
    const sandbox = makeTempDir("diff-invalid-remembered");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    git(repoRoot, ["branch", "deleted-base"]);
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    git(repoRoot, ["branch", "-D", "deleted-base"]);
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    git(sessionWorktree, ["commit", "--allow-empty", "-m", "feature"]);
    const state = readSingleYamlFile(path.join(home, "sessions"), SessionStateSchema);
    saveSessionState(home, {
      ...state,
      repos: state.repos.map((repo) => ({ ...repo, diffBaseRef: "refs/heads/deleted-base" }))
    });
    installFakeCodiff(binDirectory);
    let prompt: SelectPrompt | undefined;

    await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      onSelect(value) {
        prompt = value;
      },
      selectValues: ["local"]
    });

    expect(prompt?.options[0]?.label).toBe("refs/heads/deleted-base (current Diff base)");
    const unchanged = readSingleYamlFile(path.join(home, "sessions"), SessionStateSchema);
    expect(unchanged.repos[0]?.diffBaseRef).toBe("refs/heads/deleted-base");
  });

  it("falls back without mutating Session state when a remembered ref has no merge base", async () => {
    const sandbox = makeTempDir("diff-unrelated-remembered");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    git(repoRoot, ["switch", "--orphan", "unrelated"]);
    writeFileSync(path.join(repoRoot, "unrelated.txt"), "unrelated\n", "utf-8");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "unrelated"]);
    git(repoRoot, ["switch", "main"]);
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    git(sessionWorktree, ["commit", "--allow-empty", "-m", "feature"]);
    const state = loadSessionState(home, repoRoot, "session");
    saveSessionState(home, {
      ...state,
      repos: state.repos.map((repo) => ({ ...repo, diffBaseRef: "refs/heads/unrelated" }))
    });
    installFakeCodiff(binDirectory);
    let prompt: SelectPrompt | undefined;

    await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      onSelect(value) {
        prompt = value;
      },
      selectValues: ["local"]
    });

    expect(prompt?.options[0]?.label).toBe("refs/heads/unrelated (current Diff base)");
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(
      "refs/heads/unrelated"
    );
  });

  it("reports the race and offers the picker again when a selected base is invalidated before launch", async () => {
    const sandbox = makeTempDir("diff-selection-race");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    const racyWorktree = path.join(sandbox, "ordinary-worktrees", "racy");
    git(repoRoot, ["branch", "racy"]);
    git(repoRoot, ["worktree", "add", racyWorktree, "racy"]);
    installFakeCodiff(binDirectory);
    installGitShim(binDirectory, {
      afterCommand: {
        args: "rev-parse --verify --quiet --end-of-options refs/heads/racy^{commit}",
        cwd: sessionWorktree,
        script: `"$MONKE_TEST_REAL_GIT" -C "${repoRoot}" worktree remove --force "${racyWorktree}"
"$MONKE_TEST_REAL_GIT" -C "${repoRoot}" branch -D racy`
      }
    });
    const prompts: SelectPrompt[] = [];

    const result = await runMonkeAsync({
      args: ["diff", "--pick"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      onSelect(value) {
        prompts.push(value);
      },
      selectValues: [`worktree:${racyWorktree}`, "local"]
    });

    expect(prompts).toHaveLength(2);
    expect(result.stderr).toContain(
      "Selected Diff base racy (committed base) is no longer valid; choose another Diff base."
    );
  });

  it("fails same-repo preflight when a selected checkout is replaced by another repository", async () => {
    const sandbox = makeTempDir("diff-cross-repo-race");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });

    const replacementRepo = createRepo(path.join(sandbox, "replacement"), {
      "README.md": "other\n"
    });

    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    const racyWorktree = path.join(sandbox, "ordinary-worktrees", "racy");
    git(repoRoot, ["branch", "racy"]);
    git(repoRoot, ["worktree", "add", racyWorktree, "racy"]);
    const codiffLog = installFakeCodiff(binDirectory);
    git(replacementRepo, ["switch", "-c", "racy"]);
    const prompts: SelectPrompt[] = [];

    const result = await runMonkeAsync({
      args: ["diff", "--pick"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      onSelect(prompt) {
        prompts.push(prompt);

        if (prompts.length === 1) {
          renameSync(racyWorktree, path.join(sandbox, "displaced"));
          renameSync(replacementRepo, racyWorktree);
        }
      },
      selectValues: [`worktree:${racyWorktree}`, "local"]
    });

    expect(prompts).toHaveLength(2);
    expect(existsSync(codiffLog)).toBe(false);
    expect(result.stderr).toContain(
      "Selected Diff base racy (committed base) is no longer valid; choose another Diff base."
    );
  });

  it("launches concurrent successful Session selections together and lets the last completion win", async () => {
    const sandbox = makeTempDir("diff-concurrent-persistence");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    runMonke({ args: ["spawn", "base-slow"], cwd: repoRoot, monkeHome: home });
    runMonke({ args: ["spawn", "base-fast"], cwd: repoRoot, monkeHome: home });
    runMonke({ args: ["spawn", "current"], cwd: repoRoot, monkeHome: home });
    const slowWorktree = getExpectedWorktreePath(home, repoRoot, "base-slow");
    const fastWorktree = getExpectedWorktreePath(home, repoRoot, "base-fast");
    const currentWorktree = getExpectedWorktreePath(home, repoRoot, "current");

    // Block the first viewer until the second command has actually persisted its base.
    const ready = path.join(sandbox, "ready");
    const release = path.join(sandbox, "release");
    const codiffLog = path.join(sandbox, "codiff.log");
    execFileSync("mkfifo", [release]);
    writeExecutable(
      path.join(binDirectory, "codiff"),
      `#!/bin/sh
set -eu
if [ "$1" = --version ]; then echo "codiff v1.14.0"; exit 0; fi
if [ "$2" = refs/heads/base-slow ]; then
  exec 3<> ${shellQuote(release)}
  touch ${shellQuote(ready)}
  read -r signal <&3
fi
printf '%s\\n' "$@" >> ${shellQuote(codiffLog)}
`
    );
    const indexUrl = new URL("../src/index.ts", import.meta.url).href;
    const runtimeUrl = new URL("runtime-fixture.ts", import.meta.url).href;

    const script = `
import { runCliAsync } from ${JSON.stringify(indexUrl)};
import { createTestRuntime } from ${JSON.stringify(runtimeUrl)};
await runCliAsync(["diff", "--pick"], createTestRuntime({
  selectValues: [${JSON.stringify(`worktree:${slowWorktree}`)}]
}));
`;

    await using slow = spawnManagedProcess(process.execPath, ["--eval", script], {
      cwd: currentWorktree,
      env: {
        ...process.env,
        MONKE_HOME: home,
        PATH: `${binDirectory}${path.delimiter}${process.env.PATH ?? ""}`
      },
      stdio: "inherit"
    });

    await expect.poll(() => existsSync(ready), { timeout: 5000 }).toBe(true);
    await runMonkeAsync({
      args: ["diff", "--pick"],
      binDirectory,
      cwd: currentWorktree,
      monkeHome: home,
      selectValues: [`worktree:${fastWorktree}`]
    });
    expect(loadSessionState(home, repoRoot, "current").repos[0]?.diffBaseRef).toBe(
      "refs/heads/base-fast"
    );
    writeFileSync(release, "done\n", { flag: "r+" });
    await expect(slow.exited).resolves.toMatchObject({ code: 0 });
    expect(readFileSync(codiffLog, "utf-8")).toBe(
      `--branch\nrefs/heads/base-fast\n${currentWorktree}\n--branch\nrefs/heads/base-slow\n${currentWorktree}\n`
    );
    expect(loadSessionState(home, repoRoot, "current").repos[0]?.diffBaseRef).toBe(
      "refs/heads/base-slow"
    );
  });

  it("warns for a dirty detached target, launches its exact commit, and never remembers it", async () => {
    const sandbox = makeTempDir("diff-detached-base");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "README.md": "hello\n" });
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    const detachedWorktree = path.join(sandbox, "ordinary-worktrees", "detached");
    git(repoRoot, ["worktree", "add", "--detach", detachedWorktree, "HEAD"]);
    const detachedCommit = git(detachedWorktree, ["rev-parse", "HEAD"]);
    writeFileSync(path.join(detachedWorktree, "dirty.txt"), "ignored by Diff\n", "utf-8");
    const codiffLog = installFakeCodiff(binDirectory);

    const result = await runMonkeAsync({
      args: ["diff", "--pick"],
      binDirectory,
      cwd: sessionWorktree,
      monkeHome: home,
      selectValues: [`worktree:${detachedWorktree}`]
    });

    expect(result.stderr).toContain("has local changes. Diff ignores them when using this base.");
    expect(readFileSync(codiffLog, "utf-8")).toBe(
      `--branch\n${detachedCommit}\n${sessionWorktree}\n`
    );
    const state = readSingleYamlFile(path.join(home, "sessions"), SessionStateSchema);
    expect(state.repos[0]?.diffBaseRef).toBe("refs/heads/main");
  });

  it("records a Diff base on Spawn only for fresh attached or default-branch creation", () => {
    const sandbox = makeTempDir("diff-spawn-base-rules");
    const home = path.join(sandbox, "home");

    const adoptedRoot = createRepo(path.join(sandbox, "adopted-root"), {
      "README.md": "hello\n"
    });

    git(adoptedRoot, ["branch", "adopted"]);
    runMonke({ args: ["spawn", "adopted"], cwd: adoptedRoot, monkeHome: home });
    const adoptedState = loadSessionState(home, adoptedRoot, "adopted");
    expect(adoptedState.repos[0]?.diffBaseRef).toBeUndefined();

    const detachedRoot = createRepo(path.join(sandbox, "detached-root"), {
      "README.md": "hello\n"
    });

    git(detachedRoot, ["switch", "--detach"]);
    runMonke({ args: ["spawn", "detached"], cwd: detachedRoot, monkeHome: home });
    const detachedStates = loadSessionState(home, detachedRoot, "detached");
    expect(detachedStates.repos[0]?.diffBaseRef).toBeUndefined();

    const defaultRoot = createRepo(path.join(sandbox, "default-root"), {
      "README.md": "hello\n"
    });

    runMonke({ args: ["spawn", "default", "--main"], cwd: defaultRoot, monkeHome: home });
    const defaultStates = loadSessionState(home, defaultRoot, "default");
    expect(defaultStates.repos[0]?.diffBaseRef).toBe("refs/heads/main");
  });

  it("preserves an existing Diff base across repeated Spawn and Materialize", () => {
    const sandbox = makeTempDir("diff-lifecycle-preservation");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "apps: {}\n",
      "README.md": "hello\n"
    });

    git(repoRoot, ["branch", "custom-base"]);
    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, repoRoot, "session");
    const state = loadSessionState(home, repoRoot, "session");
    saveSessionState(home, {
      ...state,
      repos: state.repos.map((repo) => ({ ...repo, diffBaseRef: "refs/heads/custom-base" }))
    });

    runMonke({ args: ["spawn", "session"], cwd: repoRoot, monkeHome: home });
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(
      "refs/heads/custom-base"
    );

    runMonke({ args: ["materialize"], cwd: sessionWorktree, monkeHome: home });
    expect(loadSessionState(home, repoRoot, "session").repos[0]?.diffBaseRef).toBe(
      "refs/heads/custom-base"
    );
  });

  it("opens only the containing checkout when launched in a dependency Session repo", async () => {
    const sandbox = makeTempDir("diff-dependency-repo");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    const root = createRepo(path.join(sandbox, "root"), { "README.md": "root\n" });

    const dependency = createRepo(path.join(sandbox, "dependency"), {
      "README.md": "dependency\n"
    });

    const sibling = createRepo(path.join(sandbox, "sibling"), { "README.md": "sibling\n" });
    const siblingWorktree = getExpectedWorktreePath(home, sibling, "session");
    git(sibling, ["worktree", "add", "-b", "session", siblingWorktree]);
    const rootWorktree = getExpectedWorktreePath(home, root, "session");
    const dependencyWorktree = getExpectedWorktreePath(home, dependency, "session");
    git(dependency, ["branch", "dependency-base"]);
    git(root, ["worktree", "add", "-b", "session", rootWorktree]);
    git(dependency, ["worktree", "add", "-b", "session", dependencyWorktree]);
    git(dependencyWorktree, ["commit", "--allow-empty", "-m", "feature"]);
    saveSessionState(
      home,
      completeSessionState({
        repos: [
          materializedRepoState({
            diffBaseRef: "refs/heads/main",
            sourceRoot: sibling,
            worktreePath: siblingWorktree
          }),
          materializedRepoState({
            diffBaseRef: "refs/heads/dependency-base",
            sourceRoot: dependency,
            worktreePath: dependencyWorktree
          }),
          materializedRepoState({
            diffBaseRef: "refs/heads/main",
            sourceRoot: root,
            worktreePath: rootWorktree
          })
        ],
        rootSourceRoot: root,
        session: "session"
      })
    );
    const codiffLog = installFakeCodiff(binDirectory);

    await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: dependencyWorktree,
      monkeHome: home
    });

    expect(readFileSync(codiffLog, "utf-8")).toBe(
      `--branch\nrefs/heads/dependency-base\n${dependencyWorktree}\n`
    );
  });
});
