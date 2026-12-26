import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync
} from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { CheckoutResourceStore, resourceOwner } from "../src/checkout-resource-store.ts";
import { getExpectedWorktreePath } from "../src/git.ts";
import { spawnSessionLocked } from "../src/monke.ts";
import {
  getSessionStateFilePath,
  loadSessionState,
  saveSessionState
} from "../src/session-state-store.ts";
import { SessionStateSchema } from "../src/state-schema.ts";
import {
  assignedPort,
  createRepo,
  git,
  installCodexUrlOpenShim,
  installGitShim,
  installShShim,
  makeTempDir,
  read,
  readSingleYamlFile,
  readMtHintArguments,
  runMonke,
  runMonkeCapturingFailure,
  write
} from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

describe("single-repo sessions", () => {
  it("bootstraps a single-repo session on spawn and rewrites only mapped env vars", () => {
    const sandbox = makeTempDir("single-repo");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      ".env.shared": "ROOT_ONLY=true\n",
      "apps/api/.env.local": "PORT=3000\nDATABASE_URL=postgres://localhost:5432/app\nOTHER=keep\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
      - port: DB_PORT
        env: DATABASE_URL
`
    });

    const result = runMonke({
      args: ["spawn", "banana"],
      binDirectory,
      cwd: repoRoot,
      extraEnv: { HOME: path.join(sandbox, "os-home") },
      monkeHome: home
    });

    const worktreeRoot = path.join(home, "worktrees", "root", "banana");
    const sessionState = readSingleYamlFile(path.join(home, "sessions"), SessionStateSchema);
    const apiPort = assignedPort(sessionState, repoRoot, "API_PORT");
    const dbPort = assignedPort(sessionState, repoRoot, "DB_PORT");
    expect(apiPort).not.toBe(dbPort);
    expect(result.stdout).toBe(`${worktreeRoot}\n`);
    expect(result.stderr).toBe(
      `Spawned or updated Session banana\nSwitch to ${worktreeRoot}\nTo enable automatic switching in Bash or Zsh, run mt shell install and restart your shell.\n`
    );
    expect(read(worktreeRoot, ".env.shared")).toBe("ROOT_ONLY=true\n");
    expect(read(worktreeRoot, "apps/api/.env.local")).toBe(
      `PORT=${apiPort}\nDATABASE_URL=postgres://localhost:${dbPort}/app\nOTHER=keep\n`
    );
    expect(read(repoRoot, "apps/api/.env.local")).toBe(
      "PORT=3000\nDATABASE_URL=postgres://localhost:5432/app\nOTHER=keep\n"
    );
    expect(read(worktreeRoot, ".env")).toBe(`API_PORT=${apiPort}\nDB_PORT=${dbPort}\n`);

    expect(sessionState.repos).toHaveLength(1);
    expect(sessionState.repos[0]?.sourceRoot).toBe(repoRoot);
    expect(sessionState.repos[0]?.worktreePath).toBe(worktreeRoot);
    expect(existsSync(path.join(sandbox, ".monke-worktrees"))).toBe(false);
  });

  it("requests a Codex workspace for the Root repo's Session worktree with spawn --codex", () => {
    const sandbox = makeTempDir("single-repo-codex");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "apps: {}\n",
      "README.md": "hello\n"
    });

    const openLogPath = installCodexUrlOpenShim(binDirectory);

    const result = runMonke({
      args: ["spawn", "banana", "--codex"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "banana");
    const codexWorkspaceUrl = `codex://threads/new?path=${encodeURIComponent(worktreeRoot)}`;
    expect(result.stdout).toBe(`${worktreeRoot}\n`);
    expect(result.stderr).toContain(`Spawned or updated Session banana`);
    expect(result.stderr).toContain(`Switch to ${worktreeRoot}`);
    expect(result.stderr).toContain(`Requested Codex workspace launch: ${worktreeRoot}`);
    expect(readFileSync(openLogPath, "utf-8")).toBe(`${codexWorkspaceUrl}\n`);
  });

  it("shares a port between a repo-root app and a nested app on Spawn", () => {
    const sandbox = makeTempDir("single-repo-root-app");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      ".env": "PORT=3000\nOTHER=keep\n",
      "api/.env": "API_URL=http://localhost:3000\n",
      "monke.yml": `apps:
  web:
    path: .
    envFile: .env
    mappings:
      - port: WEB_PORT
        env: PORT
  api:
    path: api
    envFile: .env
    mappings:
      - port: WEB_PORT
        env: API_URL
`
    });

    const result = runMonke({
      args: ["spawn", "root-app"],
      binDirectory,
      cwd: repoRoot,
      extraEnv: { HOME: path.join(sandbox, "os-home") },
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "root-app");

    const webPort = assignedPort(
      loadSessionState(home, repoRoot, "root-app"),
      repoRoot,
      "WEB_PORT"
    );

    expect(result.stdout).toBe(`${worktreeRoot}\n`);
    expect(read(worktreeRoot, ".env")).toBe(`PORT=${webPort}\nOTHER=keep\nWEB_PORT=${webPort}\n`);
    expect(read(worktreeRoot, "api/.env")).toBe(`API_URL=http://localhost:${webPort}\n`);
    expect(read(repoRoot, ".env")).toBe("PORT=3000\nOTHER=keep\n");
  });

  it("prepares a config-less Session without navigation or Codex launch and retains its dirty policy", () => {
    const sandbox = makeTempDir("single-repo-no-config");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      ".gitignore": ".env\nCLAUDE.local.md\n",
      "README.md": "hello\n"
    });

    write(repoRoot, ".env", "PORT=3000\n");
    write(repoRoot, "CLAUDE.local.md", "local notes\n");

    const openLogPath = installCodexUrlOpenShim(binDirectory);

    const result = runMonkeCapturingFailure({
      args: ["spawn", "banana", "--codex"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "banana");
    expect(read(worktreeRoot, "README.md")).toBe("hello\n");
    expect(read(worktreeRoot, ".env")).toBe("PORT=3000\n");
    expect(read(worktreeRoot, "CLAUDE.local.md")).toBe("local notes\n");
    expect(git(worktreeRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("banana");
    expect(result.stderr).toContain(
      `Warning: no monke.yml found for ${repoRoot}; prepared the Session worktree without materializing it.`
    );
    expect(result.error?.message).toContain("Session materialization incomplete.");
    expect(result.error?.message).toContain(`Prepared Root repo Session worktree: ${worktreeRoot}`);
    expect(result.error?.message).toContain("Retry: mt spawn 'banana'");
    expect(result.stderr).not.toContain("Spawned or updated Session banana");
    expect(result.stderr).not.toContain(`Switch to ${worktreeRoot}`);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain(`Requested Codex workspace launch: ${worktreeRoot}`);
    expect(existsSync(openLogPath)).toBe(false);

    const sessionState = readSingleYamlFile(path.join(home, "sessions"), SessionStateSchema);
    expect(sessionState.graphSource).toBeUndefined();
    expect(sessionState.repos).toStrictEqual([
      {
        assignedPorts: [],
        cleanupObligated: false,
        diffBaseRef: "refs/heads/main",
        materializationStatus: "pending",
        preparationStatus: "prepared",
        sourceRoot: repoRoot,
        worktreePath: worktreeRoot
      }
    ]);

    write(repoRoot, "README.md", "dirty\n");
    expect(() =>
      runMonke({ args: ["spawn", "banana", "--no-dirty"], cwd: repoRoot, monkeHome: home })
    ).toThrow(/incomplete Spawn using current HEAD with dirty carry/u);
  });

  it.each([true, false])(
    "records the retrying checkout's branch as the Diff base when Spawn failed before creating the Session branch (monke.yml: %s)",
    (configured) => {
      const sandbox = makeTempDir("single-repo-diff-base-retry-branch");
      const home = path.join(sandbox, "home");

      const repoRoot = createRepo(path.join(sandbox, "root"), {
        ...(configured ? { "monke.yml": "apps: {}\n" } : {}),
        "README.md": "hello\n"
      });

      const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "retry-base");
      mkdirSync(worktreeRoot, { recursive: true });

      const failed = runMonkeCapturingFailure({
        args: ["spawn", "retry-base"],
        cwd: repoRoot,
        monkeHome: home
      });

      expect(failed.error?.message).toContain("already exists and is not registered");
      rmSync(worktreeRoot, { recursive: true });
      git(repoRoot, ["switch", "-c", "feature"]);

      runMonkeCapturingFailure({ args: ["spawn", "retry-base"], cwd: repoRoot, monkeHome: home });

      expect(git(worktreeRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("retry-base");
      expect(loadSessionState(home, repoRoot, "retry-base").repos[0]?.diffBaseRef).toBe(
        "refs/heads/feature"
      );
    }
  );

  it("preserves Session-local edits after interrupted dirty carry in configured Spawn", () => {
    const { home, repoRoot, worktreeRoot } = interruptDirtyCarryAfterWorktreeCreation({
      name: "single-repo-dirty-carry-local-edit"
    });

    write(worktreeRoot, "session-tracked.txt", "Session-local tracked\n");
    write(worktreeRoot, "session-only.txt", "keep me\n");
    write(worktreeRoot, "ignored.local", "ignored but important\n");

    runMonke({ args: ["spawn", "interrupted-carry"], cwd: repoRoot, monkeHome: home });

    expect(read(worktreeRoot, "README.md")).toBe("dirty\n");
    expect(read(worktreeRoot, "notes.txt")).toBe("untracked\n");
    expect(read(worktreeRoot, "session-tracked.txt")).toBe("Session-local tracked\n");
    expect(read(worktreeRoot, "session-only.txt")).toBe("keep me\n");
    expect(read(worktreeRoot, "ignored.local")).toBe("ignored but important\n");
    expect(loadSessionState(home, repoRoot, "interrupted-carry").repos[0]).toMatchObject({
      diffBaseRef: "refs/heads/main",
      dirtyCarryStatus: "complete",
      preparationStatus: "prepared"
    });
  });

  it.each([
    {
      conflict: "tracked edit",
      error: /without overwriting Session-local tracked changes/u,
      file: "README.md"
    },
    {
      conflict: "untracked file",
      error: /Refusing to overwrite Session-local path during dirty carry/u,
      file: "notes.txt"
    }
  ])(
    "refuses to overwrite a conflicting Session-local $conflict in configured Spawn",
    ({ error, file }) => {
      const { home, repoRoot, worktreeRoot } = interruptDirtyCarryAfterWorktreeCreation({
        name: "single-repo-dirty-carry-conflict"
      });

      write(worktreeRoot, file, "Session-local content\n");

      expect(() =>
        runMonke({ args: ["spawn", "interrupted-carry"], cwd: repoRoot, monkeHome: home })
      ).toThrow(error);
      expect(read(worktreeRoot, file)).toBe("Session-local content\n");
    }
  );

  it("preserves a branch-switched worktree after interrupted dirty carry in configured Spawn", () => {
    const { home, repoRoot, worktreeRoot } = interruptDirtyCarryAfterWorktreeCreation({
      name: "single-repo-dirty-carry-branch-switch"
    });

    git(worktreeRoot, ["switch", "-c", "session-local"]);

    expect(() =>
      runMonke({ args: ["spawn", "interrupted-carry"], cwd: repoRoot, monkeHome: home })
    ).toThrow(/to be on branch interrupted-carry, found session-local/u);
    expect(git(worktreeRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("session-local");

    git(worktreeRoot, ["switch", "interrupted-carry"]);
    runMonke({ args: ["spawn", "interrupted-carry"], cwd: repoRoot, monkeHome: home });

    expect(read(worktreeRoot, "README.md")).toBe("dirty\n");
    expect(read(worktreeRoot, "notes.txt")).toBe("untracked\n");
    expect(git(repoRoot, ["branch", "--list", "session-local"])).not.toBe("");
  });

  it("resumes a partially copied untracked dirty carry in configured Spawn", () => {
    const { home, repoRoot, worktreeRoot } = interruptDirtyCarryAfterPartialUntrackedCopy(
      "single-repo-dirty-carry-partial-untracked"
    );

    runMonke({ args: ["spawn", "interrupted-carry"], cwd: repoRoot, monkeHome: home });

    expect(read(worktreeRoot, "README.md")).toBe("dirty\n");
    expect(read(worktreeRoot, "a-first.txt")).toBe("first\n");
    expect(read(worktreeRoot, "z-last.txt")).toBe("last\n");
  });

  it("resumes an interrupted config-less dirty carry only from its retained content checkout HEAD", () => {
    const { home, repoRoot, worktreeRoot } = interruptDirtyCarryAfterWorktreeCreation({
      configless: true,
      name: "single-repo-configless-dirty-carry-interruption"
    });

    const pinnedHead = git(repoRoot, ["rev-parse", "HEAD"]);
    git(repoRoot, ["commit", "--allow-empty", "-m", "Move content checkout HEAD"]);
    expect(() =>
      runMonke({ args: ["spawn", "interrupted-carry"], cwd: repoRoot, monkeHome: home })
    ).toThrow(/Cannot resume dirty carry.*HEAD changed/u);
    git(repoRoot, ["reset", "--soft", pinnedHead]);

    const retried = runMonkeCapturingFailure({
      args: ["spawn", "interrupted-carry"],
      cwd: repoRoot,
      monkeHome: home
    });

    expect(retried.error?.message).toContain(
      `Prepared Root repo Session worktree: ${worktreeRoot}`
    );
    expect(read(worktreeRoot, "README.md")).toBe("dirty\n");
    expect(read(worktreeRoot, "notes.txt")).toBe("untracked\n");
    expect(loadSessionState(home, repoRoot, "interrupted-carry").repos[0]).toMatchObject({
      dirtyCarryStatus: "complete",
      preparationStatus: "prepared"
    });
  });

  it("carries tracked edits, deletions, and untracked files and symlinks while excluding ignored files on spawn", () => {
    const sandbox = makeTempDir("single-repo-dirty-carry");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      ".gitignore": "ignored.txt\n",
      "binary.dat": "\0before",
      "deleted.txt": "remove me\n",
      "monke.yml": "apps: {}\n",
      "README.md": "committed\n"
    });

    write(repoRoot, "README.md", "staged\n");
    git(repoRoot, ["add", "README.md"]);
    write(repoRoot, "README.md", "unstaged\n");
    write(repoRoot, "binary.dat", "\0after");
    rmSync(path.join(repoRoot, "deleted.txt"));
    write(repoRoot, "notes/nested.txt", "carry me\n");
    write(repoRoot, "ignored.txt", "leave behind\n");

    const outsideFile = path.join(sandbox, "outside-secret.txt");
    write(sandbox, "outside-secret.txt", "do not copy\n");
    symlinkSync(outsideFile, path.join(repoRoot, "secret-link"));
    symlinkSync("README.md", path.join(repoRoot, "readme-link"));

    runMonke({ args: ["spawn", "dirty"], cwd: repoRoot, monkeHome: home });

    const target = getExpectedWorktreePath(home, repoRoot, "dirty");
    expect(read(target, "README.md")).toBe("unstaged\n");
    expect(read(target, "binary.dat")).toBe("\0after");
    expect(existsSync(path.join(target, "deleted.txt"))).toBe(false);
    expect(read(target, "notes/nested.txt")).toBe("carry me\n");
    expect(existsSync(path.join(target, "ignored.txt"))).toBe(false);

    expect(readlinkSync(path.join(target, "secret-link"))).toBe(outsideFile);
    expect(read(target, "secret-link")).toBe("do not copy\n");
    write(target, "README.md", "Session edit\n");
    expect(read(target, "readme-link")).toBe("Session edit\n");

    write(target, "notes/nested.txt", "Session edit\n");
    expect(read(repoRoot, "notes/nested.txt")).toBe("carry me\n");
  });

  it("respects a missing worktree recorded under a Monke home alias by an older version", () => {
    const sandbox = makeTempDir("single-repo-global-path-collision");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoFiles = {
      "apps/api/.env.local": "PORT=3000\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`
    };

    const firstRepo = createRepo(path.join(sandbox, "client-a", "api"), repoFiles);
    const secondRepo = createRepo(path.join(sandbox, "client-b", "api"), repoFiles);

    runMonke({
      args: ["spawn", "banana"],
      binDirectory,
      cwd: firstRepo,
      monkeHome: home
    });
    git(firstRepo, [
      "worktree",
      "remove",
      "--force",
      getExpectedWorktreePath(home, firstRepo, "banana")
    ]);

    const alias = path.join(sandbox, "alias");
    symlinkSync(home, alias, "dir");
    const retained = loadSessionState(home, firstRepo, "banana");
    saveSessionState(home, {
      ...retained,
      repos: retained.repos.map((repo) => ({
        ...repo,
        worktreePath: path.join(alias, "worktrees", "api", "banana")
      }))
    });
    expect(() =>
      runMonke({
        args: ["spawn", "banana"],
        binDirectory,
        cwd: secondRepo,
        monkeHome: home
      })
    ).toThrow(`recorded by Session banana at ${firstRepo}`);
    expect(existsSync(getSessionStateFilePath(home, secondRepo, "banana"))).toBe(false);
    expect(existsSync(getExpectedWorktreePath(home, secondRepo, "banana"))).toBe(false);
  });

  it("creates an unmaterialized default-branch worktree for spawn -m without monke.yml", () => {
    const sandbox = makeTempDir("single-repo-main-no-config");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "README.md": "main\n"
    });

    git(repoRoot, ["switch", "-c", "feature"]);
    write(repoRoot, "README.md", "feature\n");

    const result = runMonkeCapturingFailure({
      args: ["spawn", "fresh", "-m"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "fresh");
    expect(read(worktreeRoot, "README.md")).toBe("main\n");
    expect(git(worktreeRoot, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("fresh");
    expect(result.stderr).toContain(
      `Warning: no monke.yml found for ${repoRoot}; prepared the Session worktree without materializing it.`
    );

    const sessionState = readSingleYamlFile(path.join(home, "sessions"), SessionStateSchema);
    expect(sessionState.graphSource).toBe("session-branch");
    expect(sessionState.generation).toStrictEqual({ number: 0, status: "not-started" });
    expect(sessionState.spawnSource).toBe("default-branch");
    expect(sessionState.repos[0]).toMatchObject({
      materializationStatus: "pending",
      sourceRoot: repoRoot,
      worktreePath: worktreeRoot
    });

    const retry = runMonkeCapturingFailure({
      args: ["spawn", "fresh", "-m"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    expect(retry.error?.message).toContain("Retry: mt spawn 'fresh' -m");
    expect(loadSessionState(home, repoRoot, "fresh").spawnSource).toBe("default-branch");

    const pinnedRef = git(worktreeRoot, ["rev-parse", "HEAD"]);
    git(repoRoot, ["worktree", "remove", "--force", worktreeRoot]);
    git(repoRoot, ["branch", "-D", "fresh"]);
    git(repoRoot, ["switch", "main"]);
    git(repoRoot, ["commit", "-am", "advance main"]);

    const restored = runMonkeCapturingFailure({
      args: ["spawn", "fresh"],
      cwd: repoRoot,
      monkeHome: home
    });

    expect(restored.error?.message).toContain(
      `Prepared Root repo Session worktree: ${worktreeRoot}`
    );
    expect(read(worktreeRoot, "README.md")).toBe("main\n");
    expect(git(worktreeRoot, ["rev-parse", "HEAD"])).toBe(pinnedRef);
    expect(loadSessionState(home, repoRoot, "fresh").repos[0]?.pinnedRef).toBe(pinnedRef);
  });

  it("spawn --main keeps tracked defaults, skips portless URLs and avoids Source baseline ports", () => {
    const sandbox = makeTempDir("single-repo-main-local-env");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      ".gitignore": ".env.demo\n.envrc\napps/api/.env.demo\n",
      "apps/api/.env.local": "PORT=3000\nAPI_URL=http://localhost:3000\nDEFAULT_ONLY=1\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
      - port: API_PORT
        env: API_URL
`
    });

    git(repoRoot, ["switch", "-c", "feature"]);
    write(repoRoot, ".env.demo", "DEMO=true\n");
    write(repoRoot, ".envrc", "dotenv\n");
    write(
      repoRoot,
      "apps/api/.env.local",
      "PORT=10000\nAPI_URL=https://staging.example.com\nLOCAL_ONLY=1\n"
    );
    write(repoRoot, "apps/api/.env.demo", "API_DEMO=true\n");

    runMonke({
      args: ["spawn", "fresh", "--main"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "fresh");
    const apiPort = assignedApiPort(home, repoRoot, "fresh");
    expect(apiPort).not.toBe(10_000);
    expect(read(worktreeRoot, ".env.demo")).toBe("DEMO=true\n");
    expect(read(worktreeRoot, "apps/api/.env.local")).toBe(
      `PORT=${apiPort}\nAPI_URL=http://localhost:${apiPort}\nDEFAULT_ONLY=1\n`
    );
    expect(read(worktreeRoot, "apps/api/.env.demo")).toBe("API_DEMO=true\n");
    expect(existsSync(path.join(worktreeRoot, ".envrc"))).toBe(false);
    expect(read(worktreeRoot, ".env")).toBe(`API_PORT=${apiPort}\n`);
    expect(read(repoRoot, "apps/api/.env.local")).toBe(
      "PORT=10000\nAPI_URL=https://staging.example.com\nLOCAL_ONLY=1\n"
    );
  });

  it.each([
    { args: ["spawn", "fresh"], from: "source" },
    { args: ["materialize"], from: "worktree" }
  ])(
    "avoids source baseline ports when $args.0 resumes an interrupted spawn -m",
    ({ args, from }) => {
      const sandbox = makeTempDir("single-repo-resumed-baseline-ports");
      const home = path.join(sandbox, "home");

      const repoRoot = createRepo(path.join(sandbox, "root"), {
        "apps/api/.env.local": "PORT=3000\nDEFAULT_ONLY=1\n",
        "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`
      });

      git(repoRoot, ["switch", "-c", "feature"]);
      write(repoRoot, "apps/api/.env.local", "PORT=10000\nLOCAL_ONLY=1\n");

      const interrupted = runMonkeCapturingFailure({
        args: ["spawn", "fresh", "-m"],
        cwd: repoRoot,
        extraEnv: { MONKE_TEST_INTERRUPT_CHECKPOINT: "preparation" },
        monkeHome: home
      });

      expect(interrupted.signal).toBe("SIGKILL");
      const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "fresh");

      runMonke({ args, cwd: from === "source" ? repoRoot : worktreeRoot, monkeHome: home });
      const apiPort = assignedApiPort(home, repoRoot, "fresh");
      expect(apiPort).not.toBe(10_000);

      expect(read(worktreeRoot, "apps/api/.env.local")).toBe(`PORT=${apiPort}\nDEFAULT_ONLY=1\n`);
    }
  );

  it("prefers fetched origin main over stale local main for spawn -m", () => {
    const sandbox = makeTempDir("single-repo-origin-main");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "apps/api/.env.local": "PORT=3000\nLOCAL_MAIN=1\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`
    });

    const origin = path.join(sandbox, "origin.git");
    git(repoRoot, ["init", "--bare", origin]);
    git(repoRoot, ["remote", "add", "origin", origin]);
    git(repoRoot, ["push", "-u", "origin", "main"]);
    const localMain = git(repoRoot, ["rev-parse", "HEAD"]);
    write(repoRoot, "apps/api/.env.local", "PORT=4000\nORIGIN_MAIN=1\n");
    git(repoRoot, ["add", "apps/api/.env.local"]);
    git(repoRoot, ["commit", "-m", "origin main update"]);
    git(repoRoot, ["push", "origin", "main"]);
    git(repoRoot, ["reset", "--hard", localMain]);
    git(repoRoot, ["switch", "-c", "feature"]);

    runMonke({
      args: ["spawn", "remote-default", "-m"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "remote-default");
    const apiPort = assignedApiPort(home, repoRoot, "remote-default");
    expect(read(worktreeRoot, "apps/api/.env.local")).toBe(`PORT=${apiPort}\nORIGIN_MAIN=1\n`);

    git(repoRoot, ["remote", "set-url", "origin", path.join(sandbox, "missing-origin.git")]);
    runMonke({ args: ["spawn", "local-default", "-m"], cwd: repoRoot, monkeHome: home });
    const fallback = getExpectedWorktreePath(home, repoRoot, "local-default");
    const localPort = assignedApiPort(home, repoRoot, "local-default");
    expect(localPort).not.toBe(apiPort);
    expect(read(fallback, "apps/api/.env.local")).toBe(`PORT=${localPort}\nLOCAL_MAIN=1\n`);
  });

  it("prunes deleted origin main before choosing origin master for spawn -m", () => {
    const sandbox = makeTempDir("single-repo-pruned-origin-main");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "apps/api/.env.local": "PORT=3000\nLOCAL_MAIN=1\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`
    });

    const origin = path.join(sandbox, "origin.git");
    git(repoRoot, ["init", "--bare", origin]);
    git(repoRoot, ["remote", "add", "origin", origin]);
    git(repoRoot, ["push", "-u", "origin", "main"]);
    const staleOriginMain = git(repoRoot, ["rev-parse", "refs/remotes/origin/main"]);

    git(repoRoot, ["switch", "-c", "master"]);
    write(repoRoot, "apps/api/.env.local", "PORT=4000\nORIGIN_MASTER=1\n");
    git(repoRoot, ["add", "apps/api/.env.local"]);
    git(repoRoot, ["commit", "-m", "origin master default"]);
    git(repoRoot, ["push", "origin", "master"]);
    git(origin, ["symbolic-ref", "HEAD", "refs/heads/master"]);
    git(repoRoot, ["push", "origin", "--delete", "main"]);
    git(repoRoot, ["update-ref", "refs/remotes/origin/main", staleOriginMain]);
    git(repoRoot, ["switch", "main"]);
    git(repoRoot, ["switch", "-c", "feature"]);

    runMonke({
      args: ["spawn", "remote-master", "-m"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "remote-master");
    const apiPort = assignedApiPort(home, repoRoot, "remote-master");
    expect(read(worktreeRoot, "apps/api/.env.local")).toBe(`PORT=${apiPort}\nORIGIN_MASTER=1\n`);
  });

  it("starts spawn --from an origin-only branch or unfetched tag without carrying edits", () => {
    const sandbox = makeTempDir("single-repo-from-origin-branch");
    const home = path.join(sandbox, "home");
    const repoRoot = createRepo(path.join(sandbox, "root"), { "monke.yml": "apps: {}\n" });
    const origin = path.join(sandbox, "origin.git");
    git(repoRoot, ["init", "--bare", origin]);
    git(repoRoot, ["remote", "add", "origin", origin]);
    git(repoRoot, ["switch", "-c", "base"]);
    write(repoRoot, "base.txt", "base branch\n");
    git(repoRoot, ["add", "base.txt"]);
    git(repoRoot, ["commit", "-m", "base branch"]);
    git(repoRoot, ["push", "origin", "base"]);
    const baseCommit = git(repoRoot, ["rev-parse", "HEAD"]);
    git(repoRoot, ["switch", "main"]);
    git(repoRoot, ["branch", "-D", "base"]);
    git(repoRoot, ["update-ref", "-d", "refs/remotes/origin/base"]);
    write(repoRoot, "monke.yml", "apps: {}\n# dirty\n");

    expect(() =>
      runMonke({ args: ["spawn", "missing", "--from", "nope"], cwd: repoRoot, monkeHome: home })
    ).toThrow(/Could not resolve --from ref "nope"/u);
    expect(existsSync(getExpectedWorktreePath(home, repoRoot, "missing"))).toBe(false);

    runMonke({ args: ["spawn", "stacked", "--from", "base"], cwd: repoRoot, monkeHome: home });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "stacked");
    expect(git(worktreeRoot, ["rev-parse", "HEAD"])).toBe(baseCommit);
    expect(read(worktreeRoot, "monke.yml")).toBe("apps: {}\n");
    expect(loadSessionState(home, repoRoot, "stacked")).toMatchObject({
      repos: [{ diffBaseRef: "refs/remotes/origin/base", pinnedRef: baseCommit }],
      spawnFrom: "base",
      spawnSource: "default-branch"
    });

    // The default fetch skips tags on commits outside origin's branches, so this tag needs a targeted fetch.
    const publisher = path.join(sandbox, "publisher");
    git(sandbox, ["clone", "--quiet", origin, publisher]);
    git(publisher, ["switch", "--detach", "origin/base"]);
    git(publisher, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test User",
      "commit",
      "--allow-empty",
      "-m",
      "tag outside branch history"
    ]);
    const taggedCommit = git(publisher, ["rev-parse", "HEAD"]);
    git(publisher, ["push", "origin", "HEAD:refs/tags/orphan"]);

    runMonke({ args: ["spawn", "from-tag", "--from", "orphan"], cwd: repoRoot, monkeHome: home });

    expect(loadSessionState(home, repoRoot, "from-tag").repos[0]).toMatchObject({
      diffBaseRef: taggedCommit,
      pinnedRef: taggedCommit
    });
  });

  it("rejects -m when retrying an incomplete spawn --from", () => {
    const sandbox = makeTempDir("single-repo-from-retry");
    const home = path.join(sandbox, "home");
    const session = "tagged'branch";

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "apps/api/package.json": "{}\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`
    });

    git(repoRoot, ["tag", "v1"]);

    const failed = runMonkeCapturingFailure({
      args: ["spawn", session, "--from", "v1"],
      cwd: repoRoot,
      monkeHome: home
    });

    expect(
      readMtHintArguments(failed.error?.message.match(/^Retry: (?<command>.+)$/mu)?.groups?.command)
    ).toStrictEqual(["spawn", session, "--from", "v1"]);

    const retry = runMonkeCapturingFailure({
      args: ["spawn", session, "-m"],
      cwd: repoRoot,
      monkeHome: home
    });

    expect(retry.error?.message).toContain("incomplete Spawn using the pinned start ref v1");
    expect(
      readMtHintArguments(
        retry.error?.message.match(/retry with (?<command>.+)$/u)?.groups?.command
      )
    ).toStrictEqual(["spawn", session, "--from", "v1"]);
  });

  it("retains a failed fresh spawn -m preparation at its pinned ref for retry", () => {
    const sandbox = makeTempDir("single-repo-main-rollback");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "apps/api/package.json": "{}\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`
    });

    expect(() =>
      runMonke({
        args: ["spawn", "retryable", "-m"],
        binDirectory,
        cwd: repoRoot,
        monkeHome: home
      })
    ).toThrow(/Expected Managed env file to exist/u);

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "retryable");
    expect(existsSync(worktreeRoot)).toBe(true);
    expect(existsSync(getSessionStateFilePath(home, repoRoot, "retryable"))).toBe(true);
    expect(git(repoRoot, ["show-ref", "--verify", "refs/heads/retryable"])).not.toBe("");
    const failedState = readSingleYamlFile(path.join(home, "sessions"), SessionStateSchema);
    expect(failedState.generation.status).toBe("incomplete");
    expect(failedState.repos[0]?.pinnedRef).toBe(git(worktreeRoot, ["rev-parse", "HEAD"]));

    write(repoRoot, "apps/api/.env.local", "PORT=3000\n");
    git(repoRoot, ["add", "apps/api/.env.local"]);
    git(repoRoot, ["commit", "-m", "add api env"]);
    write(worktreeRoot, "apps/api/.env.local", "PORT=3000\n");

    runMonke({
      args: ["spawn", "retryable", "-m"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });
    const apiPort = assignedApiPort(home, repoRoot, "retryable");
    expect(read(worktreeRoot, "apps/api/.env.local")).toBe(`PORT=${apiPort}\n`);
  });

  it("does not let Spawn reuse a materialized Root repo whose Session worktree is missing", () => {
    const sandbox = makeTempDir("single-repo-missing-materialized-root");
    const home = path.join(sandbox, "home");
    const bootstrapRuns = path.join(sandbox, "bootstrap-runs");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": `bootstrapCommand: printf x >> "${bootstrapRuns}"
apps: {}
`
    });

    runMonke({ args: ["spawn", "interrupted", "-m"], cwd: repoRoot, monkeHome: home });
    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "interrupted");
    const complete = loadSessionState(home, repoRoot, "interrupted");
    saveSessionState(home, {
      ...complete,
      generation: { ...complete.generation, status: "incomplete" }
    });
    git(repoRoot, ["worktree", "remove", "--force", worktreeRoot]);

    const retried = runMonkeCapturingFailure({
      args: ["spawn", "interrupted", "-m"],
      cwd: repoRoot,
      monkeHome: home
    });

    expect(retried.error?.message).toContain(`Expected worktree to exist at ${worktreeRoot}`);
    expect(retried.stdout).toBe("");
    expect(existsSync(worktreeRoot)).toBe(false);
    expect(loadSessionState(home, repoRoot, "interrupted").repos[0]).toMatchObject({
      failure: { phase: "worktree-preparation" },
      materializationStatus: "materialized",
      preparationStatus: "failed"
    });

    git(repoRoot, ["worktree", "add", worktreeRoot, "interrupted"]);
    runMonke({ args: ["spawn", "interrupted", "-m"], cwd: repoRoot, monkeHome: home });

    expect(read(sandbox, "bootstrap-runs")).toBe("x");
    expect(loadSessionState(home, repoRoot, "interrupted").generation).toStrictEqual({
      number: 1,
      status: "complete"
    });
  });

  it("retries a spawn -m interruption before the Session branch exists at its pinned ref", () => {
    const sandbox = makeTempDir("single-repo-main-early-checkpoint-retry");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "apps: {}\n",
      "version.txt": "pinned\n"
    });

    const pinnedRef = git(repoRoot, ["rev-parse", "refs/heads/main"]);
    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "interrupted");
    installGitShim(binDirectory, {
      failCommand: {
        args: `worktree add -b interrupted ${worktreeRoot} ${pinnedRef}^{commit}`,
        message: "injected early worktree failure"
      }
    });

    expect(() =>
      runMonke({
        args: ["spawn", "interrupted", "-m"],
        binDirectory,
        cwd: repoRoot,
        monkeHome: home
      })
    ).toThrow(/injected early worktree failure/u);
    expect(git(repoRoot, ["branch", "--list", "interrupted"])).toBe("");
    expect(loadSessionState(home, repoRoot, "interrupted").repos[0]?.pinnedRef).toBe(pinnedRef);

    write(repoRoot, "version.txt", "newer\n");
    git(repoRoot, ["add", "version.txt"]);
    git(repoRoot, ["commit", "-m", "advance main"]);

    runMonke({ args: ["spawn", "interrupted", "-m"], cwd: repoRoot, monkeHome: home });

    expect(read(worktreeRoot, "version.txt")).toBe("pinned\n");
    expect(loadSessionState(home, repoRoot, "interrupted").generation.status).toBe("complete");
  });

  it("retains the pinned generation on spawn -m retry after origin main advances", () => {
    const sandbox = makeTempDir("single-repo-remote-default-retry-pin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "bootstrapCommand: test -f allow-bootstrap\napps: {}\n",
      "version.txt": "pinned\n"
    });

    const origin = path.join(sandbox, "origin.git");
    git(repoRoot, ["init", "--bare", origin]);
    git(repoRoot, ["remote", "add", "origin", origin]);
    git(repoRoot, ["push", "-u", "origin", "main"]);
    const pinnedRef = git(repoRoot, ["rev-parse", "HEAD"]);

    expect(() =>
      runMonke({ args: ["spawn", "retained", "-m"], cwd: repoRoot, monkeHome: home })
    ).toThrow(/Bootstrap command failed/u);

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "retained");
    const failedState = loadSessionState(home, repoRoot, "retained");
    expect(failedState.repos[0]).toMatchObject({
      materializationStatus: "failed",
      pinnedRef,
      preparationStatus: "prepared"
    });
    write(repoRoot, "version.txt", "advanced remote\n");
    git(repoRoot, ["add", "version.txt"]);
    git(repoRoot, ["commit", "-m", "advance remote main"]);
    git(repoRoot, ["push", "origin", "main"]);
    const advancedRemoteRef = git(repoRoot, ["rev-parse", "refs/remotes/origin/main"]);
    expect(advancedRemoteRef).not.toBe(pinnedRef);
    git(repoRoot, ["reset", "--hard", pinnedRef]);
    write(worktreeRoot, "allow-bootstrap", "yes\n");

    runMonke({ args: ["spawn", "retained", "-m"], cwd: repoRoot, monkeHome: home });

    const completeState = loadSessionState(home, repoRoot, "retained");
    expect(completeState.repos[0]?.pinnedRef).toBe(pinnedRef);
    expect(git(worktreeRoot, ["rev-parse", "HEAD"])).toBe(pinnedRef);
    expect(read(worktreeRoot, "version.txt")).toBe("pinned\n");
  });

  it("rejects malformed pinned state in Materialize before reading advanced Source config", () => {
    const sandbox = makeTempDir("single-repo-malformed-pinned-materialize");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "bootstrapCommand: exit 9\napps: {}\n"
    });

    expect(() =>
      runMonke({ args: ["spawn", "malformed", "-m"], cwd: repoRoot, monkeHome: home })
    ).toThrow(/Bootstrap command failed/u);

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "malformed");
    const statePath = getSessionStateFilePath(home, repoRoot, "malformed");
    write(
      home,
      path.relative(home, statePath),
      readFileSync(statePath, "utf-8").replace("graphSource: session-branch\n", "")
    );
    write(repoRoot, "monke.yml", "bootstrapCommand: touch live-source-config-ran\napps: {}\n");
    git(repoRoot, ["add", "monke.yml"]);
    git(repoRoot, ["commit", "-m", "advance Source config"]);

    const result = runMonkeCapturingFailure({
      args: ["materialize"],
      cwd: worktreeRoot,
      monkeHome: home
    });

    expect(result.error?.message).toMatch(/graphSource|graph source/u);
    expect(existsSync(path.join(worktreeRoot, "live-source-config-ran"))).toBe(false);
  });

  it("preserves a retained default-branch source policy on plain spawn retry", () => {
    const sandbox = makeTempDir("single-repo-main-plain-retry");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "bootstrapCommand: test -f allow-bootstrap\napps: {}\n",
      "version.txt": "pinned\n"
    });

    const pinnedRef = git(repoRoot, ["rev-parse", "refs/heads/main"]);

    expect(() =>
      runMonke({ args: ["spawn", "retained-main", "-m"], cwd: repoRoot, monkeHome: home })
    ).toThrow(/Retry: mt spawn 'retained-main' -m/u);

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "retained-main");
    write(worktreeRoot, "allow-bootstrap", "yes\n");
    write(repoRoot, "version.txt", "advanced\n");
    git(repoRoot, ["add", "version.txt"]);
    git(repoRoot, ["commit", "-m", "advance main"]);

    runMonke({ args: ["spawn", "retained-main"], cwd: repoRoot, monkeHome: home });

    const state = loadSessionState(home, repoRoot, "retained-main");
    expect(state.spawnSource).toBe("default-branch");
    expect(state.repos[0]?.pinnedRef).toBe(pinnedRef);
    expect(read(worktreeRoot, "version.txt")).toBe("pinned\n");
    expect(state.generation.status).toBe("complete");

    expect(() =>
      runMonke({ args: ["spawn", "retained-main"], cwd: repoRoot, monkeHome: home })
    ).toThrow(/completed Session.*pinned default branch.*use a new Session/u);
    expect(() =>
      runMonke({ args: ["spawn", "retained-main", "-m"], cwd: repoRoot, monkeHome: home })
    ).toThrow(/completed Session.*pinned default branch.*use a new Session/u);
    expect(loadSessionState(home, repoRoot, "retained-main")).toStrictEqual(state);
  });

  it("re-spawns a completed current-HEAD Session when only dirty carry changes", () => {
    const sandbox = makeTempDir("single-repo-complete-dirty-policy");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "apps: {}\n",
      "README.md": "clean\n"
    });

    runMonke({ args: ["spawn", "same-session"], cwd: repoRoot, monkeHome: home });
    runMonke({ args: ["spawn", "same-session", "--no-dirty"], cwd: repoRoot, monkeHome: home });

    const state = loadSessionState(home, repoRoot, "same-session");
    expect(state).toMatchObject({ copyDirty: false, generation: { status: "complete" } });

    expect(() =>
      runMonke({ args: ["spawn", "same-session", "-m"], cwd: repoRoot, monkeHome: home })
    ).toThrow(/completed Session.*current HEAD.*use a new Session/u);

    write(repoRoot, "README.md", "dirty\n");
    expect(() =>
      runMonke({ args: ["spawn", "reject-dirty", "--no-dirty"], cwd: repoRoot, monkeHome: home })
    ).toThrow(`Source checkout is dirty: ${repoRoot}`);
    expect(existsSync(getExpectedWorktreePath(home, repoRoot, "reject-dirty"))).toBe(false);

    const result = runMonke({ args: ["spawn", "same-session"], cwd: repoRoot, monkeHome: home });
    const target = getExpectedWorktreePath(home, repoRoot, "same-session");
    expect(read(target, "README.md")).toBe("clean\n");
    expect(result.stderr).toContain(
      `Warning: Session worktree for same-session at ${target} already exists; dirty Source checkout changes were not carried into it.`
    );
  });

  it("preserves --no-dirty on plain spawn retry and reports the exact retry command", () => {
    const sandbox = makeTempDir("single-repo-no-dirty-policy-retry");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "bootstrapCommand: test -f allow-bootstrap\napps: {}\n",
      "README.md": "clean\n"
    });

    expect(() =>
      runMonke({
        args: ["spawn", "retained-clean", "--no-dirty"],
        cwd: repoRoot,
        monkeHome: home
      })
    ).toThrow(/Retry: mt spawn 'retained-clean' --no-dirty/u);

    write(repoRoot, "README.md", "dirty\n");
    write(getExpectedWorktreePath(home, repoRoot, "retained-clean"), "allow-bootstrap", "yes\n");

    expect(() =>
      runMonke({ args: ["spawn", "retained-clean"], cwd: repoRoot, monkeHome: home })
    ).toThrow(`Source checkout is dirty: ${repoRoot}`);
    expect(loadSessionState(home, repoRoot, "retained-clean").generation.status).toBe("incomplete");
  });

  it("pins spawn -m graph discovery before a movable default ref advances", () => {
    const sandbox = makeTempDir("single-repo-main-graph-pin");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "apps: {}\n",
      "version.txt": "pinned\n"
    });

    const pinnedRef = git(repoRoot, ["rev-parse", "refs/heads/main"]);
    git(repoRoot, ["switch", "-c", "newer"]);
    write(repoRoot, "version.txt", "newer\n");
    git(repoRoot, ["add", "version.txt"]);
    git(repoRoot, ["commit", "-m", "newer default content"]);
    const newerRef = git(repoRoot, ["rev-parse", "HEAD"]);
    git(repoRoot, ["switch", "main"]);
    installGitShim(binDirectory, {
      afterCommand: {
        args: `show ${pinnedRef}:monke.yml`,
        cwd: repoRoot,
        script: `"$MONKE_TEST_REAL_GIT" update-ref refs/heads/main ${newerRef}`
      }
    });

    runMonke({
      args: ["spawn", "pinned-graph", "-m"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "pinned-graph");
    expect(git(repoRoot, ["rev-parse", "refs/heads/main"])).toBe(newerRef);
    expect(read(worktreeRoot, "version.txt")).toBe("pinned\n");
    expect(loadSessionState(home, repoRoot, "pinned-graph").repos[0]?.pinnedRef).toBe(pinnedRef);
  });

  it.each([2, 4])(
    "reports the version and path of unsupported Session state in Spawn and named Chop (v%i)",
    (version) => {
      const sandbox = makeTempDir("single-repo-unsupported-session-state");
      const home = path.join(sandbox, "home");
      const root = createRepo(path.join(sandbox, "root"), { "monke.yml": "apps: {}\n" });

      const invoke = (command: string) =>
        runMonke({ args: [command, "legacy"], cwd: root, monkeHome: home });

      invoke("spawn");
      const supported = loadSessionState(home, root, "legacy");
      const statePath = getSessionStateFilePath(home, root, "legacy");

      const diagnostic = new RegExp(
        `Unsupported Session state version ${version}.*${RegExp.escape(statePath)}.*cannot migrate it`,
        "su"
      );

      for (const state of [supported, { repos: [], rootSourceRoot: root, session: "legacy" }]) {
        write(home, path.relative(home, statePath), JSON.stringify({ ...state, version }));
        expect(() => invoke("spawn")).toThrow(diagnostic);
        expect(() => invoke("chop")).toThrow(diagnostic);
      }
    }
  );

  it.each([true, false])(
    "fails spawn -m before writing state when the session branch already exists (monke.yml: %s)",
    (configured) => {
      const sandbox = makeTempDir("single-repo-main-existing-branch");
      const binDirectory = path.join(sandbox, "bin");
      const home = path.join(sandbox, "home");

      const repoRoot = createRepo(path.join(sandbox, "root"), {
        "apps/api/.env.local": "PORT=3000\n",
        ...(configured
          ? {
              "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`
            }
          : {})
      });

      git(repoRoot, ["branch", "fresh"]);

      // A retry must refuse too, rather than resuming onto the existing branch.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(() =>
          runMonke({
            args: ["spawn", "fresh", "-m"],
            binDirectory,
            cwd: repoRoot,
            monkeHome: home
          })
        ).toThrow(/Session branch "fresh" already exists/u);
        expect(existsSync(getSessionStateFilePath(home, repoRoot, "fresh"))).toBe(false);
      }
    }
  );

  it("reads a gitignored Source checkout monke.yml for spawn -m", () => {
    const { binDirectory, config, home, repoRoot } = createLocalConfigRepo(
      "single-repo-main-ignored-config",
      "monke.yml\n"
    );

    runMonke({
      args: ["spawn", "local-config", "-m"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "local-config");
    const apiPort = assignedApiPort(home, repoRoot, "local-config");
    expect(read(worktreeRoot, ".env")).toBe(`API_PORT=${apiPort}\n`);
    expect(read(worktreeRoot, "monke.yml")).toBe(config);
  });

  it("ignores an untracked, non-ignored Source checkout monke.yml for spawn -m", () => {
    const { binDirectory, home, repoRoot } = createLocalConfigRepo(
      "single-repo-main-untracked-config",
      ""
    );

    const result = runMonkeCapturingFailure({
      args: ["spawn", "local-config", "-m"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    expect(result.stderr).toContain(
      `Warning: no monke.yml found for ${repoRoot}; prepared the Session worktree without materializing it.`
    );
  });

  it("resolves, reuses, writes, and prunes resource values for spawn and materialize", () => {
    const sandbox = makeTempDir("single-repo-resources");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "apps/api/.env.local": "PORT=3000\nOTHER=keep\n",
      "monke.yml": `resources:
  values:
    DISCORD_CHANNEL: mt-\${user}-\${session}
    STATIC_HANDLE: fixed-\${session}
apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`
    });

    runMonke({
      args: ["spawn", "banana"],
      binDirectory,
      cwd: repoRoot,
      extraEnv: { USER: "ada" },
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "banana");
    const apiPort = assignedApiPort(home, repoRoot, "banana");
    expect(read(worktreeRoot, "apps/api/.env.local")).toBe(`PORT=${apiPort}\nOTHER=keep\n`);
    expect(read(worktreeRoot, ".env")).toBe(
      `API_PORT=${apiPort}\nDISCORD_CHANNEL=mt-ada-banana\nSTATIC_HANDLE=fixed-banana\n`
    );

    const resources = new CheckoutResourceStore(home);
    const owner = resourceOwner(repoRoot, worktreeRoot, "banana");
    expect(resources.get(owner).resourceValues).toStrictEqual([
      { env: "DISCORD_CHANNEL", value: "mt-ada-banana" },
      { env: "STATIC_HANDLE", value: "fixed-banana" }
    ]);

    write(
      repoRoot,
      "monke.yml",
      `resources:
  values:
    DISCORD_CHANNEL: changed-\${session}
apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`
    );

    runMonke({
      args: ["materialize"],
      binDirectory,
      cwd: worktreeRoot,
      extraEnv: { USER: "ada" },
      monkeHome: home
    });

    expect(read(worktreeRoot, ".env")).toBe(`API_PORT=${apiPort}\nDISCORD_CHANNEL=mt-ada-banana\n`);

    expect(resources.get(owner).resourceValues).toStrictEqual([
      { env: "DISCORD_CHANNEL", value: "mt-ada-banana" }
    ]);
  });

  it("rejects resource value collisions with retained sessions on spawn", () => {
    const sandbox = makeTempDir("single-repo-resource-collision");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "apps/api/.env.local": "PORT=3000\n",
      "monke.yml": `resources:
  values:
    DISCORD_CHANNEL: shared
apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`
    });

    runMonke({
      args: ["spawn", "first"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const { error } = runMonkeCapturingFailure({
      args: ["spawn", "second"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const message = error?.message;

    expect(message).toContain("Resource value collision for DISCORD_CHANNEL=<redacted length=6>");
    expect(message).toContain(`in ${repoRoot}. Recorded owner first already holds that value.`);
    expect(message).not.toContain("DISCORD_CHANNEL=shared");
    expect(message).not.toContain("shared");
  });

  it("runs bootstrapCommand for spawn and materialize after env sync from the repo worktree root", () => {
    const sandbox = makeTempDir("single-bootstrap");
    const binDirectory = path.join(sandbox, "bin");
    const shLogPath = installShShim(binDirectory);
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "apps/api/.env.local": "PORT=3000\nDATABASE_URL=postgres://localhost:5432/app\n",
      "monke.yml": `bootstrapCommand: pwd >> bootstrap-runs && cat apps/api/.env.local .env >> bootstrap-env
apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
      - port: DB_PORT
        env: DATABASE_URL
`
    });

    runMonke({
      args: ["spawn", "banana"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "banana");
    const state = loadSessionState(home, repoRoot, "banana");
    const apiPort = assignedPort(state, repoRoot, "API_PORT");
    const dbPort = assignedPort(state, repoRoot, "DB_PORT");
    expect(apiPort).not.toBe(dbPort);
    expect(() => runMonke({ args: ["materialize"], cwd: repoRoot, monkeHome: home })).toThrow(
      /must run inside a Session or Ordinary worktree/u
    );
    git(worktreeRoot, ["switch", "-c", "wrong"]);
    expect(() => runMonke({ args: ["materialize"], cwd: worktreeRoot, monkeHome: home })).toThrow(
      /Session "banana" to match current branch "wrong"/u
    );
    git(worktreeRoot, ["switch", "banana"]);
    expect(read(worktreeRoot, ".env")).toBe(`API_PORT=${apiPort}\nDB_PORT=${dbPort}\n`);
    expect(read(worktreeRoot, "bootstrap-runs")).toBe(`${worktreeRoot}\n`);
    const bootstrapEnv = `PORT=${apiPort}\nDATABASE_URL=postgres://localhost:${dbPort}/app\nAPI_PORT=${apiPort}\nDB_PORT=${dbPort}\n`;
    expect(read(worktreeRoot, "bootstrap-env")).toBe(bootstrapEnv);
    expect(
      readSingleYamlFile(path.join(home, "sessions"), SessionStateSchema).generation
    ).toStrictEqual({
      number: 1,
      status: "complete"
    });

    write(
      worktreeRoot,
      "apps/api/.env.local",
      "PORT=3000\nDATABASE_URL=postgres://localhost:5432/app\n"
    );
    write(worktreeRoot, ".env", "");
    runMonke({
      args: ["materialize"],
      binDirectory,
      cwd: worktreeRoot,
      monkeHome: home
    });

    expect(read(worktreeRoot, "bootstrap-runs")).toBe(`${worktreeRoot}\n${worktreeRoot}\n`);
    expect(
      readSingleYamlFile(path.join(home, "sessions"), SessionStateSchema).generation
    ).toStrictEqual({
      number: 2,
      status: "complete"
    });
    expect(read(worktreeRoot, ".env")).toBe(`API_PORT=${apiPort}\nDB_PORT=${dbPort}\n`);
    expect(read(worktreeRoot, "bootstrap-env")).toBe(bootstrapEnv.repeat(2));
    const shellArgs = readFileSync(shLogPath, "utf-8").trim().split("\n");
    expect(shellArgs.filter((arg) => arg === "-c")).toHaveLength(2);
    expect(shellArgs).not.toContain("-lc");
  });

  it("seeds missing files and directories, merging tracked content and warning on absent seeds", () => {
    const sandbox = makeTempDir("single-seedpaths");
    const home = path.join(sandbox, "home");

    const root = createRepo(path.join(sandbox, "root"), {
      ".gitignore": "profile/\nshared/Cookies\nbootstrap.sh\n",
      "bootstrap.sh": "#!/bin/sh\necho seeded\n",
      "monke.yml": "seedPaths: [optional, profile, shared, bootstrap.sh]\napps: {}\n",
      "profile/user/Cookies": "cookie-jar\n",
      "profile/user/Preferences": "dark\n",
      "shared/.gitkeep": "",
      "shared/Cookies": "shared cookies\n"
    });

    const result = runMonke({ args: ["spawn", "banana"], cwd: root, monkeHome: home });
    expect(result.stderr).toContain("Warning: Seed path optional is missing");
    expect(result.stderr).toContain("Spawned or updated Session banana");
    const target = getExpectedWorktreePath(home, root, "banana");
    expect(read(target, "profile/user/Preferences")).toBe("dark\n");
    expect(read(target, "profile/user/Cookies")).toBe("cookie-jar\n");
    expect(read(target, "shared/.gitkeep")).toBe("");
    expect(read(target, "shared/Cookies")).toBe("shared cookies\n");
    expect(read(target, "bootstrap.sh")).toBe("#!/bin/sh\necho seeded\n");
  });

  it("fills only missing Seed material on Materialize and Spawn, preserving edits and dangling links", () => {
    const sandbox = makeTempDir("single-seedpaths-fill-missing");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      ".gitignore": "seed-data/\n",
      "apps/api/.env.local": "PORT=3000\n",
      "monke.yml": `seedPaths:
  - seed-data
apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`,
      "seed-data/edited": "source\n",
      "seed-data/original.txt": "source original\n",
      "seed-data/profile": "source profile\n"
    });

    runMonke({
      args: ["spawn", "banana"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "banana");
    const outsidePath = path.join(sandbox, "outside-profile");
    const targetPath = path.join(worktreeRoot, "seed-data/profile");
    rmSync(targetPath);
    symlinkSync(outsidePath, targetPath);
    write(worktreeRoot, "seed-data/edited", "Session-local edit\n");
    write(worktreeRoot, "seed-data/original.txt", "Session-local original\n");
    rmSync(path.join(repoRoot, "seed-data/original.txt"));
    write(repoRoot, "seed-data/new.txt", "new source material\n");

    runMonke({
      args: ["materialize"],
      binDirectory,
      cwd: worktreeRoot,
      monkeHome: home
    });

    expect(read(worktreeRoot, "seed-data/original.txt")).toBe("Session-local original\n");
    expect(read(worktreeRoot, "seed-data/new.txt")).toBe("new source material\n");
    expect(read(worktreeRoot, "seed-data/edited")).toBe("Session-local edit\n");
    expect(lstatSync(targetPath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(targetPath)).toBe(outsidePath);
    expect(existsSync(outsidePath)).toBe(false);
    runMonke({ args: ["spawn", "banana"], cwd: repoRoot, monkeHome: home });
    expect(read(worktreeRoot, "seed-data/edited")).toBe("Session-local edit\n");
  });

  it("retries materialize preparation after a Seed copy error is repaired", () => {
    const sandbox = makeTempDir("single-seedpaths-copy-retry");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      ".gitignore": "seed-data/\n",
      "apps/api/.env.local": "PORT=3000\n",
      "monke.yml": `bootstrapCommand: printf x >> bootstrap-runs
seedPaths:
  - seed-data
apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`,
      "seed-data/fixture.txt": "fixture\n"
    });

    runMonke({
      args: ["spawn", "banana"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "banana");
    expect(read(worktreeRoot, "bootstrap-runs")).toBe("x");
    const completedGeneration = loadSessionState(home, repoRoot, "banana");
    saveSessionState(home, {
      ...completedGeneration,
      generation: { ...completedGeneration.generation, status: "incomplete" }
    });
    const protectedSourcePath = path.join(repoRoot, "seed-data/protected");
    write(repoRoot, "seed-data/protected/fixture.txt", "protected fixture\n");
    chmodSync(protectedSourcePath, 0o000);

    try {
      expect(() =>
        runMonke({
          args: ["materialize"],
          binDirectory,
          cwd: worktreeRoot,
          monkeHome: home
        })
      ).toThrow(/Worktree preparation failed/u);
    } finally {
      chmodSync(protectedSourcePath, 0o700);
    }

    expect(read(worktreeRoot, "bootstrap-runs")).toBe("x");
    const failedState = loadSessionState(home, repoRoot, "banana");
    expect(failedState.repos[0]).toMatchObject({
      failure: { phase: "worktree-preparation" },
      materializationStatus: "materialized",
      preparationStatus: "failed"
    });

    runMonke({
      args: ["materialize"],
      binDirectory,
      cwd: worktreeRoot,
      monkeHome: home
    });

    expect(read(worktreeRoot, "seed-data/protected/fixture.txt")).toBe("protected fixture\n");
    expect(read(worktreeRoot, "bootstrap-runs")).toBe("x");
  });

  it("setup reconciles dependency checkout paths separately in the Session and Source checkout", () => {
    const sandbox = makeTempDir("setup-source-checkout-only");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");
    createRepo(path.join(sandbox, "dep"), {
      "monke.yml": `apps:
  db:
    path: services/db
    envFile: .env.local
    mappings:
      - port: DEP_POSTGRES_PORT
        env: PORT
`,
      "services/db/.env.local": "PORT=5432\n"
    });

    const root = createRepo(path.join(sandbox, "root"), {
      "apps/api/.env.local": "DATABASE_URL=postgres://localhost:5432/app\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings: []
external:
  dep:
    path: ../dep
    pathEnv: DEP_DIR
    mappings:
      - port: DEP_POSTGRES_PORT
        app: api
        env: DATABASE_URL
`
    });

    runMonke({
      args: ["spawn", "banana"],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    const cwd = getExpectedWorktreePath(home, root, "banana");
    write(cwd, ".env", "DEP_DIR=../stale\n");
    runMonke({ args: ["setup"], binDirectory, cwd, monkeHome: home });
    expect(read(cwd, ".env")).toContain(
      `DEP_DIR=${path.relative(cwd, getExpectedWorktreePath(home, path.join(sandbox, "dep"), "banana"))}`
    );
    expect(existsSync(path.join(root, ".env"))).toBe(false);

    runMonke({ args: ["setup"], cwd: root, monkeHome: home });
    expect(read(root, ".env")).toBe("DEP_DIR=../dep\n");
    write(root, ".env", "KEEP_ME=1\nDEP_DIR=../old-location\n");
    runMonke({ args: ["setup"], cwd: root, monkeHome: home });
    expect(read(root, ".env")).toBe("KEEP_ME=1\nDEP_DIR=../dep\n");
  });

  it("seeds untracked env files and seedPaths from the source checkout for spawn --master", () => {
    const sandbox = makeTempDir("single-repo-main-untracked-seeds");
    const binDirectory = path.join(sandbox, "bin");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      ".gitignore": ".env\n.env.local\nseed-data/\nlocal-settings.txt\n",
      "apps/api/.env.local": "PORT=3000\n",
      "apps/api/index.js": "// api\n",
      "monke.yml": `seedPaths:
  - seed-data
  - tracked.txt
  - local-settings.txt
apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`,
      "seed-data/fixture.txt": "fixture\n",
      "tracked.txt": "committed\n"
    });

    git(repoRoot, ["switch", "-c", "feature"]);
    write(repoRoot, "monke.yml", "apps: {}\n");
    write(repoRoot, "local-settings.txt", "checkout settings\n");
    write(repoRoot, "tracked.txt", "dirty\n");

    runMonke({
      args: ["spawn", "fresh-seeds", "--master"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "fresh-seeds");
    const apiPort = assignedApiPort(home, repoRoot, "fresh-seeds");
    expect(read(worktreeRoot, "apps/api/.env.local")).toBe(`PORT=${apiPort}\n`);
    expect(read(worktreeRoot, ".env")).toBe(`API_PORT=${apiPort}\n`);
    expect(read(worktreeRoot, "seed-data/fixture.txt")).toBe("fixture\n");
    expect(read(worktreeRoot, "local-settings.txt")).toBe("checkout settings\n");
    expect(read(worktreeRoot, "tracked.txt")).toBe("committed\n");
    expect(read(repoRoot, "apps/api/.env.local")).toBe("PORT=3000\n");
  });

  it("seeds untracked env files from the source checkout on session-branch respawn", async () => {
    const sandbox = makeTempDir("single-repo-session-branch-seeds");
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      ".gitignore": ".env\n.env.local\nseed-data/\n",
      "apps/api/.env.local": "PORT=3000\n",
      "apps/api/index.js": "// api\n",
      "monke.yml": `seedPaths:
  - seed-data
apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`,
      "seed-data/fixture.txt": "fixture\n"
    });

    git(repoRoot, ["branch", "respawned"]);

    const runtime = createTestRuntime({
      cwd: repoRoot,
      env: { MONKE_HOME: home, PATH: process.env.PATH ?? "" },
      onStderr() {},
      onStdout() {}
    });

    await spawnSessionLocked({
      home,
      rootSourceRoot: repoRoot,
      runtime,
      session: "respawned",
      spawnOptions: { mode: "session-branch" }
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "respawned");
    const apiPort = assignedApiPort(home, repoRoot, "respawned");
    git(repoRoot, ["worktree", "remove", "--force", worktreeRoot]);

    await spawnSessionLocked({
      home,
      rootSourceRoot: repoRoot,
      runtime,
      session: "respawned",
      spawnOptions: { mode: "session-branch" }
    });

    expect(read(worktreeRoot, "apps/api/.env.local")).toBe(`PORT=${apiPort}\n`);
    expect(read(worktreeRoot, ".env")).toBe(`API_PORT=${apiPort}\n`);
    expect(read(worktreeRoot, "seed-data/fixture.txt")).toBe("fixture\n");
  });
});

function assignedApiPort(home: string, repoRoot: string, session: string) {
  return assignedPort(loadSessionState(home, repoRoot, session), repoRoot, "API_PORT");
}

function interruptDirtyCarryAfterWorktreeCreation(options: { configless?: boolean; name: string }) {
  const sandbox = makeTempDir(options.name);
  const binDirectory = path.join(sandbox, "bin");
  const home = path.join(sandbox, "home");

  const repoRoot = createRepo(path.join(sandbox, "root"), {
    ".gitignore": "ignored.local\n",
    ...(options.configless === true ? {} : { "monke.yml": "apps: {}\n" }),
    "README.md": "clean\n",
    "session-tracked.txt": "clean Session content\n"
  });

  write(repoRoot, "README.md", "dirty\n");
  write(repoRoot, "notes.txt", "untracked\n");
  const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "interrupted-carry");
  installGitShim(binDirectory, {
    afterCommand: {
      args: `worktree add ${worktreeRoot} interrupted-carry`,
      cwd: repoRoot,
      script: 'kill -KILL "$PPID"'
    }
  });

  const interrupted = runMonkeCapturingFailure({
    args: ["spawn", "interrupted-carry"],
    binDirectory,
    cwd: repoRoot,
    monkeHome: home
  });

  expect(interrupted.error).not.toBeNull();
  expect(loadSessionState(home, repoRoot, "interrupted-carry").repos[0]).toMatchObject({
    dirtyCarryStatus: "pending",
    preparationStatus: "pending"
  });

  return { home, repoRoot, worktreeRoot };
}

function interruptDirtyCarryAfterPartialUntrackedCopy(name: string) {
  const sandbox = makeTempDir(name);
  const binDirectory = path.join(sandbox, "bin");
  const home = path.join(sandbox, "home");

  const repoRoot = createRepo(path.join(sandbox, "root"), {
    "monke.yml": "apps: {}\n",
    "README.md": "clean\n"
  });

  write(repoRoot, "README.md", "dirty\n");
  write(repoRoot, "a-first.txt", "first\n");
  write(repoRoot, "z-last.txt", "last\n");
  const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "interrupted-carry");
  installGitShim(binDirectory, {
    afterCommand: {
      args: "apply --3way",
      cwd: worktreeRoot,
      script: `rm "${path.join(repoRoot, "z-last.txt")}"`
    }
  });

  const interrupted = runMonkeCapturingFailure({
    args: ["spawn", "interrupted-carry"],
    binDirectory,
    cwd: repoRoot,
    monkeHome: home
  });

  expect(interrupted.error).not.toBeNull();
  expect(read(worktreeRoot, "a-first.txt")).toBe("first\n");
  expect(existsSync(path.join(worktreeRoot, "z-last.txt"))).toBe(false);
  write(repoRoot, "z-last.txt", "last\n");

  return { home, repoRoot, worktreeRoot };
}

function createLocalConfigRepo(prefix: string, gitignore: string) {
  const sandbox = makeTempDir(prefix);

  const repoRoot = createRepo(path.join(sandbox, "root"), {
    ".gitignore": gitignore,
    "apps/api/.env.local": "PORT=3000\n"
  });

  const config = `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`;

  write(repoRoot, "monke.yml", config);

  return {
    binDirectory: path.join(sandbox, "bin"),
    config,
    home: path.join(sandbox, "home"),
    repoRoot
  };
}
