import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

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

function createPathWithoutDocker(sandbox: string) {
  const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const filtered: string[] = [];

  for (const [index, entry] of pathEntries.entries()) {
    if (!existsSync(path.join(entry, "docker"))) {
      filtered.push(entry);
      continue;
    }

    const mirrorDir = path.join(sandbox, `no-docker-bin-${index}`);
    mkdirSync(mirrorDir, { recursive: true });

    for (const name of readdirSync(entry)) {
      if (name === "docker") {
        continue;
      }

      symlinkSync(path.join(entry, name), path.join(mirrorDir, name));
    }

    filtered.push(mirrorDir);
  }

  return filtered.join(path.delimiter);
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

  it("warns without deleting containers whose recorded subdirectory was deleted inside a live worktree", () => {
    const sandbox = makeTempDir("containers-deleted-subdir");
    const home = path.join(sandbox, "home");
    const binDirectory = path.join(sandbox, "bin");
    const logFile = path.join(sandbox, "docker.log");
    const root = createRepo(path.join(sandbox, "root"), { "README.md": "base\n" });
    const ordinaryPath = path.join(sandbox, "t3", "deleted-subdir");
    git(root, ["worktree", "add", "-b", "feature/deleted-subdir", ordinaryPath]);
    const deletedSubdir = path.join(ordinaryPath, "removed-service");

    installDockerStub(binDirectory, logFile, {
      containers: [{ id: "cid-subdir", project: "subdir-proj", workingDir: deletedSubdir }]
    });

    const result = runMonke({
      args: ["chop", ordinaryPath],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    expect(existsSync(ordinaryPath)).toBeFalsy();
    expect(result.stderr).toContain("no longer exists (cid-subdir (subdir-proj))");
    expect(result.stderr).toContain("leaving it for explicit manual removal");

    const calls = readDockerLog(logFile);
    expect(calls.some((line) => line.startsWith("stop ") || line.startsWith("rm "))).toBeFalsy();
  });

  it("is a silent no-op when the docker binary is missing from PATH", () => {
    const sandbox = makeTempDir("containers-missing-cli");
    const home = path.join(sandbox, "home");
    const root = createRepo(path.join(sandbox, "root"), { "README.md": "base\n" });
    const ordinaryPath = path.join(sandbox, "t3", "plain-wt");
    git(root, ["worktree", "add", "-b", "feature/plain-wt", ordinaryPath]);
    const minimalBin = createPathWithoutDocker(sandbox);
    expect(Bun.which("docker", { PATH: minimalBin })).toBeNull();

    const result = runMonke({
      args: ["chop", ordinaryPath],
      cwd: root,
      monkeHome: home,
      replacePath: minimalBin
    });

    expect(existsSync(ordinaryPath)).toBeFalsy();
    expect(result.stderr.trim()).toBe(`Chopped Ordinary worktree ${ordinaryPath}`);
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

  it.each([
    { label: "without submodules", withSubmodule: false },
    { label: "with initialized submodules", withSubmodule: true }
  ])("rechecks Ordinary worktree cleanliness after docker stop ($label)", ({ withSubmodule }) => {
    const sandbox = makeTempDir("containers-ordinary-dirty-stop");
    const home = path.join(sandbox, "home");
    const binDirectory = path.join(sandbox, "bin");
    const logFile = path.join(sandbox, "docker.log");
    const root = createRepo(path.join(sandbox, "root"), { "README.md": "base\n" });

    if (withSubmodule) {
      const sub = createRepo(path.join(sandbox, "sub"), { "sub.txt": "sub\n" });
      git(root, ["-c", "protocol.file.allow=always", "submodule", "add", sub, "vendor/sub"]);
      git(root, ["commit", "-am", "add submodule"]);
    }

    const ordinaryPath = path.join(sandbox, "t3", "dirty-on-stop");
    git(root, ["worktree", "add", "-b", "feature/dirty-on-stop", ordinaryPath]);

    if (withSubmodule) {
      git(ordinaryPath, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"]);
    }

    const flushedPath = path.join(ordinaryPath, "flushed.txt");
    installDockerStub(binDirectory, logFile, {
      containers: [{ id: "cid-flush", project: "flush-proj", workingDir: ordinaryPath }],
      dirtyOnStop: { content: "flushed on shutdown\n", filePath: flushedPath }
    });

    const dirtied = runMonkeCapturingFailure({
      args: ["chop", ordinaryPath],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    expect(dirtied.error?.message).toContain("Cannot remove dirty worktree");
    expect(existsSync(flushedPath)).toBeTruthy();
    expect(readFileSync(flushedPath, "utf-8")).toBe("flushed on shutdown\n");

    rmSync(flushedPath);
    installDockerStub(binDirectory, logFile, {
      containers: []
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

    expect(dirtied.error?.message).toContain("Cannot remove dirty worktree");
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

  it("inspects Docker only once per multi-repo Session removal when the daemon is unreachable", () => {
    const sandbox = makeTempDir("containers-session-daemon-once");
    const home = path.join(sandbox, "home");
    const binDirectory = path.join(sandbox, "bin");
    const logFile = path.join(sandbox, "docker.log");

    createRepo(path.join(sandbox, "dep"), {
      "db/.env": "PORT=5432\n",
      "monke.yml": `apps:
  db:
    path: db
    envFile: .env
    mappings:
      - port: DEP_PORT
        env: PORT
`,
      "README.md": "dep\n"
    });

    const root = createRepo(path.join(sandbox, "root"), {
      "api/.env": "DATABASE_PORT=5432\n",
      "monke.yml": `apps:
  api:
    path: api
external:
  dep:
    path: ../dep
    pathEnv: DEP_DIR
    mappings:
      - port: DEP_PORT
        app: api
        env: DATABASE_PORT
`,
      "README.md": "root\n"
    });

    runMonke({ args: ["spawn", "feature/multi-daemon-down"], cwd: root, monkeHome: home });

    installDockerStub(binDirectory, logFile, {
      containers: [],
      failPs: { exitCode: 1, stderr: "Cannot connect to the Docker daemon" }
    });

    const chopped = runMonke({
      args: ["chop", "--force", "feature/multi-daemon-down"],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    const warnings = chopped.stderr
      .split("\n")
      .filter((line) => line.includes("Could not inspect Docker containers"));

    expect(warnings).toHaveLength(1);
    expect(readDockerLog(logFile).filter((line) => line.startsWith("ps "))).toHaveLength(1);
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
