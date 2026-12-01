import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { createRuntime } from "../src/runtime.ts";
import { inspectWorktreeContainers } from "../src/worktree-containers.ts";
import {
  ageWorktree,
  createRepo,
  git,
  makeTempDir,
  runMonke,
  runMonkeCapturingFailure
} from "./helpers.ts";

interface StubDockerConfig {
  /** Lines emitted by `docker ps -a`: `<id>\t<project>\t<workingDir>` */
  containers: { id: string; project: string; workingDir: string }[];
  dirtyOnStop?: { content: string; filePath: string };
  failPs?: { exitCode: number; stderr: string };
  failRmIds?: Record<string, { exitCode: number; stderr: string }>;
  failStopIds?: Record<string, { exitCode: number; stderr: string }>;
}

function installDockerStub(binDir: string, logFile: string, config: StubDockerConfig) {
  mkdirSync(binDir, { recursive: true });
  const configPath = path.join(binDir, "docker-stub-config.json");
  writeFileSync(configPath, JSON.stringify(config));

  const scriptPath = path.join(binDir, "docker");
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const cfg = JSON.parse(readFileSync(${JSON.stringify(configPath)}, "utf8"));
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, args.join(" ") + "\\n");

if (args[0] === "ps") {
  if (cfg.failPs) {
    process.stderr.write(cfg.failPs.stderr + "\\n");
    process.exit(cfg.failPs.exitCode);
  }
  for (const c of cfg.containers) {
    process.stdout.write(c.id + "\\t" + c.project + "\\t" + c.workingDir + "\\n");
  }
  process.exit(0);
}

if (args[0] === "stop") {
  const id = args[args.length - 1];
  if (cfg.dirtyOnStop) {
    writeFileSync(cfg.dirtyOnStop.filePath, cfg.dirtyOnStop.content);
  }
  const fail = cfg.failStopIds?.[id];
  if (fail) {
    process.stderr.write(fail.stderr + "\\n");
    process.exit(fail.exitCode);
  }
  process.exit(0);
}

if (args[0] === "rm") {
  const id = args[args.length - 1];
  const fail = cfg.failRmIds?.[id];
  if (fail) {
    process.stderr.write(fail.stderr + "\\n");
    process.exit(fail.exitCode);
  }
  process.exit(0);
}

process.exit(0);
`
  );
  chmodSync(scriptPath, 0o755);
}

function readDockerLog(logFile: string): string[] {
  return existsSync(logFile)
    ? readFileSync(logFile, "utf-8")
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
    : [];
}

describe("worktree container cleanup", () => {
  it("stops and removes only Compose containers inside a live Ordinary worktree, never touching outside containers or networks", () => {
    const sandbox = makeTempDir("containers-ordinary-live");
    const home = path.join(sandbox, "home");
    const binDirectory = path.join(sandbox, "bin");
    const logFile = path.join(sandbox, "docker.log");
    const root = createRepo(path.join(sandbox, "root"), { "README.md": "base\n" });
    const ordinaryPath = path.join(sandbox, "t3", "exp-1");
    git(root, ["worktree", "add", "-b", "feature/exp", ordinaryPath]);
    mkdirSync(path.join(ordinaryPath, "apps/api"), { recursive: true });

    installDockerStub(binDirectory, logFile, {
      containers: [
        { id: "cid-own", project: "exp-proj", workingDir: ordinaryPath },
        {
          id: "cid-nested",
          project: "shared-proj",
          workingDir: path.join(ordinaryPath, "apps/api")
        },
        { id: "cid-source", project: "shared-proj", workingDir: root }
      ]
    });

    const result = runMonke({
      args: ["chop", ordinaryPath],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    expect(existsSync(ordinaryPath)).toBeFalsy();
    expect(result.stderr).toContain("Compose project shared-proj also has containers outside");

    const calls = readDockerLog(logFile);
    expect(calls).toContain("stop -t 10 cid-own");
    expect(calls).toContain("rm cid-own");
    expect(calls).toContain("stop -t 10 cid-nested");
    expect(calls).toContain("rm cid-nested");
    expect(calls.some((line) => line.includes("cid-source"))).toBeFalsy();
    expect(calls.some((line) => line.startsWith("network "))).toBeFalsy();
    expect(calls.some((line) => line.startsWith("compose "))).toBeFalsy();
  });

  it("warns without deleting containers when pruning a stale Ordinary worktree registration", () => {
    const sandbox = makeTempDir("containers-ordinary-stale");
    const home = path.join(sandbox, "home");
    const binDirectory = path.join(sandbox, "bin");
    const logFile = path.join(sandbox, "docker.log");
    const root = createRepo(path.join(sandbox, "root"), { "README.md": "base\n" });
    const ordinaryPath = path.join(sandbox, "t3", "stale-1");
    git(root, ["worktree", "add", "-b", "feature/stale", ordinaryPath]);
    rmSync(ordinaryPath, { force: true, recursive: true });

    installDockerStub(binDirectory, logFile, {
      containers: [{ id: "cid-stale", project: "stale-proj", workingDir: ordinaryPath }]
    });

    const result = runMonke({
      args: ["chop", ordinaryPath],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    expect(result.stderr).toContain("is missing; leaving 1 Docker Compose container");
    expect(result.stderr).toContain("cid-stale (stale-proj)");

    const calls = readDockerLog(logFile);
    expect(calls.some((line) => line.startsWith("stop ") || line.startsWith("rm "))).toBeFalsy();
  });

  it("is a silent no-op when the docker binary is missing from PATH", () => {
    const sandbox = makeTempDir("containers-no-docker");
    const emptyBin = path.join(sandbox, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    let stderr = "";

    const runtime = createRuntime({
      cwd: sandbox,
      env: { ...process.env, PATH: emptyBin },
      writeStderr: (text) => {
        stderr += text;
      }
    });

    expect(inspectWorktreeContainers(runtime, sandbox)).toBeNull();
    expect(stderr).toBe("");
  });

  it("warns and proceeds with Ordinary chop when the Docker daemon is unreachable", () => {
    const sandbox = makeTempDir("containers-daemon-down");
    const home = path.join(sandbox, "home");
    const binDirectory = path.join(sandbox, "bin");
    const logFile = path.join(sandbox, "docker.log");
    const root = createRepo(path.join(sandbox, "root"), { "README.md": "base\n" });
    const ordinaryPath = path.join(sandbox, "t3", "daemon-down");
    git(root, ["worktree", "add", "-b", "feature/daemon-down", ordinaryPath]);

    installDockerStub(binDirectory, logFile, {
      containers: [],
      failPs: { exitCode: 1, stderr: "Cannot connect to the Docker daemon" }
    });

    const result = runMonke({
      args: ["chop", ordinaryPath],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    expect(existsSync(ordinaryPath)).toBeFalsy();
    expect(result.stderr).toContain("Could not inspect Docker containers");
  });

  it("fails chop before removing the worktree when stopping/removing fails, while treating No such container per ID as success", () => {
    const sandbox = makeTempDir("containers-rm-failure");
    const home = path.join(sandbox, "home");
    const binDirectory = path.join(sandbox, "bin");
    const logFile = path.join(sandbox, "docker.log");
    const root = createRepo(path.join(sandbox, "root"), { "README.md": "base\n" });
    const ordinaryPath = path.join(sandbox, "t3", "fail-rm");
    git(root, ["worktree", "add", "-b", "feature/fail-rm", ordinaryPath]);

    installDockerStub(binDirectory, logFile, {
      containers: [
        { id: "cid-gone", project: "p1", workingDir: ordinaryPath },
        { id: "cid-locked", project: "p1", workingDir: ordinaryPath }
      ],
      failRmIds: {
        "cid-gone": {
          exitCode: 1,
          stderr: "Error response from daemon: No such container: cid-gone"
        },
        "cid-locked": { exitCode: 1, stderr: "Error response from daemon: permission denied" }
      }
    });

    const failed = runMonkeCapturingFailure({
      args: ["chop", ordinaryPath],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    expect(failed.error?.message).toContain("Failed to remove Docker container cid-locked");
    expect(existsSync(ordinaryPath)).toBeTruthy();

    // Once only No such container remains, chop succeeds.
    installDockerStub(binDirectory, logFile, {
      containers: [{ id: "cid-gone", project: "p1", workingDir: ordinaryPath }],
      failRmIds: {
        "cid-gone": {
          exitCode: 1,
          stderr: "Error response from daemon: No such container: cid-gone"
        }
      },
      failStopIds: {
        "cid-gone": {
          exitCode: 1,
          stderr: "Error response from daemon: No such container: cid-gone"
        }
      }
    });

    runMonke({
      args: ["chop", ordinaryPath],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    expect(existsSync(ordinaryPath)).toBeFalsy();
  });

  it("cleans leftover Compose containers during Session chop and revalidates before removing the worktree", () => {
    const sandbox = makeTempDir("containers-session-chop");
    const home = path.join(sandbox, "home");
    const binDirectory = path.join(sandbox, "bin");
    const logFile = path.join(sandbox, "docker.log");

    const root = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "apps: {}\n",
      "README.md": "base\n"
    });

    const adoptedPath = path.join(sandbox, "t3", "session-leftover");
    git(root, ["worktree", "add", "-b", "feature/session-leftover", adoptedPath]);
    runMonke({ args: ["materialize"], cwd: adoptedPath, monkeHome: home });

    // If stopping a bind-mounted container dirties the worktree, revalidateAll catches it before git worktree remove.
    installDockerStub(binDirectory, logFile, {
      containers: [{ id: "cid-extra", project: "adhoc-preview", workingDir: adoptedPath }],
      dirtyOnStop: {
        content: "flushed on shutdown\n",
        filePath: path.join(adoptedPath, "flushed.txt")
      }
    });

    const dirtied = runMonkeCapturingFailure({
      args: ["chop", "feature/session-leftover"],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    expect(dirtied.error?.message).toMatch(/changed|untracked|dirty/iu);
    expect(existsSync(adoptedPath)).toBeTruthy();
    expect(readDockerLog(logFile)).toContain("stop -t 10 cid-extra");

    // Clean the flushed file and retry without dirtying on stop: chop removes both container and worktree.
    rmSync(path.join(adoptedPath, "flushed.txt"));
    installDockerStub(binDirectory, logFile, {
      containers: [{ id: "cid-extra", project: "adhoc-preview", workingDir: adoptedPath }]
    });

    runMonke({
      args: ["chop", "feature/session-leftover"],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    expect(existsSync(adoptedPath)).toBeFalsy();
    expect(readDockerLog(logFile)).toContain("rm cid-extra");
  });

  it("stops live containers during mt cleanup --include-unowned --recover-with and warns on stale registrations", () => {
    const sandbox = makeTempDir("containers-cleanup-ordinary");
    const home = path.join(sandbox, "home");
    const binDirectory = path.join(sandbox, "bin");
    const logFile = path.join(sandbox, "docker.log");

    const root = createRepo(path.join(sandbox, "root"), { "README.md": "base\n" });
    git(root, ["remote", "add", "origin", "https://github.com/owner/root.git"]);
    const mainSha = git(root, ["rev-parse", "main"]);

    // Stub gh for offline cleanup eligibility verification against origin/main.
    mkdirSync(binDirectory, { recursive: true });
    const ghStub = path.join(binDirectory, "gh");
    writeFileSync(
      ghStub,
      `#!/usr/bin/env bun
const endpoint = process.argv[3] ?? "";
const value = endpoint.includes("/git/ref/heads/")
  ? { object: { sha: ${JSON.stringify(mainSha)} } }
  : endpoint.includes("/pulls?")
    ? [[]]
    : { default_branch: "main", full_name: "owner/root" };
process.stdout.write(JSON.stringify(value));
`
    );
    chmodSync(ghStub, 0o755);

    // Create a clean aged Ordinary worktree with no unmerged commits so cleanup treats it as eligible.
    const ordinaryPath = path.join(sandbox, "t3", "cleanup-live");
    git(root, ["worktree", "add", "-b", "feature/cleanup-live", ordinaryPath]);
    ageWorktree(ordinaryPath);

    const stalePath = path.join(sandbox, "t3", "cleanup-stale");
    git(root, ["worktree", "add", "-b", "feature/cleanup-stale", stalePath]);
    rmSync(stalePath, { force: true, recursive: true });

    installDockerStub(binDirectory, logFile, {
      containers: [
        { id: "cid-cleanup-live", project: "cleanup-live-proj", workingDir: ordinaryPath },
        { id: "cid-cleanup-stale", project: "cleanup-stale-proj", workingDir: stalePath }
      ]
    });

    const staleResult = runMonke({
      args: ["cleanup", "--include-unowned", stalePath],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    expect(staleResult.stderr).toContain("cid-cleanup-stale (cleanup-stale-proj)");
    expect(readDockerLog(logFile).some((line) => line.includes("cid-cleanup-stale"))).toBeFalsy();

    const liveResult = runMonke({
      args: ["cleanup", "--include-unowned", "--recover-with", "true", ordinaryPath],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    expect(existsSync(ordinaryPath)).toBeFalsy();
    expect(liveResult.stdout).toContain("Unowned (cleaned):");
    expect(readDockerLog(logFile)).toContain("stop -t 10 cid-cleanup-live");
    expect(readDockerLog(logFile)).toContain("rm cid-cleanup-live");
  });
});
