import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { getExpectedWorktreePath } from "../src/git.ts";
import {
  getSessionStateFilePath,
  loadSessionState,
  saveSessionState
} from "../src/session-state-store.ts";
import {
  createMultiRepoSessionFixture,
  dirtyWorktree,
  REPO_CONTEXT_READ
} from "./chop-fixtures.ts";
import {
  createConfiguredRepo as createRepo,
  git,
  installGitShim,
  makeTempDir,
  runMonke,
  runMonkeCapturingFailure,
  write,
  writeExecutable
} from "./helpers.ts";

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
          args: REPO_CONTEXT_READ,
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

  it("keeps the worktree when the Session state disappears during the T3 Code check", () => {
    const fixture = createFailingCleanupSessionFixture("chop-state-disappears");
    const binDirectory = path.join(fixture.sandbox, "bin");
    writeExecutable(
      path.join(binDirectory, "t3"),
      `#!/bin/sh\nmv "${fixture.statePath}" "${fixture.statePath}.moved"\necho "[]"\n`
    );

    const result = runMonkeCapturingFailure({
      args: ["chop"],
      binDirectory,
      cwd: fixture.worktree,
      monkeHome: fixture.home
    });

    expect(result.error?.message).toContain("Session state disappeared for retry");
    expect(result.error?.message).not.toContain("Cleanup command failed");
    expect(existsSync(fixture.worktree)).toBe(true);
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
});
