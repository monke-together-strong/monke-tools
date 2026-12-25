import { existsSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { loadSessionState, saveSessionState } from "../src/session-state-store.ts";
import {
  createRepo,
  git,
  installGitShim,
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
    expect(adopted.stderr).toContain(
      "Default mt cleanup can remove it when the Session is eligible"
    );
    expect(adopted.stderr).toMatch(/stop attached process trees at least a day old/u);
    expect(adopted.stderr).toContain(
      "Later materialization failure does not undo recorded ownership."
    );

    const state = loadSessionState(home, root, SESSION);
    const depWorktree = path.join(home, "worktrees", "dep", SESSION);

    expect(state.repos.map((repo) => [repo.sourceRoot, repo.worktreePath])).toStrictEqual([
      [depRoot, depWorktree],
      [root, foreignPath]
    ]);
    expect(state.repos.every((repo) => repo.materializationStatus === "materialized")).toBe(true);
    expect(existsSync(path.join(foreignPath, ".bootstrapped"))).toBe(true);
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
    expect(existsSync(path.join(home, "worktrees", "root", SESSION))).toBe(false);

    // Re-materializing an already adopted worktree succeeds without repeating the adoption notice.
    const rematerialized = runMonke({ args: ["materialize"], cwd: foreignPath, monkeHome: home });
    expect(rematerialized.stderr).not.toContain("Adopting ");

    runMonke({ args: ["resources", "acquire"], cwd: foreignPath, monkeHome: home });

    const fromDep = runMonkeCapturingFailure({
      args: ["materialize"],
      cwd: depWorktree,
      monkeHome: home
    });

    expect(fromDep.error?.message).toContain(`belongs to Session ${SESSION} as a dependency`);
    expect(fromDep.error?.message).toContain(foreignPath);
  });

  it("creates missing dependency branches from Source HEAD when the dependency Source checkout is dirty", () => {
    const { depRoot, foreignPath, home, root } = createAdoptionFixture("adopt-dirty-dep");
    const depHeadFull = git(depRoot, ["rev-parse", "HEAD"]);
    write(depRoot, "scratch.ts", "console.log('local scratch');\n");
    write(depRoot, "db/notes.txt", "untracked\n");

    const adopted = runMonke({
      args: ["materialize"],
      cwd: foreignPath,
      monkeHome: home
    });

    const depWorktree = path.join(home, "worktrees", "dep", SESSION);
    expect(existsSync(depWorktree)).toBe(true);
    expect(git(depWorktree, ["rev-parse", "HEAD"])).toBe(depHeadFull);
    expect(existsSync(path.join(depWorktree, "scratch.ts"))).toBe(false);
    expect(existsSync(path.join(depWorktree, "db/notes.txt"))).toBe(false);
    expect(adopted.stderr).toContain("2 uncommitted entries");
    expect(adopted.stderr).toContain("were not carried");

    // A detached dependency Source HEAD formats as detached@<sha>, and one entry reads singular.
    rmSync(path.join(depRoot, "db/notes.txt"));
    const headSha = git(depRoot, ["rev-parse", "--short", "HEAD"]);
    git(depRoot, ["checkout", "--detach", "HEAD"]);
    const secondWorktree = path.join(path.dirname(foreignPath), "t3-second");
    git(root, ["worktree", "add", "-b", "feature/detached-dep", secondWorktree]);

    const second = runMonke({
      args: ["materialize"],
      cwd: secondWorktree,
      monkeHome: home
    });

    const secondDepWorktree = path.join(home, "worktrees", "dep", "feature/detached-dep");
    expect(git(secondDepWorktree, ["rev-parse", "HEAD"])).toBe(depHeadFull);
    expect(second.stderr).toContain(`detached@${headSha}; 1 uncommitted entry in `);
    expect(second.stderr).toContain(" was not carried.");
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

  it("names the Root repo checkout for retrying a dependency's pending dirty carry", () => {
    const { depRoot, home, root } = createAdoptionFixture("adopt-pending-dep-carry");
    const session = "dep-carry";
    const depWorktree = path.join(home, "worktrees", "dep", session);
    const binDirectory = path.join(path.dirname(root), "bin");
    write(depRoot, "notes.txt", "dependency notes\n");
    installGitShim(binDirectory, {
      failCommand: { args: `worktree add ${depWorktree} ${session}` }
    });

    const spawned = runMonkeCapturingFailure({
      args: ["spawn", session],
      binDirectory,
      cwd: root,
      monkeHome: home
    });

    expect(spawned.error?.message).toContain("injected Git failure");

    const result = runMonkeCapturingFailure({
      args: ["materialize"],
      cwd: path.join(home, "worktrees", "root", session),
      monkeHome: home
    });

    expect(result.error?.message).toContain(
      `pending dirty carry from ${depRoot}; retry mt spawn '${session}' from ${root} instead`
    );

    runMonke({ args: ["spawn", session], cwd: root, monkeHome: home });
    expect(read(depWorktree, "notes.txt")).toBe("dependency notes\n");
  });

  it("chops an adopted Session from inside its worktree and keeps the branches", () => {
    const { depRoot, foreignPath, home, root } = createAdoptionFixture("adopt-chop");
    const depWorktree = path.join(home, "worktrees", "dep", SESSION);
    runMonke({ args: ["materialize"], cwd: foreignPath, monkeHome: home });
    expect(existsSync(depWorktree)).toBe(true);

    const branchRef = `refs/heads/${SESSION}`;
    const rootHead = git(foreignPath, ["rev-parse", "HEAD"]);
    const depHead = git(depWorktree, ["rev-parse", "HEAD"]);
    runMonke({ args: ["chop", "--force"], cwd: foreignPath, monkeHome: home });

    expect(existsSync(foreignPath)).toBe(false);
    expect(existsSync(depWorktree)).toBe(false);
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

    expect(existsSync(path.join(home, "worktrees", "root", SESSION))).toBe(false);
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
    expect(existsSync(path.join(home, "sessions"))).toBe(false);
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

    const detachedResources = runMonkeCapturingFailure({
      args: ["resources", "acquire"],
      cwd: detachedPath,
      monkeHome: home
    });

    expect(detachedResources.error?.message).toContain(
      "Check out a branch in it, then run mt materialize there to adopt it."
    );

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
});
