import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { getExpectedWorktreePath } from "../src/git.ts";
import { getSessionStateFilePath, saveSessionState } from "../src/session-state-store.ts";
import {
  createMultiRepoSessionFixture,
  dirtyWorktree,
  REPO_CONTEXT_READ
} from "./chop-fixtures.ts";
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

describe("chop", () => {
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

  describe("with a worktree of another repository inside it", () => {
    function createNestedFixture(prefix: string, outerSession?: string) {
      const sandbox = makeTempDir(prefix);
      const home = path.join(sandbox, "home");

      // Git status does not report the nested worktree, so the outer one looks clean.
      const outerRoot = createRepo(path.join(sandbox, "outer-repo"), { ".gitignore": "sub/\n" });
      const innerRoot = createRepo(path.join(sandbox, "inner-repo"), { "README.md": "inner\n" });

      const outer =
        outerSession === undefined
          ? path.join(sandbox, "outer")
          : getExpectedWorktreePath(home, outerRoot, outerSession);

      const inner = path.join(outer, "sub");
      git(outerRoot, ["worktree", "add", "-b", outerSession ?? "outer", outer]);
      git(innerRoot, ["worktree", "add", "-b", "inner", inner]);
      write(inner, "README.md", "precious\n");

      const record = (sourceRoot: string, session: string, worktreePath: string) => {
        saveSessionState(
          home,
          completeSessionState({
            repos: [materializedRepoState({ sourceRoot, worktreePath })],
            rootSourceRoot: sourceRoot,
            session
          })
        );
      };

      if (outerSession !== undefined) {
        record(outerRoot, outerSession, outer);
      }

      const chop = (...args: string[]) =>
        runMonkeCapturingFailure({ args: ["chop", ...args], cwd: outerRoot, monkeHome: home });

      return { chop, home, inner, innerRoot, outer, outerRoot, record, sandbox };
    }

    it.each([
      { args: ["outer"], name: "without --force" },
      { args: ["outer", "--force"], name: "with --force" }
    ])("keeps a Session's worktree $name", ({ args }) => {
      const { chop, inner, innerRoot, record } = createNestedFixture("chop-around-session");
      record(innerRoot, "inner", inner);

      expect(chop(...args).stderr).toContain(
        `it overlaps ${inner}, which belongs to Session inner at ${innerRoot}`
      );
      expect(readFileSync(path.join(inner, "README.md"), "utf-8")).toBe("precious\n");
    });

    it("keeps a worktree named only by an unreadable Session record", () => {
      const { chop, home, inner, innerRoot, record } = createNestedFixture("chop-around-invalid");
      record(innerRoot, "inner", inner);
      const statePath = getSessionStateFilePath(home, innerRoot, "inner");
      writeFileSync(
        statePath,
        readFileSync(statePath, "utf-8").replace(/^version: .*$/mu, "version: 0")
      );

      expect(chop("outer", "--force").stderr).toMatch(/Unsupported Session state version 0/u);
      expect(existsSync(inner)).toBe(true);
    });

    it.each([
      { args: ["outer", "--force"], outerSession: undefined, target: "an Ordinary worktree" },
      { args: ["topic", "--force"], outerSession: "topic", target: "a Session" }
    ])("keeps an unowned worktree when removing $target", ({ args, outerSession }) => {
      const { chop, inner, innerRoot, outer, record, sandbox } = createNestedFixture(
        "chop-around-unowned",
        outerSession
      );

      // Another Session makes the nested worktree's repository known.
      const elsewhere = path.join(sandbox, "elsewhere");
      git(innerRoot, ["worktree", "add", "-b", "elsewhere", elsewhere]);
      record(innerRoot, "elsewhere", elsewhere);

      expect(chop(...args).stderr).toContain(
        `${outer} overlaps registered worktree ${inner} of ${innerRoot}`
      );
      expect(readFileSync(path.join(inner, "README.md"), "utf-8")).toBe("precious\n");

      git(innerRoot, ["worktree", "remove", "--force", inner]);
      expect(chop(...args).error).toBeNull();
      expect(existsSync(outer)).toBe(false);
    });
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
        args: REPO_CONTEXT_READ,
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

  // Git keeps listing the path a worktree was registered under after Monke home moves.
  it.each(["before", "after"] as const)(
    "protects managed worktrees when Monke home becomes a symlink %s they are created",
    (linked) => {
      const fixture = createOrdinaryFixture(`chop-managed-area-linked-${linked}`, {
        worktreePath: ({ home, sandbox }) => {
          if (linked === "before") {
            mkdirSync(path.join(sandbox, "physical-home"));
            symlinkSync(path.join(sandbox, "physical-home"), home, "dir");
          }

          return path.join(home, "worktrees", "root", "feature");
        }
      });

      if (linked === "after") {
        renameSync(fixture.home, path.join(fixture.sandbox, "physical-home"));
        symlinkSync(path.join(fixture.sandbox, "physical-home"), fixture.home, "dir");
      }

      expect(() => {
        runMonke({
          args: ["chop", "feature"],
          cwd: fixture.sourceRoot,
          monkeHome: fixture.home
        });
      }).toThrow(/Ordinary worktree because it is inside Monke home/u);
      expect(existsSync(fixture.worktreePath)).toBe(true);
      expect(() => {
        runMonke({ args: ["chop"], cwd: fixture.worktreePath, monkeHome: fixture.home });
      }).toThrow(/inside Monke home but has no valid owning Session state/u);
      expect(existsSync(fixture.worktreePath)).toBe(true);
    }
  );

  it("protects a managed worktree created through a symlinked repo directory", () => {
    const fixture = createOrdinaryFixture("chop-managed-area-linked-repo", {
      worktreePath: ({ home, sandbox }) => {
        const otherDisk = path.join(sandbox, "other-disk");
        mkdirSync(otherDisk);
        mkdirSync(path.join(home, "worktrees"), { recursive: true });
        symlinkSync(otherDisk, path.join(home, "worktrees", "root"), "dir");

        return path.join(home, "worktrees", "root", "feature");
      }
    });

    expect(() => {
      runMonke({ args: ["chop", "feature"], cwd: fixture.sourceRoot, monkeHome: fixture.home });
    }).toThrow(/Ordinary worktree because it is inside Monke home/u);
    expect(() => {
      runMonke({ args: ["chop"], cwd: fixture.worktreePath, monkeHome: fixture.home });
    }).toThrow(/inside Monke home but has no valid owning Session state/u);
    expect(existsSync(fixture.worktreePath)).toBe(true);
  });

  it.each([
    { error: /because Session state records the same directory as/u, state: "valid" },
    { error: /Unsupported Session state version 0/u, state: "unreadable" }
  ])("does not chop a worktree as Ordinary when a symlink hides its $state Session", (testCase) => {
    const sandbox = makeTempDir(`chop-linked-session-${testCase.state}`);
    const home = path.join(sandbox, "home");
    const root = createRepo(path.join(sandbox, "root"), { "README.md": "root\n" });
    const otherDisk = path.join(sandbox, "other-disk");
    mkdirSync(otherDisk);
    mkdirSync(path.join(home, "worktrees", "root"), { recursive: true });
    symlinkSync(otherDisk, path.join(home, "worktrees", "root", "feature"), "dir");
    runMonke({ args: ["spawn", "feature/topic"], cwd: root, monkeHome: home });

    if (testCase.state === "unreadable") {
      const statePath = getSessionStateFilePath(home, root, "feature/topic");
      writeFileSync(
        statePath,
        readFileSync(statePath, "utf-8").replace(/^version: .*$/mu, "version: 0")
      );
    }

    expect(() => {
      runMonke({ args: ["chop"], cwd: path.join(otherDisk, "topic"), monkeHome: home });
    }).toThrow(testCase.error);
    expect(existsSync(path.join(otherDisk, "topic"))).toBe(true);
  });

  it.each(["directory", "symlink"] as const)(
    "protects a missing managed worktree whose repo directory moved out of a Monke home %s",
    (homeKind) => {
      const fixture = createOrdinaryFixture(`chop-managed-area-moved-${homeKind}`, {
        worktreePath: ({ home, sandbox }) => {
          if (homeKind === "symlink") {
            mkdirSync(path.join(sandbox, "physical-home"));
            symlinkSync(path.join(sandbox, "physical-home"), home, "dir");
          }

          return path.join(home, "worktrees", "root", "feature");
        }
      });

      const repoWorktrees = path.dirname(fixture.worktreePath);
      const otherDisk = path.join(fixture.sandbox, "other-disk");
      renameSync(repoWorktrees, otherDisk);
      symlinkSync(otherDisk, repoWorktrees, "dir");
      rmSync(fixture.worktreePath, { recursive: true });

      expect(() => {
        runMonke({
          args: ["chop", "feature"],
          cwd: fixture.sourceRoot,
          monkeHome: fixture.home
        });
      }).toThrow(/Ordinary worktree because it is inside Monke home/u);
      expect(git(fixture.sourceRoot, ["worktree", "list", "--porcelain"])).toContain(
        "refs/heads/feature"
      );
    }
  );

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

    it("warns and proceeds when the installed T3 cannot start", () => {
      const fixture = createOrdinaryFixture("chop-t3-cannot-start");
      const binDirectory = path.join(fixture.sandbox, "bin");
      mkdirSync(binDirectory, { recursive: true });
      writeExecutable(
        path.join(binDirectory, "t3"),
        `#!${path.join(fixture.sandbox, "missing-interpreter")}\n`
      );

      const result = runMonke({
        args: ["chop", fixture.worktreePath],
        binDirectory,
        cwd: fixture.sourceRoot,
        monkeHome: fixture.home
      });

      expect(result.stderr).toContain(`Could not check T3 Code threads for ${fixture.sourceRoot}`);
      expect(existsSync(fixture.worktreePath)).toBe(false);
    });
  });
});
