import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";

import {
  createConfiguredRepo,
  git,
  installFakeCodiff,
  makeTempDir,
  runMonkeAsync
} from "./helpers.ts";

describe("Desktop Diff", () => {
  function fixture() {
    const sandbox = makeTempDir("diff-sources");
    const home = path.join(sandbox, "home");
    const binDirectory = path.join(sandbox, "bin");
    const repo = createConfiguredRepo(path.join(sandbox, "repo"), { "README.md": "common\n" });
    writeFileSync(path.join(repo, "base-only.txt"), "base\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "base-only"]);
    git(repo, ["checkout", "-b", "feature", "HEAD~"]);
    writeFileSync(path.join(repo, "feature-only.txt"), "feature\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "feature-only change"]);
    const log = installFakeCodiff(binDirectory);

    return { binDirectory, home, log, repo, sandbox };
  }

  it("keeps hex-named branches and capitalization variants of HEAD as branch reviews with local edits", async () => {
    const { binDirectory, home, log, repo } = fixture();
    writeFileSync(path.join(repo, "local.txt"), "local change\n");

    for (const branch of [
      "cafe",
      "dead",
      "abc123",
      "head",
      "heaD",
      "heAd",
      "heAD",
      "hEad",
      "hEaD",
      "hEAd",
      "hEAD",
      "Head",
      "HeaD",
      "HeAd",
      "HeAD",
      "HEad",
      "HEaD",
      "HEAd"
    ]) {
      git(repo, ["branch", branch, "main"]);
      writeFileSync(log, "");
      await runMonkeAsync({
        args: ["diff", branch],
        binDirectory,
        cwd: repo,
        monkeHome: home,
        onSelect() {
          throw new Error("explicit Diff prompted");
        }
      });
      expect(readFileSync(log, "utf-8")).toBe(`--branch\n${branch}\n${repo}\n`);
      expect(readFileSync(path.join(repo, "local.txt"), "utf-8")).toBe("local change\n");
      git(repo, ["branch", "-D", branch]);
    }

    expect(git(repo, ["branch", "--show-current"])).toBe("feature");
  });

  // Only ranges require a capability advertisement. All other selectors must
  // work with stock Codiff, including from a nested path in another checkout.
  it.each([
    { args: ["--working-tree"], delivered: [] },
    { args: ["--commit", "HEAD^{/.*.. .*}"], delivered: ["--commit", "HEAD^{/.*.. .*}"] },
    { args: ["--branch", "main"], delivered: ["--branch", "main"] },
    { args: ["HEAD"], delivered: ["--commit", "HEAD"] },
    {
      args: ["HEAD^{/feature-only change}"],
      delivered: ["--commit", "HEAD^{/feature-only change}"]
    },
    { args: ["HEAD^{/.*.. .*}"], delivered: ["--commit", "HEAD^{/.*.. .*}"] },
    { args: ["main"], delivered: ["--branch", "main"] },
    { args: ["#42"] },
    { args: ["pr", "42"] },
    { args: ["pr", "owner:feature+diff"] },
    { args: ["pr", "feature@review/đánh-giá"] },
    { args: ["mr", "42"] },
    { args: ["https://github.com/owner/repo/pull/42/files?tab=files"] },
    { args: ["https://gitlab.example.com/group/repo/-/merge_requests/42/diffs"] },
    { args: ["main..feature"], range: true },
    { args: ["main...feature"], range: true },
    { args: ["HEAD..HEAD"], range: true },
    { args: ["HEAD~1..HEAD^{/.. }"], range: true },
    { args: ["HEAD~1...HEAD^{/.*.. .*}"], range: true }
  ])(
    "delivers $args from the selected nested Checkout without mutation or selection",
    async ({ args, delivered = args, range }) => {
      const { binDirectory, home, log, repo, sandbox } = fixture();
      const selected = path.join(sandbox, "selected");
      git(repo, ["worktree", "add", "-b", "selected", selected, "feature"]);
      const nested = path.join(selected, "nested");
      mkdirSync(nested);
      const local = path.join(nested, "local.txt");
      writeFileSync(local, "untracked edit\n");
      const before = git(selected, ["status", "--porcelain"]);

      if (!range) {
        installFakeCodiff(binDirectory, {
          capabilities: "unsupported",
          help: "Usage: codiff [ref] [--commit <ref>] [--branch <ref>] [pr|mr] [path]"
        });
      }

      await runMonkeAsync({
        args: ["diff", ...args, "--path", nested],
        binDirectory,
        cwd: repo,
        monkeHome: home,
        onSelect() {
          throw new Error("explicit Diff prompted");
        }
      });
      expect(readFileSync(log, "utf-8")).toBe([...delivered, selected, ""].join("\n"));
      expect(readFileSync(local, "utf-8")).toBe("untracked edit\n");
      expect(git(selected, ["status", "--porcelain"])).toBe(before);
      expect(git(selected, ["branch", "--show-current"])).toBe("selected");
      expect(git(repo, ["branch", "--show-current"])).toBe("feature");
      expect(readFileSync(path.join(selected, "feature-only.txt"), "utf-8")).toBe("feature\n");
    }
  );

  it.each([["--branch", "missing"], ["missing"]])(
    "reports a missing revision for %s",
    async (...args) => {
      const { binDirectory, home, log, repo } = fixture();
      await expect(
        runMonkeAsync({ args: ["diff", ...args], binDirectory, cwd: repo, monkeHome: home })
      ).rejects.toThrow("Cannot resolve Diff revision missing to a commit");
      expect(existsSync(log)).toBe(false);
    }
  );

  it("reviews a bare commit but rejects a branch pointing to that unrelated history", async () => {
    const { binDirectory, home, log, repo } = fixture();
    const commit = git(repo, ["commit-tree", "HEAD^{tree}", "-m", "unrelated"]);
    git(repo, ["branch", "unrelated", commit]);
    const options = { binDirectory, cwd: repo, monkeHome: home };

    await expect(
      runMonkeAsync({ ...options, args: ["diff", "--branch", "unrelated"] })
    ).rejects.toThrow("Diff branch unrelated has no merge base with HEAD");
    await expect(runMonkeAsync({ ...options, args: ["diff", "unrelated"] })).rejects.toThrow(
      "Diff branch unrelated has no merge base with HEAD"
    );
    expect(existsSync(log)).toBe(false);

    await runMonkeAsync({ ...options, args: ["diff", commit] });
    expect(readFileSync(log, "utf-8")).toBe(`--commit\n${commit}\n${repo}\n`);
  });

  it("rejects older launchers before forwarding a provider URL", async () => {
    const { binDirectory, home, log, repo } = fixture();
    installFakeCodiff(binDirectory, { version: "codiff v1.13.9" });
    await expect(
      runMonkeAsync({
        args: ["diff", "https://github.com/owner/repo/pull/42/files"],
        binDirectory,
        cwd: repo,
        monkeHome: home
      })
    ).rejects.toThrow("Codiff 1.14.0 or newer is required. Found 1.13.9.");
    expect(existsSync(log)).toBe(false);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    expect(git(repo, ["branch", "--show-current"])).toBe("feature");
  });

  it.each([
    ["--commit", "missing"],
    ["missing..HEAD"],
    ["HEAD^{/..}..HEAD"],
    ["HEAD....main"],
    ["HEAD.."],
    ["--commit", "HEAD", "--branch", "main"],
    ["--working-tree", "--pick"],
    ["--commit", "HEAD", "main..HEAD"],
    ["mr", "branch"],
    ["pr", "0"],
    ["https://example.com/owner/repo/pull/42"],
    ["--adapter", "unsupported", "--working-tree"]
  ])("rejects invalid selectors %s without launching or prompting", async (...args) => {
    const { binDirectory, home, log, repo } = fixture();
    const before = git(repo, ["status", "--porcelain"]);
    await expect(
      runMonkeAsync({
        args: ["diff", ...args],
        binDirectory,
        cwd: repo,
        monkeHome: home,
        onSelect() {
          throw new Error("unexpected picker");
        }
      })
    ).rejects.toThrow(/Diff|Choose|Expected/u);
    expect(existsSync(log)).toBe(false);
    expect(git(repo, ["status", "--porcelain"])).toBe(before);
    expect(git(repo, ["branch", "--show-current"])).toBe("feature");
  });

  it.each(["main..feature", "main...feature"])(
    "rejects %s without advertised range forwarding or an alternate launch",
    async (range) => {
      for (const contract of [
        { help: "Usage: codiff --commit <ref>" },
        { help: "Usage: codiff --capabilities" },
        { help: "Usage: codiff desktop-source-v1" },
        { capabilities: "not json" },
        { capabilities: '{"version":2,"sources":["range"]}' },
        { capabilities: '{"version":1,"sources":["working-tree"]}' }
      ]) {
        const { binDirectory, home, repo } = fixture();
        const log = installFakeCodiff(binDirectory, { ...contract, version: "codiff v9.0.0" });
        await expect(
          runMonkeAsync({
            args: ["diff", range],
            binDirectory,
            cwd: repo,
            monkeHome: home,
            onSelect() {
              throw new Error("unexpected picker");
            }
          })
        ).rejects.toThrow("Could not verify commit range support");
        expect(existsSync(log)).toBe(false);
      }
    }
  );

  it("reports adapter launch failure without substituting another comparison", async () => {
    const { binDirectory, home, repo } = fixture();
    const log = installFakeCodiff(binDirectory, { exitCode: 9 });
    await expect(
      runMonkeAsync({ args: ["diff", "--working-tree"], binDirectory, cwd: repo, monkeHome: home })
    ).rejects.toThrow("Codiff launch failed");
    expect(readFileSync(log, "utf-8")).toBe(`${repo}\n`);
  });

  it("saves the selected adapter from interactive configuration without needing a repository or executable", async () => {
    const sandbox = makeTempDir("diff-configure");
    const home = path.join(sandbox, "home");
    await runMonkeAsync({
      args: ["diff", "configure"],
      cwd: sandbox,
      extraEnv: { PATH: sandbox },
      monkeHome: home,
      selectValues: ["codiff"]
    });
    expect(parse(readFileSync(path.join(home, "config.yml"), "utf-8"))).toMatchObject({
      diffAdapter: "codiff"
    });
  });

  it("saves --adapter configuration and leaves it untouched when launching an explicit commit via --path", async () => {
    const sandbox = makeTempDir("diff-desktop");
    const home = path.join(sandbox, "home");
    const binDirectory = path.join(sandbox, "bin");
    const repo = createConfiguredRepo(path.join(sandbox, "repo"), { "README.md": "initial\n" });
    const log = installFakeCodiff(binDirectory, { logEnv: "ELECTRON_RUN_AS_NODE" });
    await runMonkeAsync({
      args: ["diff", "configure", "--adapter", "codiff"],
      cwd: sandbox,
      monkeHome: home
    });
    const saved = readFileSync(path.join(home, "config.yml"), "utf-8");
    expect(parse(saved)).toMatchObject({ diffAdapter: "codiff" });
    await runMonkeAsync({
      args: ["diff", "--commit", "HEAD", "--adapter", "codiff", "--path", repo],
      binDirectory,
      cwd: sandbox,
      extraEnv: { ELECTRON_RUN_AS_NODE: "1" },
      monkeHome: home,
      onSelect() {
        throw new Error("explicit Diff prompted");
      }
    });
    expect(readFileSync(log, "utf-8")).toBe(
      `ELECTRON_RUN_AS_NODE=unset\n--commit\nHEAD\n${repo}\n`
    );
    expect(readFileSync(path.join(home, "config.yml"), "utf-8")).toBe(saved);
    expect(existsSync(path.join(home, "sessions"))).toBe(false);
  });
});
