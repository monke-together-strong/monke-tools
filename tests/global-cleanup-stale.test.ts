import { ok } from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import { runCliAsync } from "../src/index.ts";
import { getSessionStateFilePath, saveSessionState } from "../src/session-state-store.ts";
import {
  alive,
  files,
  fixture,
  preserveForwardBundle,
  processIn
} from "./global-cleanup-fixtures.ts";
import { ageWorktree, createRepo, git, write } from "./helpers.ts";
import { beforeEachGit } from "./runtime-fixture.ts";

describe("global Session cleanup stale registrations and preview", () => {
  it("prunes only selected stale registrations, preserving their unmerged branches", async () => {
    const f = fixture();
    const selected = path.join(f.cwd, "stale");
    const untouched = path.join(f.cwd, "other-stale");
    git(f.root, ["worktree", "add", "-b", "unmerged", selected]);
    write(selected, "unique.txt", "committed work must survive\n");
    git(selected, ["add", "."]);
    git(selected, ["commit", "-m", "unfinished task"]);
    const head = git(selected, ["rev-parse", "HEAD"]);
    git(f.root, ["worktree", "add", "-b", "untouched", untouched]);
    rmSync(selected, { recursive: true });
    rmSync(untouched, { recursive: true });
    const before = files(f.cwd);
    const args = [selected, "--include-unowned"];
    const preview = await f.run(true, f.root, args);
    expect(preview.error).toBeUndefined();
    expect(preview.report.unownedWorktrees).toContainEqual(
      expect.objectContaining({
        outcome: "would-clean",
        reason: "stale-registration",
        worktreePath: selected
      })
    );
    expect(files(f.cwd)).toStrictEqual(before);
    const result = await f.run(false, f.root, args);
    expect(result.error).toBeUndefined();
    expect(result.report.unownedWorktrees).toContainEqual(
      expect.objectContaining({
        outcome: "cleaned",
        reason: "stale-registration",
        worktreePath: selected
      })
    );
    expect(git(f.root, ["worktree", "list", "--porcelain"])).not.toContain(selected);
    expect(git(f.root, ["worktree", "list", "--porcelain"])).toContain(untouched);
    expect(git(f.root, ["rev-parse", "unmerged"])).toBe(head);
  }, 15_000);

  it("retains unsafe stale registrations and reports each blocker in the same inventory", async () => {
    const f = fixture();

    function checkout(name: string) {
      const dir = path.join(f.cwd, name);
      git(f.root, ["worktree", "add", "-b", name, dir]);

      return dir;
    }

    const staged = checkout("staged");
    write(staged, "tracked.txt", "unique staged work\n");
    git(staged, ["add", "."]);
    const intent = checkout("intent");
    write(intent, "new.txt", "pending work\n");
    git(intent, ["add", "--intent-to-add", "new.txt"]);
    const hidden = checkout("hidden");
    git(hidden, ["update-index", "--assume-unchanged", "tracked.txt"]);
    const locked = checkout("locked");
    git(f.root, ["worktree", "lock", locked]);
    const detached = checkout("detached");
    git(detached, ["checkout", "--detach"]);
    const operation = checkout("operation");
    const missing = checkout("missing");
    const busy = checkout("busy");
    processIn(busy, false);

    const blockers = new Map([
      [staged, `Stale registration has staged changes: ${staged}`],
      [intent, `Stale registration has staged changes: ${intent}`],
      [hidden, "hidden index entries"],
      [locked, "preserved branch"],
      [detached, "preserved branch"],
      [operation, "recovery metadata"],
      [missing, "/index"],
      [busy, "Stale registration still has running processes"]
    ]);

    const admin = (dir: string) => git(dir, ["rev-parse", "--absolute-git-dir"]);
    const stagedIndex = admin(staged);
    write(admin(operation), "MERGE_HEAD", git(operation, ["rev-parse", "HEAD"]));
    const missingIndex = path.join(admin(missing), "index");

    const registrations = Array.from(blockers, ([dir, reason]) => ({
      dir,
      reason,
      registration: admin(dir)
    }));

    for (const { dir } of registrations) {
      rmSync(dir, { recursive: true });
    }

    rmSync(missingIndex);
    const result = await f.run(false, f.root, [...blockers.keys(), "--include-unowned"]);
    const list = git(f.root, ["worktree", "list", "--porcelain"]);

    for (const { dir, reason, registration } of registrations) {
      const row = result.report.unownedWorktrees.find((entry) => entry.worktreePath === dir);
      expect(row?.outcome).toBe("skipped");
      expect(row?.reason).toContain(reason);
      expect(list).toContain(dir);
      expect(existsSync(registration)).toBe(true);
    }

    expect(git(f.root, [`--git-dir=${stagedIndex}`, "show", ":tracked.txt"])).toBe(
      "unique staged work"
    );
  }, 15_000);

  it("retains a reappearing checkout during stale registration inspection", async () => {
    const f = fixture();
    const selected = path.join(f.cwd, "stale");
    git(f.root, ["worktree", "add", "-b", "unfinished", selected]);
    const admin = git(selected, ["rev-parse", "--absolute-git-dir"]);
    rmSync(selected, { recursive: true });
    const original = f.runtime.exec;
    f.runtime.exec = (command, args, options) => {
      const result = original(command, args, options);

      if (command === "git" && args?.includes("diff") && args.includes("--cached")) {
        write(selected, "new.txt", "a new checkout owns this path\n");
      }

      return result;
    };

    const result = await f.run(false, f.root, [selected, "--include-unowned"]);
    expect(git(f.root, ["worktree", "list", "--porcelain"])).toContain(selected);
    expect(existsSync(admin)).toBe(true);
    expect(result.report.unownedWorktrees).toContainEqual(
      expect.objectContaining({
        outcome: "skipped",
        reason: `Stale worktree path reappeared: ${selected}`,
        worktreePath: selected
      })
    );
    expect(readFileSync(path.join(selected, "new.txt"), "utf-8")).toBe(
      "a new checkout owns this path\n"
    );
  }, 15_000);

  it.each(["remove", "mode"])(
    "retains worktrees when a cleanup hook corrupts their required archive: %s",
    async (corruption) => {
      const f = fixture();
      const state = f.addSession("feature/archive-failure");
      const [member] = state.repos;
      const root = state.repos.at(-1);
      ok(member && root);
      write(member.worktreePath, "notes.md", "must survive\n");
      root.cleanupCommand =
        corruption === "remove"
          ? `rm -rf '${path.join(f.home, "archives")}'`
          : `chmod +x '${path.join(f.home, "archives", "cleanup")}'/archive-*/files/notes.md`;
      saveSessionState(f.home, state);
      const result = await f.run(false, f.cwd, ["--archive-untracked"]);
      expect(result.report.sessions[0]?.outcome).toBe("failed");
      expect(readFileSync(path.join(member.worktreePath, "notes.md"), "utf-8")).toBe(
        "must survive\n"
      );
      expect(existsSync(root.worktreePath)).toBe(true);
      expect(existsSync(getSessionStateFilePath(f.home, state.rootSourceRoot, state.session))).toBe(
        true
      );
    },
    15_000
  );

  it.each([
    "worktree",
    "source",
    "worktree-after-recovery",
    "source-unavailable",
    "worktree-unavailable"
  ])("retains a cross-repository nested %s during ordinary cleanup", async (kind) => {
    const f = fixture();
    const selected = path.join(f.cwd, "ordinary-parent");
    const nested = path.join(selected, "nested");
    const [dependency] = f.sources;
    ok(dependency);
    write(f.root, ".git/info/exclude", "nested/\n");
    git(f.root, ["worktree", "add", "-b", "ordinary", selected]);
    ageWorktree(selected);

    const createNested = () => {
      if (kind.startsWith("source")) {
        createRepo(nested, { "tracked.txt": "nested source" });
      } else {
        git(dependency, ["worktree", "add", "-b", "nested", nested]);
      }

      write(nested, "unfinished.txt", "unique work");
    };

    if (kind === "worktree-after-recovery") {
      const original = f.runtime.exec;
      f.runtime.exec = (command, args, options) => {
        const result = original(command, args, options);

        if (command === "sh" && args?.[1] === "true") {
          createNested();
        }

        return result;
      };
    } else {
      createNested();
    }

    const invocation = kind.startsWith("source") ? nested : dependency;

    if (kind.endsWith("unavailable")) {
      beforeEachGit(f.runtime, (args, cwd) => {
        if (cwd === invocation && args.includes("worktree") && args.includes("list")) {
          throw new Error("Known Source registration inspection failed");
        }
      });
    }

    const result = await f.run(false, invocation, [
      selected,
      "--include-unowned",
      "--recover-with",
      "true"
    ]);

    expect(result.report.unavailableSources).toStrictEqual(
      kind.endsWith("unavailable") ? [invocation] : []
    );
    expect(existsSync(selected)).toBe(true);
    expect(readFileSync(path.join(nested, "unfinished.txt"), "utf-8")).toBe("unique work");
    expect(result.report.unownedWorktrees).not.toContainEqual(
      expect.objectContaining({
        outcome: "cleaned",
        worktreePath: selected
      })
    );
  });

  it("preserves recovery metadata while removing only clean stale Session registrations", async () => {
    const f = fixture();
    const [source] = f.sources;
    ok(source);

    const registrations = ["staged", "detached", "operation", "clean"].map((kind) => {
      const state = f.addSession(`feature/${kind}`, source);
      const [repo] = state.repos;
      ok(repo);
      const admin = git(repo.worktreePath, ["rev-parse", "--absolute-git-dir"]);

      if (kind === "staged") {
        write(repo.worktreePath, "unique.txt", "recoverable work");
        git(repo.worktreePath, ["add", "unique.txt"]);
      } else if (kind === "detached") {
        git(repo.worktreePath, ["checkout", "--detach"]);
      } else if (kind === "operation") {
        write(admin, "MERGE_HEAD", git(repo.worktreePath, ["rev-parse", "HEAD"]));
      }

      rmSync(repo.worktreePath, { recursive: true });

      return { admin, retained: kind !== "clean", session: state.session };
    });

    const result = await f.run();

    for (const { admin, retained, session } of registrations) {
      expect(existsSync(admin)).toBe(retained);
      expect(existsSync(getSessionStateFilePath(f.home, source, session))).toBe(retained);
      const row = result.report.sessions.find((entry) => entry.session === session);
      expect(row?.outcome).toBe(retained ? "skipped" : "cleaned");
      expect(row?.reasons).toMatchObject([
        { code: retained ? "member-identity-unverified" : "owned-worktrees-gone" }
      ]);
    }
  }, 15_000);

  it("retains a stale Session index changed by recovery", async () => {
    const f = fixture();
    const state = f.addSession("feature/stale-index-race");
    const [repo] = state.repos;
    ok(repo);
    const admin = git(repo.worktreePath, ["rev-parse", "--absolute-git-dir"]);
    write(repo.sourceRoot, "recovery.txt", "recoverable work");
    const blob = git(repo.sourceRoot, ["hash-object", "-w", "recovery.txt"]);
    rmSync(repo.worktreePath, { recursive: true });
    const original = f.runtime.exec;
    f.runtime.exec = (command, args, options) => {
      const result = original(command, args, options);

      if (command === "sh" && args?.[1] === "true") {
        git(repo.sourceRoot, [
          `--git-dir=${admin}`,
          "update-index",
          "--add",
          "--cacheinfo",
          `100644,${blob},unique.txt`
        ]);
      }

      return result;
    };

    const result = await f.run(false, f.cwd, [repo.worktreePath, "--recover-with", "true"]);
    expect(result.report.sessions[0]?.outcome).toBe("failed");
    expect(git(repo.sourceRoot, [`--git-dir=${admin}`, "show", ":unique.txt"])).toBe(
      "recoverable work"
    );
    expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBe(true);
    expect(existsSync(state.repos.at(-1)?.worktreePath ?? "")).toBe(true);
  });

  it.each(["source", "worktree"])(
    "retains a nested %s during Session cleanup when its Source cannot be inspected",
    async (kind) => {
      const f = fixture();
      const state = f.addSession("feature/unknown-overlap");
      state.repos = state.repos.filter((repo) => repo.sourceRoot === f.root);
      saveSessionState(f.home, state);
      const root = state.repos.at(-1);
      const [dependency] = f.sources;
      ok(root && dependency);
      const nested = path.join(root.worktreePath, "nested");
      write(f.root, ".git/info/exclude", "nested/\n");

      if (kind === "source") {
        createRepo(nested, { "tracked.txt": "nested source" });
      } else {
        git(dependency, ["worktree", "add", "-b", "nested", nested]);
      }

      write(nested, "unfinished.txt", "unique work");
      const invocation = kind === "source" ? nested : dependency;
      beforeEachGit(f.runtime, (args, cwd) => {
        if (cwd === invocation && args.includes("worktree") && args.includes("list")) {
          throw new Error("Known Source registration inspection failed");
        }
      });

      const result = await f.run(false, invocation, [root.worktreePath]);
      expect(readFileSync(path.join(nested, "unfinished.txt"), "utf-8")).toBe("unique work");
      expect(result.report.sessions[0]?.outcome).toBe("skipped");
      expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBe(true);
    }
  );

  it("retains recent Ordinary processes and runs recovery only in a previously idle worktree", async () => {
    const f = fixture();
    const busy = path.join(f.cwd, "busy");
    const idle = path.join(f.cwd, "idle");
    git(f.root, ["worktree", "add", "-b", "busy", busy]);
    git(f.root, ["worktree", "add", "-b", "idle", idle]);
    ageWorktree(busy);
    ageWorktree(idle);
    const busyPid = processIn(busy, true);
    let newPid: number | undefined;
    const original = f.runtime.exec;
    const recovery = 'echo "$MONKE_SESSION" >> recovered';
    f.runtime.exec = (command, args, options) => {
      const result = original(command, args, options);

      if (command === "sh" && args?.[1] === recovery && options?.env?.MONKE_SESSION === "idle") {
        newPid = processIn(idle, true);
      }

      return result;
    };

    const result = await f.run(false, f.cwd, [
      busy,
      idle,
      "--include-unowned",
      "--recover-with",
      recovery
    ]);

    expect(readFileSync(path.join(f.root, "recovered"), "utf-8")).toBe("idle\n");
    expect(result.report.unownedWorktrees).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({ outcome: "skipped", worktreePath: busy }),
        expect.objectContaining({ outcome: "failed", worktreePath: idle })
      ])
    );
    expect(existsSync(busy)).toBe(true);
    expect(existsSync(idle)).toBe(true);
    expect(alive(busyPid)).toBe(true);
    ok(newPid !== undefined);
    expect(alive(newPid)).toBe(true);
  }, 15_000);

  it("retains an open PR blocker in archive readiness even with a missing sibling", async () => {
    const f = fixture();
    const active = f.addSession("feature/active");
    const missing = f.addSession("feature/missing");
    const [dependency] = missing.repos;
    ok(dependency);
    git(dependency.sourceRoot, ["worktree", "remove", dependency.worktreePath]);
    dependency.cleanupCommand = "true";
    saveSessionState(f.home, missing);

    const roots = [active, missing].map((state) => {
      const root = state.repos.at(-1);
      ok(root);
      write(root.worktreePath, "notes.md", "untracked notes");

      return root.worktreePath;
    });

    const original = f.runtime.execAsync;
    f.runtime.execAsync = async (command, args, options) => {
      const result = await original(command, args, options);

      return args?.[1]?.includes("/pulls?")
        ? { ...result, stdout: result.stdout.replaceAll('"state":"closed"', '"state":"open"') }
        : result;
    };

    const preview = await f.run(true);
    expect(preview.report.sessions).toHaveLength(2);

    for (const row of preview.report.sessions) {
      expect(row.readiness).toBe("blocked");
      expect(row.members.at(-1)?.checks.committedWork).toMatchObject({
        code: "open-pr",
        status: "blocked"
      });
    }

    expect(roots.every((dir) => existsSync(dir))).toBe(true);
  }, 15_000);

  it.each([false, true])(
    "retains sanitized authentication diagnostics for ordinary worktrees, dirty=%s",
    async (dirty) => {
      const f = fixture();
      const selected = path.join(f.cwd, "ordinary");
      git(f.root, ["worktree", "add", "-b", "ordinary", selected]);
      ageWorktree(selected);
      const secret = "synthetic-credential-must-not-appear";
      const { execAsync } = f.runtime;
      f.runtime.execAsync = async (command, args, options) => {
        if (command === "git") {
          return await execAsync(command, args, options);
        }

        if (dirty) {
          write(selected, "notes.md", "arrived during lookup\n");
        }

        return {
          exitCode: 1,
          stderr: `gh auth login\nAuthorization: Bearer ${secret}`,
          stdout: secret
        };
      };

      const args = [selected, "--include-unowned"];
      const result = await f.run(false, f.cwd, args);
      expect(result.report.unownedWorktrees).toContainEqual(
        expect.objectContaining({
          eligible: false,
          outcome: "skipped",
          reason: dirty ? "dirty-worktree" : "repository-unavailable"
        })
      );

      const notes = path.join(selected, "notes.md");
      expect(existsSync(notes) ? readFileSync(notes, "utf-8") : null).toBe(
        dirty ? "arrived during lookup\n" : null
      );
      rmSync(notes, { force: true });

      let text = "";
      await runCliAsync(["cleanup", "--dry-run", ...args], {
        ...f.runtime,
        writeStdout: (chunk) => {
          text += chunk;
        }
      });

      for (const output of [JSON.stringify(result.report), text]) {
        expect(output).toContain("authentication");
        expect(output).toContain("gh ");
        expect(output).not.toContain(secret);
        expect(output).not.toContain("Authorization:");
      }

      expect(existsSync(selected)).toBe(true);
    }
  );

  it.each(["exit 23", 'printf "new work" > "$MONKE_WORKTREE_PATH/new.txt"'])(
    "retains ordinary worktrees after unsuccessful recovery: %s",
    async (command) => {
      const f = fixture();
      const selected = path.join(f.cwd, "ordinary-recovery");
      git(f.root, ["worktree", "add", "-b", "ordinary", selected]);
      ageWorktree(selected);

      const result = await f.run(false, f.cwd, [
        selected,
        "--include-unowned",
        "--recover-with",
        command
      ]);

      expect(existsSync(selected)).toBe(true);
      expect(result.report.unownedWorktrees).toStrictEqual(
        expect.arrayContaining([
          expect.objectContaining({ outcome: "failed", worktreePath: selected })
        ])
      );
    },
    15_000
  );

  it("keeps global preview immutable and cleans whole Sessions across Roots on execution, preserving branches and unowned worktrees", async () => {
    const f = fixture();
    expect(() => f.runtime.exec("git", ["rev-parse", "--show-toplevel"])).toThrow(
      /not a git repository/u
    );
    const a = f.addSession("feature/a");
    const b = f.addSession("feature/b", f.sources[0]);
    const tips = new Map(f.sources.map((source) => [source, git(source, ["rev-parse", "HEAD"])]));

    for (const source of f.sources) {
      git(source, ["commit", "--allow-empty", "-m", "advance main beyond the Session branches"]);
    }

    const unowned = path.join(f.cwd, "ordinary");
    git(f.root, ["worktree", "add", "-b", "ordinary", unowned]);
    const before = files(f.cwd);
    const preview = await f.run(true, f.cwd, ["--source", f.root]);
    expect(preview.error).toBeUndefined();
    expect(preview.report.sessions.map((row: { outcome: string }) => row.outcome)).toStrictEqual([
      "would-clean",
      "would-clean"
    ]);
    expect(preview.report.unownedWorktrees).toHaveLength(1);
    expect(preview.report.summary).toMatchObject({
      registeredWorktrees: 4,
      sourcesInspected: 2,
      wouldRemoveWorktrees: 3
    });
    expect(files(f.cwd)).toStrictEqual(before);
    const result = await f.run(false, f.cwd, ["--source", f.root]);
    expect(result.error).toBeUndefined();
    expect(result.report.sessions.map((row: { outcome: string }) => row.outcome)).toStrictEqual([
      "cleaned",
      "cleaned"
    ]);
    expect(result.report.summary).toMatchObject({ registeredWorktrees: 4, removedWorktrees: 3 });

    for (const state of [a, b]) {
      expect(existsSync(getSessionStateFilePath(f.home, state.rootSourceRoot, state.session))).toBe(
        false
      );

      for (const repo of state.repos) {
        expect(existsSync(repo.worktreePath)).toBe(false);
        expect(git(repo.sourceRoot, ["rev-parse", "--verify", state.session])).toBe(
          tips.get(repo.sourceRoot)
        );
      }
    }

    expect(existsSync(unowned)).toBe(true);
  }, 30_000);

  it("leads human output with a summary and hides skipped Sessions with --eligible", async () => {
    const f = fixture();
    f.addSession("feature/clean");
    const blocked = f.addSession("feature/blocked");
    const [dependency] = blocked.repos;

    if (!dependency) {
      throw new Error("Missing dependency");
    }

    write(dependency.worktreePath, "tracked.txt", "unfinished\n");
    let stdout = "";

    const runtime = {
      ...f.runtime,
      writeStdout(text: string) {
        stdout += text;
      }
    };

    await runCliAsync(["cleanup", "--dry-run"], runtime);
    const [summary] = stdout.split("\n");
    expect(summary).toBe(
      "Inspected 2 Source checkouts, 4 registered worktrees, 2 Sessions: 1 would clean, 1 skipped (would remove 2 worktrees)"
    );
    expect(stdout).toContain("Skipped: root / feature/blocked");
    expect(stdout).toContain("       M tracked.txt");
    stdout = "";
    await runCliAsync(["cleanup", "--dry-run", "--eligible"], runtime);
    expect(stdout).toContain("Would clean: root / feature/clean");
    expect(stdout).not.toContain("Skipped:");
  }, 30_000);

  it("skips the whole Session before any effect when a sibling is clean or preserved but another is dirty", async () => {
    const f = fixture();
    const clean = f.addSession("feature/clean");
    const preserved = f.addSession("feature/preserved");
    preserveForwardBundle(preserved);

    for (const state of [clean, preserved]) {
      const [dependency] = state.repos;
      ok(dependency);
      write(dependency.worktreePath, "tracked.txt", "unfinished\n");
    }

    const before = files(f.cwd);
    const result = await f.run();
    expect(result.error).toBeUndefined();
    expect(result.report.sessions.map((row) => row.outcome)).toStrictEqual(["skipped", "skipped"]);

    for (const repo of [...clean.repos, ...preserved.repos]) {
      expect(existsSync(repo.worktreePath)).toBe(true);
    }

    // Ignore Monke home here because execution can create its lock there.
    const after = files(f.cwd);
    expect({ ...after, home: before.home }).toStrictEqual(before);
  }, 30_000);

  it("blocks execution on foreign locks and leaves them untouched in dry-run", async () => {
    const f = fixture();
    const state = f.addSession("feature/locked");
    const contents = JSON.stringify({ acquiredAt: Date.now(), pid: process.ppid });
    write(f.home, "lock", contents);
    const before = files(f.cwd);
    const preview = await f.run(true);
    expect(preview.report.exitCode).toBe(1);
    expect(files(f.cwd)).toStrictEqual(before);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] }).setTimerTickMode("nextTimerAsync");

    try {
      const result = await f.run();
      expect(result.report.globalFailure).toContain("Timed out waiting for lock");
    } finally {
      vi.useRealTimers();
    }

    expect(readFileSync(path.join(f.home, "lock"), "utf-8")).toBe(contents);

    for (const repo of state.repos) {
      expect(existsSync(repo.worktreePath)).toBe(true);
    }
  }, 30_000);

  it("stops the run after losing the acquired lock without deleting its replacement", async () => {
    const f = fixture();
    const state = f.addSession("feature/replaced-lock");
    const original = f.runtime.execAsync;
    f.runtime.execAsync = async (command, args, options) => {
      const result = await original(command, args, options);
      write(f.home, "lock", "replacement lock");

      return result;
    };

    const result = await f.run();
    expect(result.report.globalFailure).toContain("lock ownership lost");
    expect(readFileSync(path.join(f.home, "lock"), "utf-8")).toBe("replacement lock");

    for (const repo of state.repos) {
      expect(existsSync(repo.worktreePath)).toBe(true);
    }
  }, 30_000);

  it("fails the run after losing the lock while finalizing the last Session", async () => {
    const f = fixture();
    const state = f.addSession("feature/late-lock-loss");
    const original = f.runtime.exec;
    f.runtime.exec = (command, args, options) => {
      const result = original(command, args, options);

      // With every worktree gone, only finalization still lists worktrees.
      if (
        args?.includes("worktree") &&
        args.includes("list") &&
        state.repos.every((repo) => !existsSync(repo.worktreePath))
      ) {
        write(f.home, "lock", "replacement lock");
      }

      return result;
    };

    const result = await f.run();
    expect(result.report.globalFailure).toContain("lock ownership lost");
    expect(result.report.exitCode).toBe(1);
    expect(result.report.sessions.map((session) => session.outcome)).toStrictEqual(["cleaned"]);
    expect(readFileSync(path.join(f.home, "lock"), "utf-8")).toBe("replacement lock");
  }, 30_000);
});
