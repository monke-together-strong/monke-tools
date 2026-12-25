import { ok } from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  checkoutResourceFile,
  CheckoutResourceStore,
  resourceOwner
} from "../src/checkout-resource-store.ts";
import { runCliAsync } from "../src/index.ts";
import { getSessionStateFilePath, saveSessionState } from "../src/session-state-store.ts";
import {
  explicitResourceSession,
  files,
  fixture,
  resourceSession,
  sandbox
} from "./global-cleanup-fixtures.ts";
import { ageWorktree, git, runMonke, write } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

describe("global Session cleanup resources and discovery", () => {
  it("reports an empty inventory for dry-run outside a repository without creating Monke home", async () => {
    const cwd = sandbox();
    const home = path.join(cwd, "absent");
    let stdout = "";

    const runtime = createTestRuntime({
      cwd,
      env: { GIT_CEILING_DIRECTORIES: path.dirname(cwd), MONKE_HOME: home },
      onStdout: (text) => {
        stdout += text;
      }
    });

    expect(() => runtime.exec("git", ["rev-parse", "--show-toplevel"])).toThrow(
      /not a git repository/u
    );
    await runCliAsync(["cleanup", "--dry-run", "--json"], runtime);
    expect(JSON.parse(stdout)).toMatchObject({
      dryRun: true,
      exitCode: 0,
      schemaVersion: 1,
      sessions: [],
      sources: [],
      summary: {
        registeredWorktrees: 0,
        removedWorktrees: 0,
        sessionsInspected: 0,
        sourcesInspected: 0,
        sourcesSkipped: 0,
        wouldRemoveWorktrees: 0
      },
      unownedWorktrees: []
    });
    expect(existsSync(home)).toBe(false);
  });

  it("reports explicitly acquired resources as their worktree becomes stale and then gone", async () => {
    const f = explicitResourceSession();
    const before = files(f.cwd);
    const live = await f.run(true);
    expect(live.error).toBeUndefined();
    expect(live.report.sessions[0]).toMatchObject({
      outcome: "would-clean",
      plannedActions: [
        { sourceRoot: f.root, step: "resource-release" },
        { step: "worktree-removal" },
        { step: "state-removal" }
      ]
    });
    expect(files(f.cwd)).toStrictEqual(before);

    async function expectRecoveryRequired() {
      const removed = files(f.cwd);
      const preview = await f.run(true);
      expect(preview.error).toBeUndefined();
      expect(preview.report.sessions[0]).toMatchObject({
        outcome: "skipped",
        reasons: [{ code: "resource-recovery-required" }]
      });
      expect(files(f.cwd)).toStrictEqual(removed);
      const execution = await f.run();
      expect(execution.report.sessions[0]?.outcome).toBe("skipped");
      expect(existsSync(path.join(f.root, "released"))).toBe(false);
      expect(existsSync(getSessionStateFilePath(f.home, f.root, "feature/resources"))).toBe(true);
    }

    rmSync(f.worktree, { recursive: true });
    await expectRecoveryRequired();
    git(f.root, ["worktree", "remove", "--force", f.worktree]);
    await expectRecoveryRequired();
  }, 30_000);

  it("recovers a resource-only Session from Source with saved outputs after a failed recovery", async () => {
    const f = explicitResourceSession();
    git(f.root, ["worktree", "remove", "--force", f.worktree]);

    const command =
      'test "$SLOT" = allocated && test "$PWD" = "$MONKE_SOURCE_ROOT" && test -f allow-recovery && printf "%s" "$MONKE_RESOURCE_OUTPUTS" > recovered';

    const args = [f.worktree, "--recover-with", command];
    const preview = await f.run(true, f.cwd, args);
    expect(preview.report.sessions[0]).toMatchObject({
      outcome: "would-clean",
      plannedActions: [{ command, step: "cleanup-command" }, { step: "state-removal" }]
    });

    const failed = await f.run(false, f.cwd, args);
    expect(failed.report.sessions[0]).toMatchObject({
      execution: { completedActions: [], retryCleanupActions: [{ command }] },
      outcome: "failed"
    });
    const retained = await f.run(true);
    expect(retained.report.sessions[0]?.readiness).toBe("resource-recovery-required");
    write(f.root, "allow-recovery", "yes");
    const recovered = await f.run(false, f.cwd, args);
    expect(recovered.error).toBeUndefined();
    expect(recovered.report.sessions[0]?.outcome).toBe("cleaned");
    expect(JSON.parse(readFileSync(path.join(f.root, "recovered"), "utf-8"))).toStrictEqual({
      SLOT: "allocated"
    });
    expect(existsSync(path.join(f.root, "released"))).toBe(false);
    expect(existsSync(checkoutResourceFile(f.home, f.root, f.worktree))).toBe(false);
  }, 30_000);

  it("reports only pending allocations after a partial release and resumes them in reverse order", async () => {
    const f = resourceSession({
      first: `import { appendFileSync } from "node:fs";
export function acquire() { return { FIRST: "one" }; }
export async function release({owner, outputs}) {
  if (outputs.FIRST !== "one") throw new Error("Wrong allocation");
  if (!await Bun.file(owner.sourceRoot + "/allow-release").exists()) throw new Error("Release unavailable");
  appendFileSync(owner.sourceRoot + "/releases", "first\\n");
}`,
      second: `import { appendFileSync } from "node:fs";
export function acquire() { return { SECOND: "two" }; }
export function release({owner, outputs}) {
  if (outputs.SECOND !== "two") throw new Error("Wrong allocation");
  appendFileSync(owner.sourceRoot + "/releases", "second\\n");
}`
    });

    const preview = await f.run(true);
    expect(preview.report.sessions[0]?.plannedActions[0]).toMatchObject({
      resources: [
        { name: "second", run: "second.ts" },
        { name: "first", run: "first.ts" }
      ],
      step: "resource-release"
    });
    const failure = await f.run();
    expect(failure.report.sessions[0]).toMatchObject({
      execution: {
        completedActions: [],
        remainingActions: [
          { resources: [{ name: "first" }], step: "resource-release" },
          { step: "worktree-removal" },
          { step: "state-removal" }
        ],
        retryCleanupActions: [{ resources: [{ name: "first" }], step: "resource-release" }],
        step: "resource-release"
      },
      outcome: "failed"
    });
    expect(existsSync(f.worktree)).toBe(true);
    expect(readFileSync(path.join(f.root, "releases"), "utf-8")).toBe("second\n");
    write(f.root, "allow-release", "yes");
    const retry = await f.run();
    expect(retry.error).toBeUndefined();
    expect(retry.report.sessions[0]).toMatchObject({
      execution: {
        completedActions: [
          { resources: [{ name: "first" }], step: "resource-release" },
          { step: "worktree-removal" },
          { step: "state-removal" }
        ]
      },
      outcome: "cleaned"
    });
    expect(readFileSync(path.join(f.root, "releases"), "utf-8")).toBe("second\nfirst\n");
  }, 30_000);

  it("requires recovery for a saved legacy module without an aggregate hook", async () => {
    const f = explicitResourceSession(true);
    git(f.root, ["worktree", "remove", "--force", f.worktree]);
    const preview = await f.run(true);
    expect(preview.report.sessions[0]?.readiness).toBe("resource-recovery-required");
    expect(() =>
      runMonke({ args: ["chop", "feature/resources"], cwd: f.root, monkeHome: f.home })
    ).toThrow("Session worktree is missing");
    runMonke({
      args: ["chop", "feature/resources", "--cleanup-from-source"],
      cwd: f.root,
      monkeHome: f.home
    });
    expect(readFileSync(path.join(f.root, "released"), "utf-8")).toBe("yes");
  }, 30_000);

  it("reports unreadable canonical resource records without changing them during inspection", async () => {
    const f = explicitResourceSession();
    const record = checkoutResourceFile(f.home, f.root, f.worktree);
    write(f.home, path.relative(f.home, record), "invalid JSON");
    const before = files(f.cwd);
    const preview = await f.run(true);
    expect(preview.report.sessions[0]).toMatchObject({
      inspectionFailed: true,
      outcome: "skipped",
      reasons: [{ code: "resource-state-unverified" }]
    });
    expect(files(f.cwd)).toStrictEqual(before);
  }, 30_000);

  it("discovers repositories without Sessions from repeatable Sources and canonicalizes checkout paths", async () => {
    const f = fixture();
    const [dependency] = f.sources;

    if (!dependency) {
      throw new Error("Missing fixture Source");
    }

    const worktree = path.join(f.cwd, "ordinary");
    git(f.root, ["worktree", "add", "-b", "ordinary", worktree]);
    const before = files(f.cwd);

    const preview = await f.run(true, f.cwd, [
      "--source",
      "root",
      "--source",
      dependency,
      "--source",
      worktree
    ]);

    expect(preview.error).toBeUndefined();
    expect(preview.report.sources).toStrictEqual([
      { sourceRoot: f.root, status: "inspected", worktreeCount: 1 },
      { sourceRoot: f.sources[0], status: "inspected", worktreeCount: 0 }
    ]);
    expect(preview.report.summary).toMatchObject({
      registeredWorktrees: 1,
      removedWorktrees: 0,
      sessionsInspected: 0,
      sourcesInspected: 2,
      sourcesSkipped: 0,
      wouldRemoveWorktrees: 0
    });
    expect(preview.report.unownedWorktrees).toContainEqual(
      expect.objectContaining({ worktreePath: worktree })
    );
    expect(files(f.cwd)).toStrictEqual(before);
    expect(existsSync(f.home)).toBe(false);
  });

  it.each(["missing", "unavailable"])(
    "prevents all cleanup effects when a requested Source is %s",
    async (status) => {
      const f = fixture();
      const state = f.addSession("feature/keep");
      const source = path.join(f.cwd, "invalid-source");

      if (status === "unavailable") {
        mkdirSync(source);
      }

      const result = await f.run(false, f.cwd, ["--source", source]);
      expect(result.error).toBeDefined();
      expect(result.report.globalFailure).toContain("Cannot inspect requested Source");
      expect(result.report.sources).toContainEqual({
        sourceRoot: source,
        status,
        worktreeCount: null
      });
      expect(result.report.summary).toMatchObject({ removedWorktrees: 0, sourcesSkipped: 1 });
      expect(state.repos.every((repo) => existsSync(repo.worktreePath))).toBe(true);
      expect(existsSync(getSessionStateFilePath(f.home, state.rootSourceRoot, state.session))).toBe(
        true
      );
    }
  );

  it.each([
    ["   ", "non-empty recovery command"],
    ["true", "explicit worktree targets"]
  ])("rejects unscoped or empty recovery commands: %j", async (command, message) => {
    const f = fixture();
    const state = f.addSession("feature/keep-resources");
    await expect(runCliAsync(["cleanup", "--recover-with", command], f.runtime)).rejects.toThrow(
      message
    );
    expect(state.repos.every((repo) => existsSync(repo.worktreePath))).toBe(true);
  });

  it("selects a Session whose recorded member path is lexically equivalent to the target", async () => {
    const f = fixture();
    const state = f.addSession("feature/equivalent-target");
    const untouched = f.addSession("feature/untouched");
    const [member] = state.repos;
    ok(member);
    const target = member.worktreePath;
    member.worktreePath = `${path.dirname(target)}/./${path.basename(target)}`;
    saveSessionState(f.home, state);

    const result = await f.run(false, f.cwd, [target, "--source", f.root]);

    expect(result.error).toBeUndefined();
    expect(result.report.sessions).toHaveLength(1);
    expect(result.report.sessions[0]?.outcome).toBe("cleaned");
    expect(state.repos.every((repo) => !existsSync(repo.worktreePath))).toBe(true);
    expect(untouched.repos.every((repo) => existsSync(repo.worktreePath))).toBe(true);
  }, 15_000);

  it("reports missing cleanup worktrees and runs explicitly selected recovery with saved resources", async () => {
    const f = fixture();
    const state = f.addSession("feature/recover");
    const root = state.repos.at(-1);
    ok(root);
    root.cleanupCommand = "exit 99";
    saveSessionState(f.home, state);
    new CheckoutResourceStore(f.home).save({
      owner: resourceOwner(root.sourceRoot, root.worktreePath, state.session),
      resourceCommandOutputs: [],
      resourceValues: [{ env: "RESOURCE_ID", value: "owned-resource" }],
      version: 1
    });
    git(root.sourceRoot, ["worktree", "remove", root.worktreePath]);
    const preview = await f.run(true);
    expect(preview.report.sessions[0]).toMatchObject({
      outcome: "skipped",
      reasons: [{ code: "resource-recovery-required" }]
    });

    const command =
      'test "$RESOURCE_ID" != "owned-resource" || printf "%s" "$MONKE_WORKTREE_PATH" > recovery.txt';

    const result = await f.run(false, f.cwd, [root.worktreePath, "--recover-with", command]);
    expect(result.error).toBeUndefined();
    expect(result.report.sessions[0]?.outcome).toBe("cleaned");
    expect(readFileSync(path.join(root.sourceRoot, "recovery.txt"), "utf-8")).toBe(
      root.worktreePath
    );
    expect(existsSync(state.repos[0]?.worktreePath ?? "")).toBe(false);
  }, 15_000);

  it("archives untracked files before removal and keeps tracked edits blocked", async () => {
    const f = fixture();
    const [source] = f.sources;
    ok(source);
    const state = f.addSession("feature/notes", source);
    const [member] = state.repos;
    ok(member);
    write(member.worktreePath, "notes/research.md", "unique research\n");
    const blocked = f.addSession("feature/unfinished", source);
    const [blockedMember] = blocked.repos;
    ok(blockedMember);
    write(blockedMember.worktreePath, "tracked.txt", "unfinished tracked edit\n");
    const before = files(f.cwd);
    const plain = await f.run(true);
    expect(
      plain.report.sessions.find((session) => session.session === state.session)?.readiness
    ).toBe("archive-required");
    const preview = await f.run(true, f.cwd, ["--archive-untracked"]);
    expect(preview.report.sessions.find((s) => s.session === state.session)?.outcome).toBe(
      "would-clean"
    );
    expect(files(f.cwd)).toStrictEqual(before);
    const result = await f.run(false, f.cwd, ["--archive-untracked"]);
    expect(result.error).toBeUndefined();
    expect(existsSync(member.worktreePath)).toBe(false);
    expect(existsSync(blockedMember.worktreePath)).toBe(true);
    const archives = path.join(f.home, "archives", "cleanup");
    const manifests = readdirSync(archives).map((name) => path.join(archives, name));
    expect(manifests).toHaveLength(1);
    const [archive] = manifests;
    ok(archive);
    expect(readFileSync(path.join(archive, "files", "notes/research.md"), "utf-8")).toBe(
      "unique research\n"
    );
    expect(JSON.parse(readFileSync(path.join(archive, "manifest.json"), "utf-8"))).toMatchObject({
      worktreePath: member.worktreePath
    });
  }, 15_000);

  it("selectively removes audited ordinary worktrees and retains detached HEADs", async () => {
    const f = fixture();
    f.addSession("feature/keep");
    const selected = path.join(f.cwd, "selected");
    const untouched = path.join(f.cwd, "untouched");
    git(f.root, ["worktree", "add", "--detach", selected]);
    git(f.root, ["worktree", "add", "-b", "ordinary", untouched]);
    const dirty = path.join(f.cwd, "dirty");
    git(f.root, ["worktree", "add", "-b", "dirty", dirty]);
    write(dirty, "unfinished.txt", "keep me");
    ageWorktree(selected);
    const head = git(selected, ["rev-parse", "HEAD"]);

    const result = await f.run(false, f.cwd, [
      selected,
      dirty,
      "--include-unowned",
      "--recover-with",
      "true"
    ]);

    expect(result.error).toBeUndefined();
    expect(existsSync(selected)).toBe(false);
    expect(existsSync(untouched)).toBe(true);
    expect(result.report.unownedWorktrees).toContainEqual(
      expect.objectContaining({
        outcome: "skipped",
        reason: "dirty-worktree",
        worktreePath: dirty
      })
    );
    expect(readFileSync(path.join(dirty, "unfinished.txt"), "utf-8")).toBe("keep me");
    expect(git(f.root, ["rev-parse", `refs/monke/retained/${head}`])).toBe(head);
    expect(result.report.unownedWorktrees).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({ outcome: "cleaned", worktreePath: selected })
      ])
    );
  }, 15_000);

  it("treats a missing Source as a settled skip, not an inspection error", async () => {
    const f = fixture();
    const [missing] = f.sources;

    if (!missing) {
      throw new Error("Missing fixture Source");
    }

    const clean = f.addSession("feature/clean");
    saveSessionState(f.home, {
      ...clean,
      repos: clean.repos.filter((repo) => repo.sourceRoot === f.root)
    });
    const dead = f.addSession("feature/dead", missing);
    rmSync(missing, { force: true, recursive: true });
    const preview = await f.run(true);
    expect(preview.error).toBeUndefined();
    expect(preview.report.exitCode).toBe(0);
    expect(preview.report.unavailableSources).toStrictEqual([]);
    expect(preview.report.sources).toContainEqual({
      sourceRoot: missing,
      status: "missing",
      worktreeCount: null
    });
    const row = preview.report.sessions.find((session) => session.session === dead.session);
    expect(row?.outcome).toBe("skipped");
    expect(row?.inspectionFailed).toBe(false);
    expect(row?.reasons.map((reason) => reason.code)).toStrictEqual(["source-missing"]);
    expect(row?.members[0]?.checks.local.status).toBe("blocked");
    const result = await f.run();
    expect(result.error).toBeUndefined();
    expect(
      result.report.sessions.find((session) => session.session === clean.session)?.outcome
    ).toBe("cleaned");
    expect(existsSync(getSessionStateFilePath(f.home, dead.rootSourceRoot, dead.session))).toBe(
      true
    );
  }, 30_000);

  it("retains Sessions for an unavailable Source until overlap can be ruled out", async () => {
    const f = fixture();
    const state = f.addSession("feature/available");
    const [missing] = f.sources;

    if (!missing) {
      throw new Error("Missing fixture Source");
    }

    const unavailable = f.addSession("feature/unavailable", missing);
    saveSessionState(f.home, {
      ...state,
      repos: state.repos.filter((repo) => repo.sourceRoot === f.root)
    });
    rmSync(path.join(missing, ".git"), { force: true, recursive: true });
    const result = await f.run();
    expect(result.report.sessions.find((row) => row.session === state.session)?.outcome).toBe(
      "skipped"
    );
    expect(result.report.sessions.find((row) => row.session === unavailable.session)?.outcome).toBe(
      "skipped"
    );
    expect(result.report.exitCode).toBe(1);
  }, 30_000);

  it("does not let a waiting operation's reclaim marker invalidate or strand cleanup's own lock", async () => {
    const f = fixture();
    f.addSession("feature/contended");
    const original = f.runtime.execAsync;
    f.runtime.execAsync = async (command, args, options) => {
      const result = await original(command, args, options);
      mkdirSync(path.join(f.home, "lock.reclaim"), { recursive: true });

      return result;
    };

    const result = await f.run();
    expect(result.error).toBeUndefined();
    expect(result.report.sessions[0]?.outcome).toBe("cleaned");
    expect(existsSync(path.join(f.home, "lock"))).toBe(false);
    expect(existsSync(path.join(f.home, "lock.reclaim"))).toBe(true);
  }, 30_000);

  it("does not hide unknown member evidence behind dirty or held Sessions in either mode", async () => {
    const f = fixture();
    const dirty = f.addSession("feature/dirty");
    const held = f.addSession("feature/held");
    const [dependency] = dirty.repos;
    ok(dependency);
    write(dependency.worktreePath, "tracked.txt", "unfinished\n");
    saveSessionState(f.home, { ...held, cleanupHold: true });
    const original = f.runtime.execAsync;
    f.runtime.execAsync = (command, args, options) => {
      if (args?.[1]?.includes("owner/root")) {
        throw new Error("GitHub unavailable");
      }

      return original(command, args, options);
    };

    const preview = await f.run(true);
    const execution = await f.run();

    for (const { report } of [preview, execution]) {
      expect(report.exitCode).toBe(1);
      expect(report.sessions).toMatchObject([
        { inspectionFailed: true, outcome: "skipped" },
        { inspectionFailed: true, outcome: "skipped" }
      ]);
    }

    for (const repo of [...dirty.repos, ...held.repos]) {
      expect(existsSync(repo.worktreePath)).toBe(true);
    }
  }, 30_000);
});
