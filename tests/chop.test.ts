import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { getExpectedWorktreePath } from "../src/git.ts";
import {
  getSessionStateFilePath,
  loadSessionState,
  saveSessionState
} from "../src/session-state-store.ts";
import {
  completeSessionState,
  createConfiguredRepo as createRepo,
  git,
  installGitShim,
  makeTempDir,
  materializedRepoState,
  runMonke,
  runMonkeCapturingFailure,
  write,
  writeExecutable
} from "./helpers.ts";

interface OrdinaryFixture {
  home: string;
  sandbox: string;
  sourceRoot: string;
  worktreePath: string;
}

type DirtyKind = "modified" | "staged" | "untracked";

function dirtyWorktree(worktreePath: string, dirtyKind: DirtyKind) {
  if (dirtyKind === "untracked") {
    write(worktreePath, "scratch.txt", "untracked\n");

    return;
  }

  write(worktreePath, "README.md", `${dirtyKind}\n`);

  if (dirtyKind === "staged") {
    git(worktreePath, ["add", "README.md"]);
  }
}

function addSubmodule(repoRoot: string, submoduleRoot: string) {
  git(repoRoot, [
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    submoduleRoot,
    "vendor/submodule"
  ]);
  git(repoRoot, ["commit", "-am", "add submodule"]);
}

function initializeSubmodules(worktreePath: string) {
  git(worktreePath, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"]);
}

function createOrdinaryFixture(
  prefix: string,
  options: {
    files?: Record<string, string>;
    worktreePath?: (fixture: Omit<OrdinaryFixture, "worktreePath">) => string;
  } = {}
) {
  const sandbox = makeTempDir(prefix);
  const home = path.join(sandbox, "home");

  const sourceRoot = createRepo(
    path.join(sandbox, "root"),
    options.files ?? { "README.md": "source\n" }
  );

  const base = { home, sandbox, sourceRoot };
  const worktreePath = options.worktreePath?.(base) ?? path.join(sandbox, "ordinary");
  git(sourceRoot, ["branch", "feature"]);
  git(sourceRoot, ["worktree", "add", worktreePath, "feature"]);

  return { ...base, worktreePath };
}

function createMultiRepoSessionFixture(prefix: string, session = "banana") {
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
  saveSessionState(
    home,
    completeSessionState({
      repos: [
        materializedRepoState({
          cleanupCommand: `printf "dep|%s|%s|%s\\n" "$PWD" "$DEP_RESOURCE" "$MONKE_SESSION" >> "${cleanupLog}"`,
          cleanupObligated: true,
          resourceValues: [{ env: "DEP_RESOURCE", value: `dep-${session}` }],
          sourceRoot: depRoot,
          worktreePath: depWorktree
        }),
        materializedRepoState({
          cleanupCommand: `printf "root|%s|%s|%s|%s\\n" "$PWD" "$ROOT_RESOURCE" "$ROOT_DYNAMIC" "$MONKE_SESSION" >> "${cleanupLog}"`,
          cleanupObligated: true,
          resourceCommandOutputs: [
            {
              name: "root-dynamic",
              outputs: [{ env: "ROOT_DYNAMIC", value: `dynamic-${session}` }]
            }
          ],
          resourceValues: [{ env: "ROOT_RESOURCE", value: `root-${session}` }],
          sourceRoot: root,
          worktreePath: rootWorktree
        })
      ],
      rootSourceRoot: root,
      session
    })
  );

  return {
    binDirectory,
    cleanupLog,
    depRoot,
    depWorktree,
    home,
    root,
    rootWorktree,
    sandbox,
    session,
    statePath: getSessionStateFilePath(home, root, session)
  };
}

function createFailingCleanupSessionFixture(prefix: string) {
  const sandbox = makeTempDir(prefix);
  const home = path.join(sandbox, "home");

  const root = createRepo(path.join(sandbox, "root"), {
    "README.md": "root\n"
  });

  runMonke({ args: ["spawn", "retry"], cwd: root, monkeHome: home });
  const worktree = getExpectedWorktreePath(home, root, "retry");
  const state = loadSessionState(home, root, "retry");
  saveSessionState(home, {
    ...state,
    generation: { number: 1, status: "complete" },
    repos: state.repos.map((repo) => ({
      ...repo,
      cleanupCommand: "exit 23",
      cleanupObligated: true,
      materializationStatus: "materialized"
    }))
  });

  return {
    home,
    sandbox,
    statePath: getSessionStateFilePath(home, root, "retry"),
    worktree
  };
}

function readWorktreeRemovals(gitLog: string) {
  return readFileSync(gitLog, "utf-8")
    .split("\n")
    .filter((line) => line.startsWith("worktree remove"));
}

describe("chop", () => {
  it("removes a prepared-only repo without running its Cleanup command", () => {
    const sandbox = makeTempDir("chop-prepared-only");
    const home = path.join(sandbox, "home");
    const cleanupMarker = path.join(sandbox, "cleanup-ran");

    const root = createRepo(path.join(sandbox, "root"), {
      "app/package.json": "{}\n",
      "monke.yml": `cleanupCommand: touch "${cleanupMarker}"
apps:
  api:
    path: app
    envFile: .env
    mappings:
      - port: API_PORT
        env: PORT
`
    });

    const spawn = runMonkeCapturingFailure({
      args: ["spawn", "prepared-only"],
      cwd: root,
      monkeHome: home
    });

    expect(spawn.error).not.toBeNull();
    expect(loadSessionState(home, root, "prepared-only").repos[0]?.cleanupObligated).toBe(false);

    runMonke({
      args: ["chop", "prepared-only", "--force"],
      cwd: root,
      monkeHome: home
    });

    expect(existsSync(cleanupMarker)).toBe(false);
    expect(existsSync(getExpectedWorktreePath(home, root, "prepared-only"))).toBe(false);
  });

  it("runs the Cleanup command of a repo that fails after its external-effect checkpoint", () => {
    const sandbox = makeTempDir("chop-failed-materialization-cleanup");
    const home = path.join(sandbox, "home");
    const cleanupMarker = path.join(sandbox, "cleanup-ran");

    const root = createRepo(path.join(sandbox, "root"), {
      "monke.yml": `bootstrapCommand: exit 9
cleanupCommand: touch "${cleanupMarker}"
apps: {}
`
    });

    const spawn = runMonkeCapturingFailure({
      args: ["spawn", "failed-materialization"],
      cwd: root,
      monkeHome: home
    });

    expect(spawn.error?.message).toContain(`Bootstrap command failed for ${root}: exit 9`);
    expect(loadSessionState(home, root, "failed-materialization").repos[0]?.cleanupObligated).toBe(
      true
    );

    runMonke({
      args: ["chop", "failed-materialization", "--force"],
      cwd: root,
      monkeHome: home
    });

    expect(existsSync(cleanupMarker)).toBe(true);
  });

  it("removes the current single-repo Session and preserves its branch", () => {
    const sandbox = makeTempDir("chop-current-session");
    const home = path.join(sandbox, "home");

    const root = createRepo(path.join(sandbox, "root"), {
      ".gitignore": "ignored/\n",
      "README.md": "source\n"
    });

    runMonke({ args: ["spawn", "banana"], cwd: root, monkeHome: home });
    const worktree = getExpectedWorktreePath(home, root, "banana");

    write(worktree, "ignored/artifact.txt", "generated\n");

    const result = runMonke({
      args: ["chop"],
      cwd: worktree,
      monkeHome: home
    });

    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(getSessionStateFilePath(home, root, "banana"))).toBe(false);
    expect(git(root, ["rev-parse", "--verify", "refs/heads/banana"])).not.toBe("");
    expect(result.stdout).toBe(`${root}\n`);
    expect(result.stderr).toContain("Chopped Session banana");
  });

  it("requires --force for modified files under the current Session and preserves its branch", () => {
    const sandbox = makeTempDir("chop-dirty-session");
    const home = path.join(sandbox, "home");

    const root = createRepo(path.join(sandbox, "root"), {
      "README.md": "source\n"
    });

    runMonke({ args: ["spawn", "banana"], cwd: root, monkeHome: home });
    const worktree = getExpectedWorktreePath(home, root, "banana");
    dirtyWorktree(worktree, "modified");

    expect(() => {
      runMonke({
        args: ["chop", "banana"],
        cwd: root,
        monkeHome: home
      });
    }).toThrow(/dirty worktree/u);

    expect(existsSync(worktree)).toBe(true);
    expect(existsSync(getSessionStateFilePath(home, root, "banana"))).toBe(true);
    runMonke({
      args: ["chop", "--force"],
      cwd: worktree,
      monkeHome: home
    });

    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(getSessionStateFilePath(home, root, "banana"))).toBe(false);
    expect(git(root, ["rev-parse", "--verify", "refs/heads/banana"])).not.toBe("");
  });

  it("prefers an explicit Ordinary target over the invoking Session", () => {
    const sandbox = makeTempDir("chop-explicit-ordinary");
    const home = path.join(sandbox, "home");

    const root = createRepo(path.join(sandbox, "root"), {
      "README.md": "source\n"
    });

    runMonke({ args: ["spawn", "alpha"], cwd: root, monkeHome: home });
    const sessionWorktree = getExpectedWorktreePath(home, root, "alpha");
    const ordinaryWorktree = path.join(sandbox, "ordinary");
    git(root, ["branch", "ordinary"]);
    git(root, ["worktree", "add", ordinaryWorktree, "ordinary"]);

    runMonke({
      args: ["chop", "ordinary"],
      cwd: sessionWorktree,
      monkeHome: home
    });

    expect(existsSync(sessionWorktree)).toBe(true);
    expect(existsSync(ordinaryWorktree)).toBe(false);
    expect(existsSync(getSessionStateFilePath(home, root, "alpha"))).toBe(true);
    expect(git(root, ["rev-parse", "--verify", "refs/heads/ordinary"])).not.toBe("");
  });

  it("prefers the Session name over a relocated branch even under --force", () => {
    const sandbox = makeTempDir("chop-session-unexpected-live-branch");
    const home = path.join(sandbox, "home");

    const root = createRepo(path.join(sandbox, "root"), {
      "README.md": "root\n"
    });

    runMonke({ args: ["spawn", "banana"], cwd: root, monkeHome: home });
    const worktree = getExpectedWorktreePath(home, root, "banana");
    const unexpected = path.join(sandbox, "unexpected");
    git(root, ["worktree", "move", worktree, unexpected]);

    expect(() => {
      runMonke({
        args: ["chop", "banana", "--force"],
        cwd: root,
        monkeHome: home
      });
    }).toThrow(/Cannot remove Session banana.*registered at unexpected path/su);

    expect(existsSync(unexpected)).toBe(true);
    expect(existsSync(getSessionStateFilePath(home, root, "banana"))).toBe(true);
  });

  it("removes the invoker last and finalizes Root first for dependency-invoked Session Chop", () => {
    const fixture = createMultiRepoSessionFixture("chop-session-dependency");
    const gitLog = installGitShim(fixture.binDirectory);
    const directivePath = path.join(fixture.sandbox, "directive");
    writeFileSync(directivePath, "", "utf-8");

    runMonke({
      args: ["chop"],
      binDirectory: fixture.binDirectory,
      cwd: fixture.depWorktree,
      extraEnv: {
        MONKE_SHELL_DIR_DIRECTIVE: directivePath
      },
      monkeHome: fixture.home
    });

    expect(existsSync(fixture.rootWorktree)).toBe(false);
    expect(existsSync(fixture.depWorktree)).toBe(false);
    expect(existsSync(fixture.statePath)).toBe(false);
    expect(readFileSync(directivePath, "utf-8")).toBe(fixture.depRoot);
    expect(readFileSync(fixture.cleanupLog, "utf-8")).toBe(
      `root|${fixture.rootWorktree}|root-${fixture.session}|dynamic-${fixture.session}|${fixture.session}\n` +
        `dep|${fixture.depWorktree}|dep-${fixture.session}|${fixture.session}\n`
    );
    const removals = readWorktreeRemovals(gitLog);
    expect(removals).toStrictEqual([
      `worktree remove ${fixture.rootWorktree}`,
      `worktree remove ${fixture.depWorktree}`
    ]);
  });

  it("promotes a recorded Session worktree path for a Dependency repo to its owning Session", () => {
    const fixture = createMultiRepoSessionFixture("chop-session-member-path");

    runMonke({
      args: ["chop", fixture.depWorktree],
      cwd: fixture.root,
      monkeHome: fixture.home
    });

    expect(existsSync(fixture.depWorktree)).toBe(false);
    expect(existsSync(fixture.rootWorktree)).toBe(false);
    expect(existsSync(fixture.statePath)).toBe(false);
    expect(
      git(fixture.depRoot, ["rev-parse", "--verify", `refs/heads/${fixture.session}`])
    ).not.toBe("");
    expect(git(fixture.root, ["rev-parse", "--verify", `refs/heads/${fixture.session}`])).not.toBe(
      ""
    );
  });

  it("rejects a managed Session-member path outside the current Root repo scope", () => {
    const sandbox = makeTempDir("chop-session-member-scope");
    const home = path.join(sandbox, "home");

    const firstRoot = createRepo(path.join(sandbox, "first-root"), {
      "README.md": "first\n"
    });

    const secondRoot = createRepo(path.join(sandbox, "second-root"), {
      "README.md": "second\n"
    });

    runMonke({ args: ["spawn", "first"], cwd: firstRoot, monkeHome: home });
    runMonke({ args: ["spawn", "second"], cwd: secondRoot, monkeHome: home });
    const firstWorktree = getExpectedWorktreePath(home, firstRoot, "first");
    const secondWorktree = getExpectedWorktreePath(home, secondRoot, "second");

    expect(() => {
      runMonke({
        args: ["chop", secondWorktree, "--force"],
        cwd: firstRoot,
        monkeHome: home
      });
    }).toThrow(/outside the current Root repo scope/u);

    expect(existsSync(firstWorktree)).toBe(true);
    expect(existsSync(secondWorktree)).toBe(true);
  });

  it("reports every participating-repo failure in Session preflight without mutation", () => {
    const fixture = createMultiRepoSessionFixture("chop-session-preflight");
    const gitLog = installGitShim(fixture.binDirectory);
    write(fixture.rootWorktree, "dirty.txt", "dirty\n");
    git(fixture.depRoot, [
      "worktree",
      "lock",
      "--reason",
      "dependency in use",
      fixture.depWorktree
    ]);

    let thrown: unknown;

    try {
      runMonke({
        args: ["chop", fixture.session],
        binDirectory: fixture.binDirectory,
        cwd: fixture.root,
        monkeHome: fixture.home
      });
    } catch (cause) {
      thrown = cause;
    }

    expect(thrown).toBeInstanceOf(Error);

    if (!(thrown instanceof Error)) {
      throw new TypeError("expected Session Chop to fail");
    }

    expect(thrown.message).toContain(fixture.depWorktree);
    expect(thrown.message).toContain("dependency in use");
    expect(thrown.message).toContain(fixture.rootWorktree);
    expect(thrown.message).toContain("dirty worktree");
    expect(existsSync(fixture.depWorktree)).toBe(true);
    expect(existsSync(fixture.rootWorktree)).toBe(true);
    expect(existsSync(fixture.statePath)).toBe(true);
    expect(existsSync(fixture.cleanupLog)).toBe(false);
    expect(readFileSync(gitLog, "utf-8")).not.toContain("worktree remove");

    expect(() => {
      runMonke({
        args: ["chop", fixture.session, "--force"],
        binDirectory: fixture.binDirectory,
        cwd: fixture.root,
        monkeHome: fixture.home
      });
    }).toThrow(/locked.*dependency in use/u);

    expect(existsSync(fixture.depWorktree)).toBe(true);
    expect(existsSync(fixture.rootWorktree)).toBe(true);
    expect(existsSync(fixture.statePath)).toBe(true);
    expect(readFileSync(gitLog, "utf-8")).not.toContain("worktree remove");
  });

  it("discards dirty files across a multi-repo Session with --force", () => {
    const fixture = createMultiRepoSessionFixture("chop-force-multi-session");
    write(fixture.depWorktree, "README.md", "modified dependency\n");
    git(fixture.depWorktree, ["add", "README.md"]);
    write(fixture.rootWorktree, "scratch.txt", "untracked\n");

    runMonke({
      args: ["chop", fixture.session, "--force"],
      cwd: fixture.root,
      monkeHome: fixture.home
    });

    expect(existsSync(fixture.depWorktree)).toBe(false);
    expect(existsSync(fixture.rootWorktree)).toBe(false);
    expect(existsSync(fixture.statePath)).toBe(false);
    expect(
      git(fixture.depRoot, ["rev-parse", "--verify", `refs/heads/${fixture.session}`])
    ).not.toBe("");
    expect(git(fixture.root, ["rev-parse", "--verify", `refs/heads/${fixture.session}`])).not.toBe(
      ""
    );
  });

  it("preserves a stale Session member's staged work before any teardown", () => {
    const fixture = createMultiRepoSessionFixture("chop-stale-session-staged");
    const admin = git(fixture.depWorktree, ["rev-parse", "--absolute-git-dir"]);
    dirtyWorktree(fixture.depWorktree, "staged");
    rmSync(fixture.depWorktree, { recursive: true });

    expect(() => {
      runMonke({
        args: ["chop", fixture.session, "--cleanup-from-source"],
        cwd: fixture.root,
        monkeHome: fixture.home
      });
    }).toThrow(/staged changes/u);

    expect(git(fixture.depRoot, [`--git-dir=${admin}`, "show", ":README.md"])).toBe("staged");
    expect(existsSync(fixture.cleanupLog)).toBe(false);
    expect(existsSync(fixture.rootWorktree)).toBe(true);
    expect(existsSync(fixture.statePath)).toBe(true);
  });

  it("rejects a locked stale Session registration even with --force", () => {
    const sandbox = makeTempDir("chop-stale-session-locked");
    const home = path.join(sandbox, "home");

    const root = createRepo(path.join(sandbox, "root"), {
      "README.md": "root\n"
    });

    runMonke({ args: ["spawn", "banana"], cwd: root, monkeHome: home });
    const worktree = getExpectedWorktreePath(home, root, "banana");
    git(root, ["worktree", "lock", "--reason", "still reserved", worktree]);
    rmSync(worktree, { recursive: true });

    expect(() => {
      runMonke({
        args: ["chop", "banana", "--force"],
        cwd: root,
        monkeHome: home
      });
    }).toThrow(/locked.*still reserved/u);

    expect(git(root, ["worktree", "list", "--porcelain"])).toContain(worktree);
    expect(existsSync(getSessionStateFilePath(home, root, "banana"))).toBe(true);

    git(root, ["worktree", "unlock", worktree]);
    runMonke({
      args: ["chop", "banana"],
      cwd: root,
      monkeHome: home
    });

    expect(git(root, ["worktree", "list", "--porcelain"])).not.toContain(worktree);
    expect(existsSync(getSessionStateFilePath(home, root, "banana"))).toBe(false);
    expect(git(root, ["rev-parse", "--verify", "refs/heads/banana"])).not.toBe("");
  });

  it("retains a worktree that reappears during cleanup in source recovery", () => {
    const sandbox = makeTempDir("chop-reappeared-session");
    const home = path.join(sandbox, "home");

    const root = createRepo(path.join(sandbox, "root"), {
      "monke.yml": `bootstrapCommand: "true"
cleanupCommand: git worktree add "$MONKE_WORKTREE_PATH" "$MONKE_SESSION"
apps: {}
`
    });

    runMonke({ args: ["spawn", "banana"], cwd: root, monkeHome: home });
    const worktree = getExpectedWorktreePath(home, root, "banana");
    git(root, ["worktree", "remove", worktree]);

    expect(() => {
      runMonke({
        args: ["chop", "banana", "--cleanup-from-source"],
        cwd: root,
        monkeHome: home
      });
    }).toThrow(/Session worktree reappeared after preflight/u);

    expect(existsSync(worktree)).toBe(true);
    expect(existsSync(getSessionStateFilePath(home, root, "banana"))).toBe(true);
  });

  it.each(["reappeared", "branch"] as const)(
    "does not run cleanup in a dependency %s by the root command",
    (change) => {
      const fixture = createMultiRepoSessionFixture(`chop-cleanup-${change}`);
      const state = loadSessionState(fixture.home, fixture.root, fixture.session);

      const command =
        change === "reappeared"
          ? `git -C "${fixture.depRoot}" worktree add "${fixture.depWorktree}" "$MONKE_SESSION"`
          : `git -C "${fixture.depWorktree}" switch -c raced`;

      saveSessionState(fixture.home, {
        ...state,
        repos: state.repos.map((repo) =>
          repo.sourceRoot === fixture.root ? { ...repo, cleanupCommand: command } : repo
        )
      });

      if (change === "reappeared") {
        git(fixture.depRoot, ["worktree", "remove", fixture.depWorktree]);
      }

      expect(() => {
        runMonke({
          args: ["chop", fixture.session, "--cleanup-from-source"],
          cwd: fixture.root,
          monkeHome: fixture.home
        });
      }).toThrow(
        change === "reappeared"
          ? /Session worktree reappeared after preflight/u
          : /Session worktree HEAD changed/u
      );

      expect(existsSync(fixture.cleanupLog)).toBe(false);
      expect(existsSync(fixture.depWorktree)).toBe(true);
      expect(existsSync(fixture.rootWorktree)).toBe(true);
      expect(existsSync(fixture.statePath)).toBe(true);
    }
  );

  it("blocks Session removal on a just-in-time modified race and retains all Session worktrees", () => {
    const fixture = createMultiRepoSessionFixture("chop-session-modified-race");
    const targetFile = path.join(fixture.rootWorktree, "README.md");

    const gitLog = installGitShim(fixture.binDirectory, {
      afterCommand: {
        args: "submodule status --recursive",
        occurrence: 2,
        script: `printf 'raced\\n' > ${JSON.stringify(targetFile)}`
      }
    });

    expect(() => {
      runMonke({
        args: ["chop", fixture.session],
        binDirectory: fixture.binDirectory,
        cwd: fixture.root,
        monkeHome: fixture.home
      });
    }).toThrow(/dirty worktree/u);

    expect(existsSync(fixture.depWorktree)).toBe(true);
    expect(existsSync(fixture.rootWorktree)).toBe(true);
    expect(existsSync(fixture.statePath)).toBe(true);
    expect(existsSync(fixture.cleanupLog)).toBe(false);
    const removals = readWorktreeRemovals(gitLog);
    expect(removals).toStrictEqual([]);
  });

  it.each(["branch", "lock", "registration", "repository"] as const)(
    "still detects a just-in-time %s race before Session cleanup with --force",
    (raceKind) => {
      const fixture = createMultiRepoSessionFixture(`chop-session-${raceKind}-race`);
      const movedPath = path.join(fixture.sandbox, "moved-root-worktree");
      const replacedPath = path.join(fixture.sandbox, "replaced-root-worktree");

      const scripts = {
        branch: `"$MONKE_TEST_REAL_GIT" -C ${JSON.stringify(fixture.rootWorktree)} switch -c raced >/dev/null`,
        lock: `"$MONKE_TEST_REAL_GIT" -C ${JSON.stringify(fixture.root)} worktree lock --reason race ${JSON.stringify(fixture.rootWorktree)}`,
        registration: `"$MONKE_TEST_REAL_GIT" -C ${JSON.stringify(fixture.root)} worktree move ${JSON.stringify(fixture.rootWorktree)} ${JSON.stringify(movedPath)}`,
        repository: `mv ${JSON.stringify(fixture.rootWorktree)} ${JSON.stringify(replacedPath)}; mkdir ${JSON.stringify(fixture.rootWorktree)}; "$MONKE_TEST_REAL_GIT" -C ${JSON.stringify(fixture.rootWorktree)} init -b unrelated >/dev/null`
      };

      const expectedFailures = {
        branch: /Session worktree HEAD changed from banana to raced/u,
        lock: /locked.*race/u,
        registration: /Session worktree is missing/u,
        repository: /Cannot verify registered worktree/u
      };

      const gitLog = installGitShim(fixture.binDirectory, {
        afterCommand: {
          args: "rev-parse --symbolic-full-name HEAD",
          cwd: fixture.rootWorktree,
          script: scripts[raceKind]
        }
      });

      expect(() => {
        runMonke({
          args: ["chop", fixture.session, "--force"],
          binDirectory: fixture.binDirectory,
          cwd: fixture.root,
          monkeHome: fixture.home
        });
      }).toThrow(expectedFailures[raceKind]);

      expect(existsSync(fixture.statePath)).toBe(true);
      const removals = readWorktreeRemovals(gitLog);
      expect(existsSync(fixture.depWorktree)).toBe(true);
      expect(existsSync(fixture.cleanupLog)).toBe(false);
      expect(removals).toStrictEqual([]);
    }
  );

  it("preserves earlier removals and the Session retry handle after a Git removal failure", () => {
    const fixture = createMultiRepoSessionFixture("chop-session-removal-failure");

    const gitLog = installGitShim(fixture.binDirectory, {
      failCommand: {
        args: `worktree remove ${fixture.rootWorktree}`,
        message: "injected removal failure"
      }
    });

    expect(() => {
      runMonke({
        args: ["chop", fixture.session],
        binDirectory: fixture.binDirectory,
        cwd: fixture.root,
        monkeHome: fixture.home
      });
    }).toThrow(/injected removal failure/u);

    expect(existsSync(fixture.depWorktree)).toBe(false);
    expect(existsSync(fixture.rootWorktree)).toBe(true);
    expect(existsSync(fixture.statePath)).toBe(true);
    expect(existsSync(fixture.cleanupLog)).toBe(true);
    const removals = readWorktreeRemovals(gitLog);
    expect(removals).toStrictEqual([
      `worktree remove ${fixture.depWorktree}`,
      `worktree remove ${fixture.rootWorktree}`
    ]);

    runMonke({
      args: ["chop", fixture.session, "--cleanup-from-source"],
      cwd: fixture.root,
      monkeHome: fixture.home
    });
    expect(existsSync(fixture.rootWorktree)).toBe(false);
    expect(existsSync(fixture.statePath)).toBe(false);
  });

  it.each(["detached", "branch mismatch"] as const)(
    "removes a clean Session with a %s and warns",
    (mismatchKind) => {
      const fixture = createMultiRepoSessionFixture(
        `chop-session-${mismatchKind.replace(" ", "-")}`
      );

      if (mismatchKind === "detached") {
        git(fixture.rootWorktree, ["checkout", "--detach"]);
      } else {
        git(fixture.rootWorktree, ["switch", "-c", "unexpected"]);
      }

      const result = runMonke({
        args: ["chop", fixture.session],
        cwd: fixture.root,
        monkeHome: fixture.home
      });

      expect(result.stderr).toContain(
        mismatchKind === "detached"
          ? `Session banana worktree ${fixture.rootWorktree} is detached; removing it anyway`
          : `Session banana worktree ${fixture.rootWorktree} is on branch unexpected instead of banana; removing it anyway`
      );
      expect(existsSync(fixture.depWorktree)).toBe(false);
      expect(existsSync(fixture.rootWorktree)).toBe(false);
      expect(existsSync(fixture.statePath)).toBe(false);
    }
  );

  it("removes the current Session after its worktree switches branches and warns", () => {
    const sandbox = makeTempDir("chop-current-session-branch-mismatch");
    const home = path.join(sandbox, "home");

    const root = createRepo(path.join(sandbox, "root"), {
      "README.md": "root\n"
    });

    runMonke({ args: ["spawn", "banana"], cwd: root, monkeHome: home });
    const worktree = getExpectedWorktreePath(home, root, "banana");
    git(worktree, ["switch", "-c", "unexpected"]);

    const result = runMonke({
      args: ["chop"],
      cwd: worktree,
      monkeHome: home
    });

    expect(result.stderr).toContain(
      `Session banana worktree ${worktree} is on branch unexpected instead of banana; removing it anyway`
    );
    expect(result.stdout).toBe(`${root}\n`);
    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(getSessionStateFilePath(home, root, "banana"))).toBe(false);
    expect(git(root, ["rev-parse", "--verify", "refs/heads/unexpected"])).not.toBe("");
  });

  it("uses only recorded repos and saved Cleanup commands for a partial Session", () => {
    const sandbox = makeTempDir("chop-partial-session");
    const home = path.join(sandbox, "home");
    const cleanupLog = path.join(sandbox, "current-config-cleanup.log");

    const depRoot = createRepo(path.join(sandbox, "dep"), {
      "monke.yml": `cleanupCommand: 'touch "${cleanupLog}"'
apps: {}
`
    });

    const unrecordedRoot = createRepo(path.join(sandbox, "unrecorded"), {
      "README.md": "unrecorded\n"
    });

    const root = createRepo(path.join(sandbox, "root"), {
      "monke.yml": `apps: {}
external:
  unrecorded:
    path: ../unrecorded
    pathEnv: UNRECORDED_DIR
    mappings:
      - port: UNRECORDED_PORT
        app: missing
        env: PORT
`
    });

    const worktree = getExpectedWorktreePath(home, depRoot, "partial");
    git(depRoot, ["branch", "partial"]);
    git(depRoot, ["worktree", "add", worktree, "partial"]);
    saveSessionState(home, {
      generation: { number: 1, status: "incomplete" },
      repos: [
        {
          assignedPorts: [],

          cleanupObligated: true,

          materializationStatus: "materialized",

          preparationStatus: "prepared",
          sourceRoot: depRoot,
          worktreePath: worktree
        },
        {
          assignedPorts: [],
          cleanupObligated: false,
          failure: {
            message: "Root repo Worktree preparation was interrupted",
            phase: "worktree-preparation"
          },
          materializationStatus: "failed",
          preparationStatus: "failed",
          sourceRoot: root,
          worktreePath: getExpectedWorktreePath(home, root, "partial")
        }
      ],
      rootSourceRoot: root,
      session: "partial",
      version: 3
    });

    runMonke({
      args: ["chop", "partial"],
      cwd: root,
      monkeHome: home
    });

    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(getExpectedWorktreePath(home, unrecordedRoot, "partial"))).toBe(false);
    expect(existsSync(cleanupLog)).toBe(false);
    expect(existsSync(getSessionStateFilePath(home, root, "partial"))).toBe(false);
  });

  it("retains worktrees and state after failed Session cleanup for an isolated explicit retry", () => {
    const sandbox = makeTempDir("chop-finalization-retry");
    const home = path.join(sandbox, "home");

    const root = createRepo(path.join(sandbox, "root"), {
      "README.md": "root\n"
    });

    const worktree = getExpectedWorktreePath(home, root, "retry");
    const attempts = path.join(sandbox, "attempts.log");
    const allow = path.join(sandbox, "allow-cleanup");
    git(root, ["branch", "retry"]);
    git(root, ["worktree", "add", worktree, "retry"]);
    saveSessionState(home, {
      generation: { number: 1, status: "complete" },
      repos: [
        {
          assignedPorts: [],

          cleanupCommand: `printf "retry\\n" >> "${attempts}"; test -f "${allow}"`,

          cleanupObligated: true,

          materializationStatus: "materialized",
          preparationStatus: "prepared",
          sourceRoot: root,
          worktreePath: worktree
        }
      ],
      rootSourceRoot: root,
      session: "retry",
      version: 3
    });
    const otherStatePath = getSessionStateFilePath(home, root, "other");
    const otherCleanup = path.join(sandbox, "other-cleanup");
    saveSessionState(home, {
      generation: { number: 1, status: "complete" },
      repos: [
        {
          assignedPorts: [],

          cleanupCommand: `touch "${otherCleanup}"`,

          cleanupObligated: true,

          materializationStatus: "materialized",
          preparationStatus: "prepared",
          sourceRoot: root,
          worktreePath: getExpectedWorktreePath(home, root, "other")
        }
      ],
      rootSourceRoot: root,
      session: "other",
      version: 3
    });

    expect(() => {
      runMonke({
        args: ["chop", "retry"],
        cwd: root,
        monkeHome: home
      });
    }).toThrow(/Cleanup command failed/u);
    expect(existsSync(worktree)).toBe(true);
    expect(existsSync(getSessionStateFilePath(home, root, "retry"))).toBe(true);
    expect(existsSync(otherStatePath)).toBe(true);
    expect(existsSync(otherCleanup)).toBe(false);

    writeFileSync(allow, "", "utf-8");
    runMonke({
      args: ["chop", "retry"],
      cwd: root,
      monkeHome: home
    });

    expect(readFileSync(attempts, "utf-8")).toBe("retry\nretry\n");
    expect(existsSync(getSessionStateFilePath(home, root, "retry"))).toBe(false);
    expect(existsSync(otherStatePath)).toBe(true);
    expect(existsSync(otherCleanup)).toBe(false);
    expect(() => {
      runMonke({
        args: ["chop", "retry"],
        cwd: root,
        monkeHome: home
      });
    }).toThrow(/target not found/u);
    expect(readFileSync(attempts, "utf-8")).toBe("retry\nretry\n");
  });

  it("restarts a Cleanup retry at the Root repo and keeps it fail-fast", () => {
    const fixture = createMultiRepoSessionFixture("chop-cleanup-restart");
    const attempts = path.join(fixture.sandbox, "attempts.log");
    const allow = path.join(fixture.sandbox, "allow-cleanup");
    const state = loadSessionState(fixture.home, fixture.root, fixture.session);
    saveSessionState(fixture.home, {
      ...state,
      repos: state.repos.map((repo) => ({
        ...repo,
        cleanupCommand:
          repo.sourceRoot === fixture.root
            ? `printf "root\\n" >> "${attempts}"; test -f "${allow}"`
            : `printf "dep\\n" >> "${attempts}"`
      }))
    });

    expect(() => {
      runMonke({
        args: ["chop", fixture.session],
        cwd: fixture.root,
        monkeHome: fixture.home
      });
    }).toThrow(/Resource release failed/u);
    expect(readFileSync(attempts, "utf-8")).toBe("root\n");
    expect(existsSync(fixture.depWorktree)).toBe(true);
    expect(existsSync(fixture.rootWorktree)).toBe(true);
    expect(existsSync(fixture.statePath)).toBe(true);

    writeFileSync(allow, "", "utf-8");
    runMonke({
      args: ["chop", fixture.session],
      cwd: fixture.root,
      monkeHome: fixture.home
    });

    expect(readFileSync(attempts, "utf-8")).toBe("root\nroot\ndep\n");
    expect(existsSync(fixture.statePath)).toBe(false);
  });

  it("retries retained Session finalization from a dependency Source checkout", () => {
    const fixture = createMultiRepoSessionFixture("chop-dependency-source-retry");
    const attempts = path.join(fixture.sandbox, "attempts.log");
    const allow = path.join(fixture.sandbox, "allow-cleanup");
    const state = loadSessionState(fixture.home, fixture.root, fixture.session);
    saveSessionState(fixture.home, {
      ...state,
      repos: state.repos.map((repo) => ({
        ...repo,
        cleanupCommand:
          repo.sourceRoot === fixture.root
            ? `printf "root\\n" >> "${attempts}"; test -f "${allow}"`
            : `printf "dep\\n" >> "${attempts}"`
      }))
    });

    expect(() => {
      runMonke({
        args: ["chop"],
        cwd: fixture.depWorktree,
        monkeHome: fixture.home
      });
    }).toThrow(/Resource release failed/u);

    expect(existsSync(fixture.depWorktree)).toBe(true);
    expect(existsSync(fixture.rootWorktree)).toBe(true);
    expect(existsSync(fixture.statePath)).toBe(true);
    expect(readFileSync(attempts, "utf-8")).toBe("root\n");

    git(fixture.depRoot, ["worktree", "remove", fixture.depWorktree]);
    git(fixture.root, ["worktree", "remove", fixture.rootWorktree]);
    writeFileSync(allow, "", "utf-8");
    runMonke({
      args: ["chop", fixture.session, "--cleanup-from-source"],
      cwd: fixture.depRoot,
      monkeHome: fixture.home
    });

    expect(readFileSync(attempts, "utf-8")).toBe("root\nroot\ndep\n");
    expect(existsSync(fixture.statePath)).toBe(false);
  });

  it("leaves the invoking worktree and shell location intact after Cleanup failure", () => {
    const fixture = createFailingCleanupSessionFixture("chop-cleanup-failure-shell");
    const directivePath = path.join(fixture.sandbox, "directive");
    writeFileSync(directivePath, "", "utf-8");

    expect(() => {
      runMonke({
        args: ["chop"],
        cwd: fixture.worktree,
        extraEnv: {
          MONKE_SHELL_DIR_DIRECTIVE: directivePath
        },
        monkeHome: fixture.home
      });
    }).toThrow(/Cleanup command failed/u);

    expect(existsSync(fixture.worktree)).toBe(true);
    expect(existsSync(fixture.statePath)).toBe(true);
    expect(readFileSync(directivePath, "utf-8")).toBe("");
  });

  it("does not request shell relocation after Cleanup command failure without an adapter", () => {
    const fixture = createFailingCleanupSessionFixture("chop-cleanup-failure-no-shell");

    const result = runMonkeCapturingFailure({
      args: ["chop"],
      cwd: fixture.worktree,
      monkeHome: fixture.home
    });

    expect(result.error?.message).toContain("Cleanup command failed");
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("removed worktree");
    expect(existsSync(fixture.statePath)).toBe(true);
  });

  it("rejects ownership recorded by another Session for explicit Session Chop", () => {
    const sandbox = makeTempDir("chop-cross-session-ownership");
    const home = path.join(sandbox, "home");

    const root = createRepo(path.join(sandbox, "root"), {
      "README.md": "root\n"
    });

    const worktree = getExpectedWorktreePath(home, root, "selected");
    git(root, ["branch", "selected"]);
    git(root, ["worktree", "add", worktree, "selected"]);
    saveSessionState(home, {
      generation: { number: 1, status: "complete" },
      repos: [
        {
          assignedPorts: [],
          cleanupObligated: false,
          materializationStatus: "materialized",
          preparationStatus: "prepared",
          sourceRoot: root,
          worktreePath: worktree
        }
      ],
      rootSourceRoot: root,
      session: "selected",
      version: 3
    });
    saveSessionState(home, {
      generation: { number: 1, status: "complete" },
      repos: [
        {
          assignedPorts: [],
          cleanupObligated: false,
          materializationStatus: "materialized",
          preparationStatus: "prepared",
          sourceRoot: root,
          worktreePath: worktree
        }
      ],
      rootSourceRoot: root,
      session: "conflicting",
      version: 3
    });

    expect(() => {
      runMonke({
        args: ["chop", "selected", "--force"],
        cwd: root,
        monkeHome: home
      });
    }).toThrow(/recorded by Session conflicting/u);
    expect(existsSync(worktree)).toBe(true);
    expect(existsSync(getSessionStateFilePath(home, root, "selected"))).toBe(true);
  });

  it("ignores unrelated corrupt Session state for explicit Session Chop", () => {
    const fixture = createMultiRepoSessionFixture("chop-unrelated-corrupt-session");
    const corruptStatePath = path.join(fixture.home, "sessions", "unrelated-corrupt.yml");
    write(fixture.home, "sessions/unrelated-corrupt.yml", "version: nope\n");

    runMonke({
      args: ["chop", fixture.session],
      cwd: fixture.root,
      monkeHome: fixture.home
    });

    expect(existsSync(fixture.depWorktree)).toBe(false);
    expect(existsSync(fixture.rootWorktree)).toBe(false);
    expect(existsSync(fixture.statePath)).toBe(false);
    expect(existsSync(corruptStatePath)).toBe(true);
  });

  it("rejects explicit Session Chop when corrupt state references its worktree", () => {
    const fixture = createMultiRepoSessionFixture("chop-relevant-corrupt-session");
    write(
      fixture.home,
      "sessions/relevant-corrupt.yml",
      `version: 3
session: conflicting
rootSourceRoot: ${JSON.stringify(fixture.root)}
repos:
  - assignedPorts: []
    sourceRoot: ${JSON.stringify(fixture.root)}
    worktreePath: ${JSON.stringify(fixture.rootWorktree)}
`
    );

    expect(() => {
      runMonke({
        args: ["chop", fixture.session, "--force"],
        cwd: fixture.root,
        monkeHome: fixture.home
      });
    }).toThrow(/relevant-corrupt\.yml/u);

    expect(existsSync(fixture.depWorktree)).toBe(true);
    expect(existsSync(fixture.rootWorktree)).toBe(true);
    expect(existsSync(fixture.statePath)).toBe(true);
  });

  it("validates the selected worktree state for explicit Session Chop from another Session", () => {
    const sandbox = makeTempDir("chop-selected-relevant-corrupt-session");
    const home = path.join(sandbox, "home");

    const root = createRepo(path.join(sandbox, "root"), {
      "README.md": "root\n"
    });

    runMonke({ args: ["spawn", "invoking"], cwd: root, monkeHome: home });
    runMonke({ args: ["spawn", "selected"], cwd: root, monkeHome: home });
    const invokingWorktree = getExpectedWorktreePath(home, root, "invoking");
    const selectedWorktree = getExpectedWorktreePath(home, root, "selected");
    const selectedStatePath = getSessionStateFilePath(home, root, "selected");
    write(
      home,
      "sessions/relevant-selected-corrupt.yml",
      `version: 3
session: conflicting
rootSourceRoot: ${JSON.stringify(root)}
repos:
  - assignedPorts: []
    sourceRoot: ${JSON.stringify(root)}
    worktreePath: ${JSON.stringify(selectedWorktree)}
`
    );

    expect(() => {
      runMonke({
        args: ["chop", "selected", "--force"],
        cwd: invokingWorktree,
        monkeHome: home
      });
    }).toThrow(/relevant-selected-corrupt\.yml/u);

    expect(existsSync(invokingWorktree)).toBe(true);
    expect(existsSync(selectedWorktree)).toBe(true);
    expect(existsSync(selectedStatePath)).toBe(true);

    rmSync(path.join(home, "sessions/relevant-selected-corrupt.yml"));
    runMonke({ args: ["chop", "selected"], cwd: invokingWorktree, monkeHome: home });
    expect(existsSync(invokingWorktree)).toBe(true);
    expect(existsSync(getSessionStateFilePath(home, root, "invoking"))).toBe(true);
    expect(existsSync(selectedWorktree)).toBe(false);
    expect(existsSync(selectedStatePath)).toBe(false);
  });

  it("validates corrupt state against every member of the current multi-repo Session", () => {
    const fixture = createMultiRepoSessionFixture("chop-current-relevant-corrupt-session");
    write(
      fixture.home,
      "sessions/relevant-dependency-corrupt.yml",
      `version: 3
session: conflicting
rootSourceRoot: ${JSON.stringify(fixture.root)}
repos:
  - assignedPorts: []
    sourceRoot: ${JSON.stringify(fixture.depRoot)}
    worktreePath: ${JSON.stringify(fixture.depWorktree)}
`
    );

    expect(() => {
      runMonke({
        args: ["chop", "--force"],
        cwd: fixture.rootWorktree,
        monkeHome: fixture.home
      });
    }).toThrow(/relevant-dependency-corrupt\.yml/u);

    expect(existsSync(fixture.depWorktree)).toBe(true);
    expect(existsSync(fixture.rootWorktree)).toBe(true);
    expect(existsSync(fixture.statePath)).toBe(true);
  });

  it("reuses saved-state-only Root-first cleanup for explicit source recovery", () => {
    const sandbox = makeTempDir("cleanup-targeted-finalization");
    const home = path.join(sandbox, "home");
    const cleanupLog = path.join(sandbox, "cleanup.log");

    const depRoot = createRepo(path.join(sandbox, "dep"), {
      "monke.yml": `cleanupCommand: 'printf "current-dep\\n" >> "${cleanupLog}"'
apps: {}
`
    });

    const root = createRepo(path.join(sandbox, "root"), {
      "monke.yml": `cleanupCommand: 'printf "current-root\\n" >> "${cleanupLog}"'
apps: {}
`
    });

    saveSessionState(home, {
      generation: { number: 1, status: "complete" },
      repos: [
        {
          assignedPorts: [],

          cleanupCommand: `printf "saved-dep\\n" >> "${cleanupLog}"`,

          cleanupObligated: true,

          materializationStatus: "materialized",
          preparationStatus: "prepared",
          sourceRoot: depRoot,
          worktreePath: getExpectedWorktreePath(home, depRoot, "dead")
        },
        {
          assignedPorts: [],

          cleanupCommand: `printf "saved-root\\n" >> "${cleanupLog}"`,

          cleanupObligated: true,

          materializationStatus: "materialized",
          preparationStatus: "prepared",
          sourceRoot: root,
          worktreePath: getExpectedWorktreePath(home, root, "dead")
        }
      ],
      rootSourceRoot: root,
      session: "dead",
      version: 3
    });

    runMonke({
      args: ["chop", "dead", "--cleanup-from-source"],
      cwd: root,
      monkeHome: home
    });

    expect(readFileSync(cleanupLog, "utf-8")).toBe("saved-root\nsaved-dep\n");
    expect(existsSync(getSessionStateFilePath(home, root, "dead"))).toBe(false);
  });

  it("removes the current clean Ordinary worktree and preserves its branch", () => {
    const fixture = createOrdinaryFixture("chop-current-ordinary");

    const result = runMonke({
      args: ["chop"],
      cwd: fixture.worktreePath,
      monkeHome: fixture.home
    });

    expect(existsSync(fixture.worktreePath)).toBe(false);
    expect(git(fixture.sourceRoot, ["rev-parse", "--verify", "refs/heads/feature"])).not.toBe("");
    expect(result.stdout).toBe(`${fixture.sourceRoot}\n`);
    expect(result.stderr).toContain(`Chopped Ordinary worktree ${fixture.worktreePath}`);
    expect(result.stderr).toContain(
      `Your shell is still in the removed worktree. Switch to ${fixture.sourceRoot}.`
    );
  });

  it("selects an Ordinary worktree through a canonical-equivalent path", () => {
    const fixture = createOrdinaryFixture("chop-ordinary-canonical-path");
    const aliasPath = path.join(fixture.sandbox, "ordinary-alias");
    symlinkSync(fixture.worktreePath, aliasPath, process.platform === "win32" ? "junction" : "dir");

    runMonke({
      args: ["chop", path.relative(fixture.sourceRoot, aliasPath)],
      cwd: fixture.sourceRoot,
      monkeHome: fixture.home
    });

    expect(existsSync(fixture.worktreePath)).toBe(false);
    expect(git(fixture.sourceRoot, ["rev-parse", "--verify", "refs/heads/feature"])).not.toBe("");
  });

  it.each(["branch", "relative path"] as const)(
    "rejects an Ordinary selector matching a branch and a second %s",
    (secondMatch) => {
      const fixture = createOrdinaryFixture("chop-ordinary-duplicate-branch");

      const duplicatePath =
        secondMatch === "branch"
          ? path.join(fixture.sandbox, "duplicate")
          : path.join(fixture.sourceRoot, "feature");

      const args =
        secondMatch === "branch"
          ? ["--force", duplicatePath, "feature"]
          : ["--detach", duplicatePath];

      git(fixture.sourceRoot, ["worktree", "add", ...args]);

      expect(() => {
        runMonke({
          args: ["chop", "feature", "--force"],
          cwd: fixture.sourceRoot,
          monkeHome: fixture.home
        });
      }).toThrow(/matches multiple registered worktrees/u);

      expect(existsSync(fixture.worktreePath)).toBe(true);
      expect(existsSync(duplicatePath)).toBe(true);
    }
  );

  it("does not let an unmaterialized branch mask a registered relative path", () => {
    const fixture = createOrdinaryFixture("chop-ordinary-branch-path");
    const nestedPath = path.join(fixture.sourceRoot, "orphan");
    git(fixture.sourceRoot, ["branch", "orphan"]);
    git(fixture.sourceRoot, ["worktree", "add", "--detach", nestedPath]);

    runMonke({
      args: ["chop", "orphan"],
      cwd: fixture.sourceRoot,
      monkeHome: fixture.home
    });

    expect(existsSync(nestedPath)).toBe(false);
    expect(existsSync(fixture.worktreePath)).toBe(true);
    expect(git(fixture.sourceRoot, ["rev-parse", "--verify", "refs/heads/orphan"])).not.toBe("");
  });

  it("rejects a locked Ordinary worktree before removal", () => {
    const fixture = createOrdinaryFixture("chop-locked");
    const binDirectory = path.join(fixture.sandbox, "bin");
    mkdirSync(binDirectory);
    const gitLogPath = installGitShim(binDirectory);
    git(fixture.sourceRoot, ["worktree", "lock", "--reason", "still in use", fixture.worktreePath]);

    expect(() => {
      runMonke({
        args: ["chop", "feature"],
        binDirectory,
        cwd: fixture.sourceRoot,
        monkeHome: fixture.home
      });
    }).toThrow(/locked.*still in use/u);

    expect(existsSync(fixture.worktreePath)).toBe(true);
    expect(readFileSync(gitLogPath, "utf-8")).not.toContain("worktree remove");
  });

  it("removes only an exact unlocked stale Ordinary registration", () => {
    const fixture = createOrdinaryFixture("chop-stale-ordinary");
    const otherWorktree = path.join(fixture.sandbox, "other");
    git(fixture.sourceRoot, ["branch", "other"]);
    git(fixture.sourceRoot, ["worktree", "add", otherWorktree, "other"]);
    const unrelatedStale = path.join(fixture.sandbox, "unrelated-stale");
    git(fixture.sourceRoot, ["worktree", "add", "--detach", unrelatedStale]);
    const aliasPath = path.join(fixture.sandbox, "ordinary-alias");
    symlinkSync(fixture.worktreePath, aliasPath, process.platform === "win32" ? "junction" : "dir");
    git(fixture.sourceRoot, [
      "worktree",
      "lock",
      "--reason",
      "still reserved",
      fixture.worktreePath
    ]);
    rmSync(unrelatedStale, { recursive: true });
    rmSync(fixture.worktreePath, { recursive: true });

    expect(() => {
      runMonke({
        args: ["chop", aliasPath],
        cwd: fixture.sourceRoot,
        monkeHome: fixture.home
      });
    }).toThrow(/target not found/u);

    expect(git(fixture.sourceRoot, ["worktree", "list", "--porcelain"])).toContain(
      fixture.worktreePath
    );

    expect(() => {
      runMonke({
        args: ["chop", fixture.worktreePath, "--force"],
        cwd: fixture.sourceRoot,
        monkeHome: fixture.home
      });
    }).toThrow(`Cannot remove locked worktree ${fixture.worktreePath}: still reserved`);

    expect(git(fixture.sourceRoot, ["worktree", "list", "--porcelain"])).toContain(
      fixture.worktreePath
    );

    git(fixture.sourceRoot, ["worktree", "unlock", fixture.worktreePath]);
    runMonke({
      args: ["chop", fixture.worktreePath],
      cwd: fixture.sourceRoot,
      monkeHome: fixture.home
    });

    const registrations = git(fixture.sourceRoot, ["worktree", "list", "--porcelain"]);
    expect(registrations).not.toContain(fixture.worktreePath);
    expect(registrations).toContain(otherWorktree);
    expect(registrations).toContain(unrelatedStale);
    expect(existsSync(otherWorktree)).toBe(true);
    expect(git(fixture.sourceRoot, ["rev-parse", "--verify", "refs/heads/feature"])).not.toBe("");
  });

  it("requires --force to discard staged work in a stale Ordinary registration", () => {
    const { home, sourceRoot, worktreePath } = createOrdinaryFixture("chop-stale-ordinary-staged");
    const admin = git(worktreePath, ["rev-parse", "--absolute-git-dir"]);
    dirtyWorktree(worktreePath, "staged");
    rmSync(worktreePath, { recursive: true });

    expect(() => {
      runMonke({ args: ["chop", worktreePath], cwd: sourceRoot, monkeHome: home });
    }).toThrow(/staged changes/u);
    expect(git(sourceRoot, [`--git-dir=${admin}`, "show", ":README.md"])).toBe("staged");

    runMonke({ args: ["chop", worktreePath, "--force"], cwd: sourceRoot, monkeHome: home });
    expect(git(sourceRoot, ["worktree", "list", "--porcelain"])).not.toContain(worktreePath);
  });

  it("revalidates an Ordinary worktree immediately before removal", () => {
    const fixture = createOrdinaryFixture("chop-ordinary-race");
    const binDirectory = path.join(fixture.sandbox, "bin");
    mkdirSync(binDirectory);

    const gitLog = installGitShim(binDirectory, {
      afterCommand: {
        args: "submodule status --recursive",
        cwd: fixture.worktreePath,
        script: `printf 'raced\\n' > ${JSON.stringify(path.join(fixture.worktreePath, "raced.txt"))}`
      }
    });

    expect(() => {
      runMonke({
        args: ["chop", "feature"],
        binDirectory,
        cwd: fixture.sourceRoot,
        monkeHome: fixture.home
      });
    }).toThrow(/dirty worktree/u);

    expect(existsSync(fixture.worktreePath)).toBe(true);
    expect(readFileSync(gitLog, "utf-8")).not.toContain("worktree remove");
  });

  it("detects an Ordinary branch race immediately before removal with --force", () => {
    const fixture = createOrdinaryFixture("chop-ordinary-branch-race");
    const binDirectory = path.join(fixture.sandbox, "bin");
    mkdirSync(binDirectory);

    const gitLog = installGitShim(binDirectory, {
      afterCommand: {
        args: "rev-parse --symbolic-full-name HEAD",
        cwd: fixture.worktreePath,
        script: `"$MONKE_TEST_REAL_GIT" -C ${JSON.stringify(fixture.worktreePath)} switch -c raced >/dev/null`
      }
    });

    expect(() => {
      runMonke({
        args: ["chop", "feature", "--force"],
        binDirectory,
        cwd: fixture.sourceRoot,
        monkeHome: fixture.home
      });
    }).toThrow(/HEAD changed from feature to raced/u);

    expect(existsSync(fixture.worktreePath)).toBe(true);
    expect(readFileSync(gitLog, "utf-8")).not.toContain("worktree remove");
  });

  it.each(["staged", "modified", "untracked"] as const)(
    "requires --force to discard an Ordinary worktree with %s files",
    (dirtyKind) => {
      const fixture = createOrdinaryFixture(`chop-dirty-${dirtyKind}`);
      dirtyWorktree(fixture.worktreePath, dirtyKind);

      expect(() => {
        runMonke({
          args: ["chop", "feature"],
          cwd: fixture.sourceRoot,
          monkeHome: fixture.home
        });
      }).toThrow(/dirty worktree/u);
      expect(existsSync(fixture.worktreePath)).toBe(true);

      runMonke({
        args: ["chop", "feature", "--force"],
        cwd: fixture.sourceRoot,
        monkeHome: fixture.home
      });

      expect(existsSync(fixture.worktreePath)).toBe(false);
      expect(git(fixture.sourceRoot, ["rev-parse", "--verify", "refs/heads/feature"])).not.toBe("");
    }
  );

  it("rejects a registered path replaced by a checkout from another repository", () => {
    const fixture = createOrdinaryFixture("chop-wrong-repo");
    const binDirectory = path.join(fixture.sandbox, "bin");
    mkdirSync(binDirectory);
    const gitLogPath = installGitShim(binDirectory);
    rmSync(fixture.worktreePath, { recursive: true });
    createRepo(fixture.worktreePath, {
      "README.md": "unrelated\n"
    });

    expect(() => {
      runMonke({
        args: ["chop", "feature", "--force"],
        binDirectory,
        cwd: fixture.sourceRoot,
        monkeHome: fixture.home
      });
    }).toThrow(/belongs to .* expected/u);

    expect(readFileSync(path.join(fixture.worktreePath, "README.md"), "utf-8")).toBe("unrelated\n");
    expect(readFileSync(gitLogPath, "utf-8")).not.toContain("worktree remove");
  });

  it.each([false, true])(
    "removes an initialized-submodule Ordinary worktree (force: %s)",
    (force) => {
      const sandbox = makeTempDir(`chop-submodule-${String(force)}`);
      const home = path.join(sandbox, "home");

      const submoduleRoot = createRepo(path.join(sandbox, "submodule"), {
        "README.md": "submodule\n"
      });

      const sourceRoot = createRepo(path.join(sandbox, "root"), {
        "README.md": "source\n"
      });

      addSubmodule(sourceRoot, submoduleRoot);
      const worktreePath = path.join(sandbox, "ordinary");
      git(sourceRoot, ["branch", "feature"]);
      git(sourceRoot, ["worktree", "add", worktreePath, "feature"]);
      initializeSubmodules(worktreePath);

      if (force) {
        write(worktreePath, "scratch.txt", "untracked\n");
      }

      runMonke({
        args: ["chop", "feature", ...(force ? ["--force"] : [])],
        cwd: sourceRoot,
        monkeHome: home
      });

      expect(existsSync(worktreePath)).toBe(false);
      expect(git(sourceRoot, ["rev-parse", "--verify", "refs/heads/feature"])).not.toBe("");
    }
  );

  it.each(["dirty", "all"])(
    "rejects dirty initialized submodules hidden by ignore=%s",
    (ignore) => {
      const sandbox = makeTempDir(`chop-submodule-ignore-${ignore}`);
      const home = path.join(sandbox, "home");

      const submoduleRoot = createRepo(path.join(sandbox, "submodule"), {
        "README.md": "submodule\n"
      });

      const sourceRoot = createRepo(path.join(sandbox, "root"), {
        "README.md": "source\n"
      });

      addSubmodule(sourceRoot, submoduleRoot);
      git(sourceRoot, ["config", "-f", ".gitmodules", "submodule.vendor/submodule.ignore", ignore]);
      git(sourceRoot, ["commit", "-am", `ignore ${ignore} submodule dirt`]);
      const worktreePath = path.join(sandbox, "ordinary");
      git(sourceRoot, ["branch", "feature"]);
      git(sourceRoot, ["worktree", "add", worktreePath, "feature"]);
      initializeSubmodules(worktreePath);
      write(worktreePath, "vendor/submodule/README.md", "dirty submodule\n");

      expect(() => {
        runMonke({
          args: ["chop", "feature"],
          cwd: sourceRoot,
          monkeHome: home
        });
      }).toThrow(/dirty worktree/u);

      expect(existsSync(worktreePath)).toBe(true);
      expect(readFileSync(path.join(worktreePath, "vendor/submodule/README.md"), "utf-8")).toBe(
        "dirty submodule\n"
      );
    }
  );

  it("revalidates cleanliness immediately before synthesized submodule force", () => {
    const sandbox = makeTempDir("chop-submodule-revalidation");
    const home = path.join(sandbox, "home");
    const binDirectory = path.join(sandbox, "bin");
    mkdirSync(binDirectory);

    const submoduleRoot = createRepo(path.join(sandbox, "submodule"), {
      "README.md": "submodule\n"
    });

    const sourceRoot = createRepo(path.join(sandbox, "root"), {
      "README.md": "source\n"
    });

    addSubmodule(sourceRoot, submoduleRoot);
    const worktreePath = path.join(sandbox, "ordinary");
    git(sourceRoot, ["branch", "feature"]);
    git(sourceRoot, ["worktree", "add", worktreePath, "feature"]);
    initializeSubmodules(worktreePath);

    const gitLog = installGitShim(binDirectory, {
      afterCommand: {
        args: "submodule status --recursive",
        cwd: worktreePath,
        occurrence: 2,
        script: `printf 'changed during removal\\n' > ${JSON.stringify(path.join(worktreePath, "raced.txt"))}`
      }
    });

    expect(() => {
      runMonke({
        args: ["chop", "feature"],
        binDirectory,
        cwd: sourceRoot,
        monkeHome: home
      });
    }).toThrow(/dirty worktree/u);

    expect(existsSync(worktreePath)).toBe(true);
    expect(readFileSync(gitLog, "utf-8")).not.toContain("worktree remove");
  });

  it("revalidates Session cleanliness before synthesized submodule force", () => {
    const sandbox = makeTempDir("chop-session-submodule-revalidation");
    const home = path.join(sandbox, "home");
    const binDirectory = path.join(sandbox, "bin");
    mkdirSync(binDirectory);

    const submoduleRoot = createRepo(path.join(sandbox, "submodule"), {
      "README.md": "submodule\n"
    });

    const sourceRoot = createRepo(path.join(sandbox, "root"), {
      "README.md": "source\n"
    });

    addSubmodule(sourceRoot, submoduleRoot);
    runMonke({ args: ["spawn", "banana"], cwd: sourceRoot, monkeHome: home });
    const worktreePath = getExpectedWorktreePath(home, sourceRoot, "banana");
    initializeSubmodules(worktreePath);

    const gitLog = installGitShim(binDirectory, {
      afterCommand: {
        args: "submodule status --recursive",
        cwd: worktreePath,
        occurrence: 3,
        script: `printf 'changed during removal\\n' > ${JSON.stringify(path.join(worktreePath, "raced.txt"))}`
      }
    });

    expect(() => {
      runMonke({
        args: ["chop", "banana"],
        binDirectory,
        cwd: sourceRoot,
        monkeHome: home
      });
    }).toThrow(/dirty worktree/u);

    expect(existsSync(worktreePath)).toBe(true);
    expect(existsSync(getSessionStateFilePath(home, sourceRoot, "banana"))).toBe(true);
    expect(readFileSync(gitLog, "utf-8")).not.toContain("worktree remove");
  });

  it("removes a multi-repo Session containing an initialized submodule", () => {
    const fixture = createMultiRepoSessionFixture("chop-multi-session-submodule");

    const submoduleRoot = createRepo(path.join(fixture.sandbox, "submodule"), {
      "README.md": "submodule\n"
    });

    addSubmodule(fixture.depWorktree, submoduleRoot);

    runMonke({
      args: ["chop", fixture.session],
      cwd: fixture.root,
      monkeHome: fixture.home
    });

    expect(existsSync(fixture.depWorktree)).toBe(false);
    expect(existsSync(fixture.rootWorktree)).toBe(false);
    expect(existsSync(fixture.statePath)).toBe(false);
    expect(
      git(fixture.depRoot, ["rev-parse", "--verify", `refs/heads/${fixture.session}`])
    ).not.toBe("");
    expect(git(fixture.root, ["rev-parse", "--verify", `refs/heads/${fixture.session}`])).not.toBe(
      ""
    );
  });

  it("protects Source checkouts and rejects a branch without a registered worktree", () => {
    const sandbox = makeTempDir("chop-protected-targets");
    const home = path.join(sandbox, "home");

    const sourceRoot = createRepo(path.join(sandbox, "root"), {
      "README.md": "source\n"
    });

    git(sourceRoot, ["branch", "branch-only"]);

    expect(() => {
      runMonke({ args: ["chop"], cwd: sourceRoot, monkeHome: home });
    }).toThrow(/Run mt chop <target> from the Source checkout/u);
    expect(() => {
      runMonke({ args: ["chop", sourceRoot, "--force"], cwd: sourceRoot, monkeHome: home });
    }).toThrow(/Cannot remove the Source checkout/u);
    expect(() => {
      runMonke({ args: ["chop", "branch-only"], cwd: sourceRoot, monkeHome: home });
    }).toThrow(/has no registered worktree to Chop/u);
    expect(existsSync(sourceRoot)).toBe(true);
  });

  it("does not treat a worktree in Monke's managed area as Ordinary", () => {
    const fixture = createOrdinaryFixture("chop-managed-area", {
      worktreePath: ({ home }) => path.join(home, "worktrees", "root", "feature")
    });

    expect(() => {
      runMonke({
        args: ["chop", "feature", "--force"],
        cwd: fixture.sourceRoot,
        monkeHome: fixture.home
      });
    }).toThrow(/Ordinary worktree because it is inside Monke home/u);
    expect(existsSync(fixture.worktreePath)).toBe(true);
    write(fixture.home, "sessions/corrupt.yml", "version: nope\n");

    expect(() => {
      runMonke({
        args: ["chop", "feature", "--force"],
        cwd: fixture.sourceRoot,
        monkeHome: fixture.home
      });
    }).toThrow(/corrupt\.yml/u);

    expect(existsSync(fixture.worktreePath)).toBe(true);
  });

  it.each(["current", "registered path"] as const)(
    "removes a detached Ordinary worktree selected by %s",
    (selector) => {
      const sandbox = makeTempDir(`chop-detached-${selector.replace(" ", "-")}`);
      const home = path.join(sandbox, "home");

      const sourceRoot = createRepo(path.join(sandbox, "root"), {
        "README.md": "source\n"
      });

      const worktreePath = path.join(sandbox, "detached");
      git(sourceRoot, ["worktree", "add", "--detach", worktreePath, "HEAD"]);

      runMonke({
        args: selector === "current" ? ["chop"] : ["chop", worktreePath],
        cwd: selector === "current" ? worktreePath : sourceRoot,
        monkeHome: home
      });

      expect(existsSync(worktreePath)).toBe(false);
    }
  );

  it("rejects a path registered to an unrelated repository", () => {
    const sandbox = makeTempDir("chop-unrelated-target");
    const home = path.join(sandbox, "home");

    const sourceRoot = createRepo(path.join(sandbox, "root"), {
      "README.md": "source\n"
    });

    const otherRoot = createRepo(path.join(sandbox, "other"), {
      "README.md": "other\n"
    });

    const otherWorktree = path.join(sandbox, "other-worktree");
    git(otherRoot, ["branch", "other-feature"]);
    git(otherRoot, ["worktree", "add", otherWorktree, "other-feature"]);

    expect(() => {
      runMonke({
        args: ["chop", otherWorktree],
        cwd: sourceRoot,
        monkeHome: home
      });
    }).toThrow(/No registered worktree in/u);
    expect(existsSync(otherWorktree)).toBe(true);
  });

  it("writes the Source checkout to the Shell directory directive on self-removal", () => {
    const fixture = createOrdinaryFixture("chop-active-shell");
    const directivePath = path.join(fixture.sandbox, "directive");
    writeFileSync(directivePath, "", "utf-8");

    const result = runMonke({
      args: ["chop"],
      cwd: fixture.worktreePath,
      extraEnv: {
        MONKE_SHELL_DIR_DIRECTIVE: directivePath
      },
      monkeHome: fixture.home
    });

    expect(readFileSync(directivePath, "utf-8")).toBe(fixture.sourceRoot);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`Requested shell switch to ${fixture.sourceRoot}`);
  });

  it("does not run Cleanup commands or mutate Session state for Ordinary Chop", () => {
    const fixture = createOrdinaryFixture("chop-no-session-state", {
      files: {
        ".gitignore": "ignored/\n",
        "monke.yml": "cleanupCommand: 'touch ../cleanup-ran'\n",
        "README.md": "source\n"
      }
    });

    write(fixture.worktreePath, "ignored/artifact.txt", "generated\n");

    const statePath = path.join(fixture.home, "sessions", "sentinel.yml");
    write(fixture.home, "sessions/sentinel.yml", "untouched\n");

    runMonke({
      args: ["chop", "feature"],
      cwd: fixture.sourceRoot,
      monkeHome: fixture.home
    });

    expect(existsSync(fixture.worktreePath)).toBe(false);
    expect(existsSync(fixture.sourceRoot)).toBe(true);
    expect(git(fixture.sourceRoot, ["rev-parse", "--verify", "refs/heads/feature"])).not.toBe("");
    expect(readFileSync(statePath, "utf-8")).toBe("untouched\n");
    expect(existsSync(path.join(fixture.sandbox, "cleanup-ran"))).toBe(false);
  });

  describe("T3 thread guard", () => {
    interface FakeT3Thread {
      activeRunId?: string | null;
      archived?: boolean;
      settled: boolean;
      status: string;
      threadId: string;
      title?: string | null;
      worktreePath?: string | null;
    }

    function installFakeT3(
      binDirectory: string,
      options: {
        listError?: string;
        showError?: string;
        threadsByProject?: Record<string, FakeT3Thread[]>;
      }
    ) {
      mkdirSync(binDirectory, { recursive: true });
      const configPath = path.join(binDirectory, "t3-fixture.json");
      writeFileSync(configPath, JSON.stringify(options), "utf-8");
      writeExecutable(
        path.join(binDirectory, "t3"),
        `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
const config = JSON.parse(readFileSync(${JSON.stringify(configPath)}, "utf-8"));
const args = process.argv.slice(2);
if (args[0] === "thread" && args[1] === "list") {
  if (config.listError) {
    process.stderr.write(config.listError + "\\n");
    process.exit(1);
  }
  const projectIndex = args.indexOf("--project");
  const project = projectIndex === -1 ? "" : args[projectIndex + 1];
  const entries = config.threadsByProject?.[project] ?? [];
  process.stdout.write(JSON.stringify(entries.map(({ threadId, title, status, settled }) => ({ threadId, title: title ?? null, status, settled }))));
  process.exit(0);
}
if (args[0] === "thread" && args[1] === "show") {
  if (config.showError) {
    process.stderr.write(config.showError + "\\n");
    process.exit(1);
  }
  const id = args.at(-1);
  const all = Object.values(config.threadsByProject ?? {}).flat();
  const thread = all.find((entry) => entry.threadId === id);
  if (!thread) {
    process.stderr.write(\`Thread \${id} is no longer available.\\n\`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ thread, messages: [], error: null }));
  process.exit(0);
}
process.exit(2);
`
      );
    }

    it.each(["running", "waiting"])(
      "refuses Ordinary Chop when a %s T3 thread uses the worktree and allows --force",
      (status) => {
        const fixture = createOrdinaryFixture(`chop-t3-${status}`);
        const binDirectory = path.join(fixture.sandbox, "bin");
        installFakeT3(binDirectory, {
          threadsByProject: {
            [fixture.sourceRoot]: [
              {
                settled: false,
                status,
                threadId: "thread-busy",
                title: "Active feature work",
                worktreePath: fixture.worktreePath
              }
            ]
          }
        });

        const blocked = runMonkeCapturingFailure({
          args: ["chop", fixture.worktreePath],
          binDirectory,
          cwd: fixture.sourceRoot,
          monkeHome: fixture.home
        });

        expect(blocked.error?.message).toMatch(/Active feature work.*thread-busy/u);
        expect(blocked.error?.message).toContain(`(${status})`);
        expect(existsSync(fixture.worktreePath)).toBe(true);

        runMonke({
          args: ["chop", fixture.worktreePath, "--force"],
          binDirectory,
          cwd: fixture.sourceRoot,
          monkeHome: fixture.home
        });

        expect(existsSync(fixture.worktreePath)).toBe(false);
      }
    );

    it("allows Ordinary Chop for idle unsettled threads or active threads on other checkouts", () => {
      const fixture = createOrdinaryFixture("chop-t3-idle-and-other");
      const binDirectory = path.join(fixture.sandbox, "bin");
      installFakeT3(binDirectory, {
        threadsByProject: {
          [fixture.sourceRoot]: [
            {
              settled: false,
              status: "completed",
              threadId: "thread-idle-unsettled",
              title: "Snoozed PR",
              worktreePath: fixture.worktreePath
            },
            {
              settled: false,
              status: "running",
              threadId: "thread-root",
              title: "Verify PR",
              worktreePath: null
            }
          ]
        }
      });

      runMonke({
        args: ["chop", fixture.worktreePath],
        binDirectory,
        cwd: fixture.sourceRoot,
        monkeHome: fixture.home
      });

      expect(existsSync(fixture.worktreePath)).toBe(false);
    });

    it("blocks Session Chop before running cleanup when a dependency worktree has an active thread", () => {
      const fixture = createMultiRepoSessionFixture("chop-t3-session-dep");
      installFakeT3(fixture.binDirectory, {
        threadsByProject: {
          [fixture.depRoot]: [
            {
              settled: false,
              status: "waiting",
              threadId: "thread-dep",
              title: "Dep task",
              worktreePath: fixture.depWorktree
            }
          ],
          [fixture.root]: []
        }
      });

      const blocked = runMonkeCapturingFailure({
        args: ["chop", fixture.session],
        binDirectory: fixture.binDirectory,
        cwd: fixture.root,
        monkeHome: fixture.home
      });

      expect(blocked.error?.message).toContain(fixture.depWorktree);
      expect(blocked.error?.message).toContain("thread-dep");
      expect(existsSync(fixture.depWorktree)).toBe(true);
      expect(existsSync(fixture.rootWorktree)).toBe(true);
      expect(existsSync(fixture.cleanupLog)).toBe(false);
    });

    it("fails closed when inspecting a listed active thread fails", () => {
      const fixture = createOrdinaryFixture("chop-t3-show-fail");
      const binDirectory = path.join(fixture.sandbox, "bin");
      installFakeT3(binDirectory, {
        showError: "T3 IPC timed out",
        threadsByProject: {
          [fixture.sourceRoot]: [
            {
              settled: false,
              status: "running",
              threadId: "thread-opaque",
              title: "Opaque run"
            }
          ]
        }
      });

      const blocked = runMonkeCapturingFailure({
        args: ["chop", fixture.worktreePath],
        binDirectory,
        cwd: fixture.sourceRoot,
        monkeHome: fixture.home
      });

      expect(blocked.error?.message).toContain("thread-opaque");
      expect(blocked.error?.message).toContain("T3 IPC timed out");
      expect(existsSync(fixture.worktreePath)).toBe(true);
    });

    it.each([
      "No T3 Code project matches '/tmp'. Pass a project id or a path inside a project.",
      "No running T3 Code server uses /tmp/t3. Start T3 Code, then retry."
    ])("proceeds silently when T3 reports %s", (listError) => {
      const fixture = createOrdinaryFixture("chop-t3-ignorable");
      const binDirectory = path.join(fixture.sandbox, "bin");
      installFakeT3(binDirectory, { listError });

      const result = runMonke({
        args: ["chop", fixture.worktreePath],
        binDirectory,
        cwd: fixture.sourceRoot,
        monkeHome: fixture.home
      });

      expect(existsSync(fixture.worktreePath)).toBe(false);
      expect(result.stderr.trim()).toBe(`Chopped Ordinary worktree ${fixture.worktreePath}`);
    });
  });
});
