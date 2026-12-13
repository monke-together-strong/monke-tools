import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";

import { getExpectedWorktreePath } from "../src/git.ts";
import { shellQuote } from "../src/shell-quote.ts";
import { SessionStateSchema } from "../src/state-schema.ts";
import {
  createConfiguredRepo,
  git,
  installFakeCodiff,
  makeTempDir,
  readSingleYamlFile,
  runMonke,
  runMonkeAsync,
  runMonkeCapturingFailure,
  writeExecutable
} from "./helpers.ts";

const reviewUrl = "https://viewer.example.test/repository-review/private-token";

const success = JSON.stringify({
  command: "review.create",
  data: { url: reviewUrl },
  ok: true,
  version: 1,
  warnings: []
});

function fixture(options: { exitCode?: number; stderr?: string; stdout?: string } = {}) {
  const sandbox = makeTempDir("diff-ms");
  const home = path.join(sandbox, "home");
  const binDirectory = path.join(sandbox, "bin");
  const repo = createConfiguredRepo(path.join(sandbox, "repo"), { "README.md": "base\n" });
  const base = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(path.join(repo, "README.md"), "committed\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "committed change"]);
  writeFileSync(path.join(repo, "README.md"), "committed plus dirty\n");
  const log = path.join(sandbox, "ms.log");
  writeExecutable(
    path.join(binDirectory, "ms"),
    `#!/bin/sh
printf '%s\\n' "$PWD" "$@" >> ${shellQuote(log)}
printf '%s\\n' ${shellQuote(options.stdout ?? success)}
printf '%s' ${shellQuote(options.stderr ?? "")} >&2
exit ${options.exitCode ?? 0}
`
  );

  return { base, binDirectory, home, log, repo, sandbox };
}

describe("Monke See Diff", () => {
  it("remembers a picked Monke See base only after successful delivery", async () => {
    const { binDirectory, home, repo, sandbox } = fixture();
    git(repo, ["restore", "README.md"]);
    runMonke({ args: ["spawn", "feature"], cwd: repo, monkeHome: home });
    const session = getExpectedWorktreePath(home, repo, "feature");
    const baseWorktree = path.join(sandbox, "base");
    git(repo, ["worktree", "add", "-b", "base", baseWorktree]);

    const options = {
      args: ["diff", "--adapter", "ms", "--pick"],
      binDirectory,
      cwd: session,
      monkeHome: home,
      selectValues: [`worktree:${baseWorktree}`]
    };

    const savedBase = () =>
      readSingleYamlFile(path.join(home, "sessions"), SessionStateSchema).repos[0]?.diffBaseRef;

    const executable = path.join(binDirectory, "ms");
    const workingViewer = readFileSync(executable, "utf-8");
    writeExecutable(executable, `#!/bin/sh\nprintf '%s\\n' ${shellQuote(success)}\nexit 1\n`);
    await expect(runMonkeAsync(options)).rejects.toThrow(
      "ms review create failed or returned an invalid response."
    );
    expect(savedBase()).toBe("refs/heads/main");

    writeExecutable(executable, workingViewer);
    const delivered = await runMonkeAsync(options);
    expect(delivered.stdout).toBe(`${reviewUrl}\n`);
    expect(savedBase()).toBe("refs/heads/base");
  });

  it.each([
    { stdout: "not JSON" },
    { stdout: JSON.stringify({ ...JSON.parse(success), ok: false }) },
    { stdout: JSON.stringify({ ...JSON.parse(success), version: 2 }) },
    { stdout: JSON.stringify({ ...JSON.parse(success), command: "review.show" }) },
    { stdout: JSON.stringify({ ...JSON.parse(success), data: {} }) },
    { stdout: JSON.stringify({ ...JSON.parse(success), data: { url: "file:///tmp/review" } }) },
    { stdout: JSON.stringify({ ...JSON.parse(success), data: { url: `${reviewUrl}\n` } }) },
    { stdout: JSON.stringify({ ...JSON.parse(success), data: { url: `${reviewUrl}\u0000` } }) },
    {
      stdout: JSON.stringify({
        ...JSON.parse(success),
        data: { url: `${reviewUrl}\u001B]52;c;AA==\u0007` }
      })
    },
    { stdout: JSON.stringify({ ...JSON.parse(success), data: { url: `${reviewUrl}\u007F` } }) },
    { stdout: JSON.stringify({ ...JSON.parse(success), data: { url: `${reviewUrl}\u009B2J` } }) },
    {
      stdout: JSON.stringify({
        ...JSON.parse(success),
        data: { url: "https://user:password@viewer.example.test/review" }
      })
    },
    { exitCode: 1, stdout: success }
  ])(
    "fails closed on an invalid Monke See envelope without a desktop fallback: $stdout",
    ({ exitCode, stdout }) => {
      const { binDirectory, home, log, repo } = fixture({ exitCode, stdout });
      const desktopLog = installFakeCodiff(binDirectory);

      const result = runMonkeCapturingFailure({
        args: ["diff", "--adapter", "ms", "--working-tree"],
        binDirectory,
        cwd: repo,
        monkeHome: home
      });

      expect(result.error?.message).toContain(
        stdout === "not JSON"
          ? "ms review create returned invalid JSON."
          : "ms review create failed or returned an invalid response."
      );
      expect(readFileSync(log, "utf-8")).toBe(
        `${repo}\n--json\nreview\ncreate\n${repo}\n--source\nworking-tree\n`
      );
      expect(result.stdout).toBe("");
      expect(existsSync(desktopLog)).toBe(false);
    }
  );

  it.each([
    { exitCode: 1, label: "empty stdout", stderr: "Provider sign-in required", stdout: "" },
    {
      exitCode: 1,
      label: "a URL on failure",
      stderr: "Provider diagnostic",
      stdout: JSON.stringify({ url: "https://github.com/owner/repo/pull/42" })
    },
    { exitCode: 0, label: "invalid JSON", stderr: "Provider diagnostic", stdout: "not JSON" }
  ])(
    "does not invoke Monke See when provider resolution fails with $label",
    ({ exitCode, stderr, stdout }) => {
      const { binDirectory, home, log, repo } = fixture();
      writeExecutable(
        path.join(binDirectory, "gh"),
        `#!/bin/sh
printf '%s' ${shellQuote(stdout)}
printf '%s\\n' ${shellQuote(stderr)} >&2
exit ${exitCode}
`
      );

      const result = runMonkeCapturingFailure({
        args: ["diff", "--adapter", "ms", "pr", "42"],
        binDirectory,
        cwd: repo,
        monkeHome: home
      });

      expect(result.error).not.toBeNull();
      expect(result.stderr).toContain("gh could not resolve the Diff review URL");
      expect(result.stderr).toContain(stderr);
      expect(result.stdout).toBe("");
      expect(existsSync(log)).toBe(false);
    }
  );

  it.each([
    {
      command: "gh",
      response: { url: "https://github.com/owner/repo/pull/42/files\n" },
      selector: "pr"
    },
    {
      command: "gh",
      response: { url: "https://github.com/owner/repo/pull/42/\u0000" },
      selector: "pr"
    },
    {
      command: "glab",
      response: {
        web_url: "https://gitlab.example.test/group/repo/-/merge_requests/42/diffs\u001B[2J"
      },
      selector: "mr"
    }
  ])(
    "rejects raw controls in resolved $selector URLs before invoking Monke See",
    ({ command, response, selector }) => {
      const { binDirectory, home, log, repo } = fixture();
      writeExecutable(
        path.join(binDirectory, command),
        `#!/bin/sh\nprintf '%s\\n' ${shellQuote(JSON.stringify(response))}\n`
      );

      const result = runMonkeCapturingFailure({
        args: ["diff", "--adapter", "ms", selector, "42"],
        binDirectory,
        cwd: repo,
        monkeHome: home
      });

      expect(result.error?.message).toContain(`${command} could not resolve the Diff review URL`);
      expect(result.stdout).toBe("");
      expect(existsSync(log)).toBe(false);
    }
  );

  it("reports missing Monke See without invoking a desktop fallback", async () => {
    const { binDirectory, home, repo } = fixture();
    rmSync(path.join(binDirectory, "ms"));
    const desktopLog = installFakeCodiff(binDirectory);
    await expect(
      runMonkeAsync({
        args: ["diff", "--adapter", "ms", "--working-tree"],
        binDirectory,
        cwd: repo,
        extraEnv: { PATH: `${binDirectory}:/usr/bin:/bin` },
        monkeHome: home
      })
    ).rejects.toThrow("Monke See is unavailable");
    expect(existsSync(desktopLog)).toBe(false);
  });

  it("saves Monke See without launching, retains other preferences, and supports a one-off Codiff override", async () => {
    const { binDirectory, home, log, repo } = fixture();
    mkdirSync(home, { recursive: true });
    const configPath = path.join(home, "config.yml");
    writeFileSync(
      configPath,
      "version: 1\nskillInstallPreference:\n  targets:\n    - kind: codex\n"
    );

    const configured = await runMonkeAsync({
      args: ["diff", "configure"],
      binDirectory,
      cwd: repo,
      monkeHome: home,
      onSelect(prompt) {
        expect(prompt.options.map((option) => option.value)).toStrictEqual(["codiff", "ms"]);
      },
      selectValues: ["ms"]
    });

    expect(configured.stdout).toBe("Diff adapter: ms\n");
    expect(existsSync(log)).toBe(false);
    const saved = readFileSync(configPath, "utf-8");
    expect(parse(saved)).toMatchObject({
      diffAdapter: "ms",
      skillInstallPreference: { targets: [{ kind: "codex" }] }
    });

    const automatic = await runMonkeAsync({
      args: ["diff"],
      binDirectory,
      cwd: repo,
      monkeHome: home,
      onSelect() {
        throw new Error("default branch Diff prompted");
      }
    });

    expect(automatic.stdout).toBe(`${reviewUrl}\n`);
    expect(readFileSync(log, "utf-8")).toBe(
      [repo, "--json", "review", "create", repo, "--source", "working-tree", ""].join("\n")
    );
    const desktopLog = installFakeCodiff(binDirectory);
    await runMonkeAsync({
      args: ["diff", "--adapter", "codiff", "--working-tree"],
      binDirectory,
      cwd: repo,
      monkeHome: home
    });
    expect(readFileSync(desktopLog, "utf-8")).toBe(`${repo}\n`);
    expect(readFileSync(configPath, "utf-8")).toBe(saved);
  });

  it("preserves Monke See failure code, message, hint, and diagnostics without printing a URL", () => {
    const { binDirectory, home, repo } = fixture({
      exitCode: 1,
      stderr: "authentication diagnostic\n",
      stdout: JSON.stringify({
        error: {
          code: "AUTH_REQUIRED",
          hint: "Run ms auth login",
          message: "Sign in to the viewer"
        },
        ok: false,
        version: 1
      })
    });

    const result = runMonkeCapturingFailure({
      args: ["diff", "--adapter", "ms", "--working-tree"],
      binDirectory,
      cwd: repo,
      monkeHome: home
    });

    expect(result.error).not.toBeNull();
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("authentication diagnostic\n");
    expect(result.stderr).toContain("AUTH_REQUIRED: Sign in to the viewer");
    expect(result.stderr).toContain("Run ms auth login");
  });

  it.each([
    {
      args: ["#42"],
      command: "gh",
      delivered: ["pr", "view", "42", "--json", "url"],
      provider: "github",
      response: { url: "https://github.com/owner/repo/pull/42" },
      url: "https://github.com/owner/repo/pull/42"
    },
    {
      args: ["pr", "42"],
      command: "gh",
      delivered: ["pr", "view", "42", "--json", "url"],
      provider: "github",
      response: { url: "https://github.com/owner/repo/pull/42" },
      url: "https://github.com/owner/repo/pull/42"
    },
    {
      args: ["pr", "owner:feature"],
      command: "gh",
      delivered: ["pr", "view", "owner:feature", "--json", "url"],
      provider: "github",
      response: { url: "https://github.com/owner/repo/pull/42" },
      url: "https://github.com/owner/repo/pull/42"
    },
    {
      args: ["mr", "42"],
      command: "glab",
      delivered: ["mr", "view", "42", "--output", "json"],
      provider: "gitlab",
      response: { web_url: "https://gitlab.example.test/group/repo/-/merge_requests/42" },
      url: "https://gitlab.example.test/group/repo/-/merge_requests/42"
    }
  ])(
    "resolves $args through the provider's read-only CLI before Monke See",
    async ({ args, command, delivered, provider, response, url }) => {
      const { binDirectory, home, log, repo, sandbox } = fixture();
      const providerLog = path.join(sandbox, "provider.log");
      writeExecutable(
        path.join(binDirectory, command),
        `#!/bin/sh
printf '%s\\n' "$PWD" "$@" > ${shellQuote(providerLog)}
printf '%s\\n' ${shellQuote(JSON.stringify(response))}
`
      );
      await runMonkeAsync({
        args: ["diff", "--adapter", "ms", ...args],
        binDirectory,
        cwd: repo,
        monkeHome: home
      });
      expect(readFileSync(providerLog, "utf-8")).toBe([repo, ...delivered, ""].join("\n"));
      expect(readFileSync(log, "utf-8")).toBe(
        [
          repo,
          "--json",
          "review",
          "create",
          repo,
          "--source",
          "pull-request",
          "--url",
          url,
          "--provider",
          provider,
          ""
        ].join("\n")
      );
    }
  );

  it.each([
    { args: ["--working-tree"], source: ["--source", "working-tree"] },
    { args: ["--commit", "HEAD"], source: ["--source", "commit", "--ref", "HEAD"] },
    {
      args: ["HEAD~..HEAD"],
      source: ["--source", "range", "--base", "HEAD~", "--head", "HEAD", "--direct"]
    },
    {
      args: ["HEAD~...HEAD"],
      source: ["--source", "range", "--base", "HEAD~", "--head", "HEAD", "--merge-base"]
    },
    {
      args: ["https://github.com/owner/repo/pull/42"],
      source: ["--source", "pull-request", "--url", "https://github.com/owner/repo/pull/42"]
    },
    {
      args: ["https://gitlab.example.test/group/repo/-/merge_requests/42"],
      source: [
        "--source",
        "pull-request",
        "--url",
        "https://gitlab.example.test/group/repo/-/merge_requests/42"
      ]
    }
  ])(
    "preserves explicit source semantics for $args from a selected checkout",
    async ({ args, source }) => {
      const { binDirectory, home, log, repo, sandbox } = fixture();

      const result = await runMonkeAsync({
        args: ["diff", "--adapter", "ms", "--path", repo, ...args],
        binDirectory,
        cwd: sandbox,
        monkeHome: home,
        onSelect() {
          throw new Error("explicit Diff prompted");
        }
      });

      expect(readFileSync(log, "utf-8")).toBe(
        [repo, "--json", "review", "create", repo, ...source, ""].join("\n")
      );
      expect(result.stdout).toBe(`${reviewUrl}\n`);
    }
  );

  it("delivers branch commits plus dirty changes to Monke See and returns its canonical URL", async () => {
    const { base, binDirectory, home, log, repo } = fixture({ stderr: "viewer diagnostic\n" });
    const before = git(repo, ["status", "--porcelain"]);

    const result = await runMonkeAsync({
      args: ["diff", "--adapter", "ms", "--branch", base],
      binDirectory,
      cwd: repo,
      monkeHome: home,
      onSelect() {
        throw new Error("explicit Diff prompted");
      }
    });

    expect(readFileSync(log, "utf-8")).toBe(
      [
        repo,
        "--json",
        "review",
        "create",
        repo,
        "--source",
        "branch-working-tree",
        "--ref",
        base,
        ""
      ].join("\n")
    );
    expect(result.stdout).toBe(`${reviewUrl}\n`);
    expect(result.stderr).toBe("viewer diagnostic\n");
    expect(git(repo, ["status", "--porcelain"])).toBe(before);
  });
});
