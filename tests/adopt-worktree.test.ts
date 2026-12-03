import { existsSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { loadSessionState, saveSessionState } from "../src/session-state-store.ts";
import {
  createRepo,
  git,
  makeTempDir,
  read,
  runMonke,
  runMonkeCapturingFailure,
  write
} from "./helpers.ts";

const SESSION = "feature/adopted";

function createAdoptionFixture(prefix: string) {
  const sandbox = makeTempDir(prefix);
  const home = path.join(sandbox, "home");

  const depRoot = createRepo(path.join(sandbox, "dep"), {
    "db/.env": "PORT=5432\n",
    "monke.yml": `apps:
  db:
    path: db
    envFile: .env
    mappings:
      - port: DEP_PORT
        env: PORT
`
  });

  const root = createRepo(path.join(sandbox, "root"), {
    "api/.env": "PORT=3000\nDATABASE_PORT=5432\n",
    "monke.yml": `bootstrapCommand: touch .bootstrapped
apps:
  api:
    path: api
    mappings:
      - port: API_PORT
        env: PORT
external:
  dep:
    path: ../dep
    pathEnv: DEP_DIR
    mappings:
      - port: DEP_PORT
        app: api
        env: DATABASE_PORT
`
  });

  const foreignPath = path.join(sandbox, "other-tool", "t3-1234");
  git(root, ["worktree", "add", "-b", SESSION, foreignPath]);
  write(foreignPath, "notes.txt", "uncommitted work\n");

  return { depRoot, foreignPath: realpathSync.native(foreignPath), home, root };
}

describe("adopting an Ordinary worktree", () => {
  it("automatically adopts and materializes an Ordinary worktree in place", () => {
    const { depRoot, foreignPath, home, root } = createAdoptionFixture("adopt-in-place");

    const adopted = runMonke({
      args: ["materialize"],
      cwd: foreignPath,
      monkeHome: home
    });

    expect(adopted.stderr).toContain("mt chop now removes this worktree with its Session");
    expect(adopted.stderr).toContain("default mt cleanup removes it once its work is preserved");
    expect(adopted.stderr).toMatch(/stops process trees.*more than a day old/u);
    expect(adopted.stderr).toContain(
      "Later materialization failure does not undo recorded ownership."
    );

    const state = loadSessionState(home, root, SESSION);
    const depWorktree = path.join(home, "worktrees", "dep", SESSION);

    expect(state.repos.map((repo) => [repo.sourceRoot, repo.worktreePath])).toStrictEqual([
      [depRoot, depWorktree],
      [root, foreignPath]
    ]);
    expect(state.repos.every((repo) => repo.materializationStatus === "materialized")).toBeTruthy();
    expect(existsSync(path.join(foreignPath, ".bootstrapped"))).toBeTruthy();
    expect(read(foreignPath, "notes.txt")).toBe("uncommitted work\n");

    const port = (sourceRoot: string, key: string) =>
      state.repos
        .find((repo) => repo.sourceRoot === sourceRoot)
        ?.assignedPorts.find((entry) => entry.key === key)?.value;

    expect(read(foreignPath, "api/.env")).toBe(
      `PORT=${port(root, "API_PORT")}\nDATABASE_PORT=${port(depRoot, "DEP_PORT")}\n`
    );
    expect(read(foreignPath, ".env")).toContain(
      `DEP_DIR=${path.relative(foreignPath, depWorktree)}\n`
    );
    expect(existsSync(path.join(home, "worktrees", "root", SESSION))).toBeFalsy();

    // Re-materializing an already adopted worktree succeeds without repeating the adoption notice.
    const rematerialized = runMonke({ args: ["materialize"], cwd: foreignPath, monkeHome: home });
    expect(rematerialized.stderr).not.toContain("Adopting ");

    runMonke({ args: ["resources", "acquire"], cwd: foreignPath, monkeHome: home });
  });

  it("creates missing dependency branches from Source HEAD when the dependency Source checkout is dirty", () => {
    const { depRoot, foreignPath, home } = createAdoptionFixture("adopt-dirty-dep");
    const depHeadFull = git(depRoot, ["rev-parse", "HEAD"]);
    write(depRoot, "scratch.ts", "console.log('local scratch');\n");
    write(depRoot, "db/notes.txt", "untracked\n");

    const adopted = runMonke({
      args: ["materialize"],
      cwd: foreignPath,
      monkeHome: home
    });

    const depWorktree = path.join(home, "worktrees", "dep", SESSION);
    expect(existsSync(depWorktree)).toBeTruthy();
    expect(git(depWorktree, ["rev-parse", "HEAD"])).toBe(depHeadFull);
    expect(existsSync(path.join(depWorktree, "scratch.ts"))).toBeFalsy();
    expect(existsSync(path.join(depWorktree, "db/notes.txt"))).toBeFalsy();
    expect(adopted.stderr).toContain("2 uncommitted entries");
    expect(adopted.stderr).toContain("were not carried");

    // Detached dependency Source HEAD formats as detached@<sha>.
    const headSha = git(depRoot, ["rev-parse", "--short", "HEAD"]);
    git(depRoot, ["checkout", "--detach", "HEAD"]);
    const secondWorktree = path.join(path.dirname(foreignPath), "t3-second");
    git(`${path.dirname(depRoot)}/root`, [
      "worktree",
      "add",
      "-b",
      "feature/detached-dep",
      secondWorktree
    ]);

    const second = runMonke({
      args: ["materialize"],
      cwd: secondWorktree,
      monkeHome: home
    });

    const secondDepWorktree = path.join(home, "worktrees", "dep", "feature/detached-dep");
    expect(git(secondDepWorktree, ["rev-parse", "HEAD"])).toBe(depHeadFull);
    expect(second.stderr).toContain(`detached@${headSha}`);
  });

  it("directs materialize from an owned dependency worktree to the Session Root worktree", () => {
    const { foreignPath, home } = createAdoptionFixture("adopt-from-dep");
    runMonke({ args: ["materialize"], cwd: foreignPath, monkeHome: home });
    const depWorktree = path.join(home, "worktrees", "dep", SESSION);

    const fromDep = runMonkeCapturingFailure({
      args: ["materialize"],
      cwd: depWorktree,
      monkeHome: home
    });

    expect(fromDep.error?.message).toContain(`belongs to Session ${SESSION} as a dependency`);
    expect(fromDep.error?.message).toContain(foreignPath);
  });

  it("refuses materialize when a retained Session still has a pending dirty carry", () => {
    const { foreignPath, home, root } = createAdoptionFixture("adopt-pending-carry");
    runMonke({ args: ["materialize"], cwd: foreignPath, monkeHome: home });
    const state = loadSessionState(home, root, SESSION);
    const headCommit = git(root, ["rev-parse", "HEAD"]);

    saveSessionState(home, {
      ...state,
      copyDirty: true,
      generation: { number: 1, status: "incomplete" },
      repos: state.repos.map((repo) =>
        repo.sourceRoot === root
          ? {
              ...repo,
              dirtyCarrySource: { checkoutRoot: root, headCommit },
              dirtyCarryStatus: "pending",
              failure: { message: "carry interrupted", phase: "worktree-preparation" },
              materializationStatus: "failed",
              preparationStatus: "failed"
            }
          : repo
      )
    });

    const result = runMonkeCapturingFailure({
      args: ["materialize"],
      cwd: foreignPath,
      monkeHome: home
    });

    expect(result.error?.message).toContain("pending dirty carry");
    expect(result.error?.message).toContain(`mt spawn '${SESSION}'`);
  });

  it("chops an adopted Session from inside its worktree and keeps the branches", () => {
    const { depRoot, foreignPath, home, root } = createAdoptionFixture("adopt-chop");
    const depWorktree = path.join(home, "worktrees", "dep", SESSION);
    runMonke({ args: ["materialize"], cwd: foreignPath, monkeHome: home });
    expect(existsSync(depWorktree)).toBeTruthy();

    const branchRef = `refs/heads/${SESSION}`;
    const rootHead = git(foreignPath, ["rev-parse", "HEAD"]);
    const depHead = git(depWorktree, ["rev-parse", "HEAD"]);
    runMonke({ args: ["chop", "--force"], cwd: foreignPath, monkeHome: home });

    expect(existsSync(foreignPath)).toBeFalsy();
    expect(existsSync(depWorktree)).toBeFalsy();
    expect(() => loadSessionState(home, root, SESSION)).toThrow("Missing retained Session state");
    expect(git(root, ["rev-parse", "--verify", branchRef])).toBe(rootHead);
    expect(git(depRoot, ["rev-parse", "--verify", branchRef])).toBe(depHead);
  });

  it("refuses to replace a missing adopted worktree", () => {
    const { foreignPath, home, root } = createAdoptionFixture("adopt-missing");
    runMonke({ args: ["materialize"], cwd: foreignPath, monkeHome: home });
    rmSync(foreignPath, { force: true, recursive: true });

    for (const args of [
      ["spawn", SESSION],
      ["swing", SESSION]
    ]) {
      const result = runMonkeCapturingFailure({ args, cwd: root, monkeHome: home });

      expect(result.error?.message).toContain(`Adopted Session worktree ${foreignPath} is missing`);
    }

    expect(existsSync(path.join(home, "worktrees", "root", SESSION))).toBeFalsy();
  });

  it("rejects a worktree inside its Source checkout", () => {
    const { home, root } = createAdoptionFixture("adopt-nested");
    const nestedPath = path.join(root, ".worktrees", "nested");
    git(root, ["worktree", "add", "-b", "feature/nested", nestedPath]);

    const nested = runMonkeCapturingFailure({
      args: ["materialize"],
      cwd: nestedPath,
      monkeHome: home
    });

    expect(nested.error?.message).toContain("not a valid Session worktree");
    expect(existsSync(path.join(home, "sessions"))).toBeFalsy();
  });

  it("rejects a worktree that contains Monke home through a symlinked path", () => {
    const { foreignPath, root } = createAdoptionFixture("adopt-home-alias");
    const alias = path.join(path.dirname(root), "alias");
    symlinkSync(foreignPath, alias);

    const result = runMonkeCapturingFailure({
      args: ["materialize"],
      cwd: foreignPath,
      monkeHome: path.join(alias, ".monke")
    });

    expect(result.error?.message).toContain("not a valid Session worktree");
  });

  it("rejects a worktree nested inside another Session's worktree", () => {
    const { foreignPath, home, root } = createAdoptionFixture("adopt-overlap");
    runMonke({ args: ["materialize"], cwd: foreignPath, monkeHome: home });
    const innerPath = path.join(foreignPath, "inner");
    git(root, ["worktree", "add", "-b", "feature/inner", innerPath]);

    const inner = runMonkeCapturingFailure({
      args: ["materialize"],
      cwd: innerPath,
      monkeHome: home
    });

    expect(inner.error?.message).toContain(`overlaps worktree ${foreignPath}`);
  });

  it("rejects a detached worktree and a Session already bound to another worktree", () => {
    const { foreignPath, home, root } = createAdoptionFixture("adopt-rejections");
    const detachedPath = path.join(path.dirname(foreignPath), "detached");
    git(root, ["worktree", "add", "--detach", detachedPath]);

    const detached = runMonkeCapturingFailure({
      args: ["materialize"],
      cwd: detachedPath,
      monkeHome: home
    });

    expect(detached.error?.message).toContain("check out a branch");

    runMonke({ args: ["materialize"], cwd: foreignPath, monkeHome: home });
    git(foreignPath, ["switch", "-c", "feature/elsewhere"]);
    git(detachedPath, ["switch", SESSION]);

    const rebound = runMonkeCapturingFailure({
      args: ["materialize"],
      cwd: detachedPath,
      monkeHome: home
    });

    expect(rebound.error?.message).toContain(
      `Session ${SESSION} is already bound to ${foreignPath}`
    );
  });

  it("allows session-branch Spawn resume when a dependency Source checkout is dirty", () => {
    const { depRoot, home, root } = createAdoptionFixture("session-branch-resume-dirty");
    runMonke({ args: ["spawn", "feature/resume-dirty", "-m"], cwd: root, monkeHome: home });

    // Remove dependency worktree and branch to simulate incomplete dependency preparation on resume.
    const depWorktree = path.join(home, "worktrees", "dep", "feature/resume-dirty");
    git(depRoot, ["worktree", "remove", "--force", depWorktree]);
    git(depRoot, ["branch", "-D", "feature/resume-dirty"]);
    const state = loadSessionState(home, root, "feature/resume-dirty");

    saveSessionState(home, {
      ...state,
      generation: { number: 1, status: "incomplete" },
      graphSource: "session-branch",
      repos: state.repos.map((repo) =>
        repo.sourceRoot === depRoot
          ? { ...repo, materializationStatus: "pending", preparationStatus: "pending" }
          : repo
      ),
      spawnSource: "session-branch"
    });

    write(depRoot, "local-scratch.txt", "dirty\n");

    const resumed = runMonke({
      args: ["spawn", "feature/resume-dirty"],
      cwd: root,
      monkeHome: home
    });

    expect(existsSync(depWorktree)).toBeTruthy();
    expect(existsSync(path.join(depWorktree, "local-scratch.txt"))).toBeFalsy();
    expect(resumed.stderr).toContain("1 uncommitted entry in");
    expect(resumed.stderr).toContain("was not carried");
  });
});
