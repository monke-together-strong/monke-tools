import { ok } from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { getSessionStateFilePath, saveSessionState } from "../src/session-state-store.ts";
import {
  ageProcess,
  fixture,
  host,
  preserveForwardBundle,
  processIn
} from "./global-cleanup-fixtures.ts";
import { ageWorktree, git, write } from "./helpers.ts";

describe("global Session cleanup execution and process safety", () => {
  it("reports completed work, retains state, and retries the remaining worktree after removal failure", async () => {
    const f = fixture();
    const state = f.addSession("feature/partial");
    const original = f.runtime.exec;
    f.runtime.exec = (command, args, options) => {
      if (command === "git" && args?.includes("remove") && options?.cwd === f.root) {
        throw new Error("removal failed");
      }

      return original(command, args, options);
    };

    const result = await f.run();
    expect(result.report.summary.removedWorktrees).toBe(1);
    expect(result.report.sessions[0]).toMatchObject({
      execution: {
        completedActions: [{ sourceRoot: f.sources[0], step: "worktree-removal" }],
        remainingActions: [
          { sourceRoot: f.root, step: "worktree-removal" },
          { step: "state-removal" }
        ],
        sourceRoot: f.root,
        step: "worktree-removal"
      },
      outcome: "failed"
    });
    expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBe(true);
    f.runtime.exec = original;
    const retry = await f.run();
    expect(retry.error).toBeUndefined();
    expect(retry.report.summary.removedWorktrees).toBe(1);
    expect(retry.report.sessions[0]?.outcome).toBe("cleaned");
  }, 30_000);

  it.each(["while Git reads it", "after every concurrent read"])(
    "keeps a finished Session whose checkout gains work %s",
    async (moment) => {
      const f = fixture();
      const [member] = f.addSession("feature/late").repos;
      ok(member);
      const { exec, execAsync } = f.runtime;
      let arrived = false;

      const addWork = () => {
        if (!arrived) {
          arrived = true;
          write(member.worktreePath, "late.txt", "late work\n");
        }
      };

      if (moment === "while Git reads it") {
        f.runtime.execAsync = async (command, args, options) => {
          const result = await execAsync(command, args, options);

          if (
            command === "git" &&
            options?.cwd === member.worktreePath &&
            args?.includes("status")
          ) {
            addWork();
          }

          return result;
        };
      } else {
        // Inspection reads concurrently, so the first synchronous read belongs to the removal checks.
        f.runtime.exec = (command, args, options) => {
          if (command === "git" && options?.cwd === member.worktreePath) {
            addWork();
          }

          return exec(command, args, options);
        };
      }

      const result = await f.run();
      expect(arrived).toBe(true);
      expect(result.report.sessions[0]?.outcome).toBe("skipped");
      expect(result.report.summary.removedWorktrees).toBe(0);
      expect(readFileSync(path.join(member.worktreePath, "late.txt"), "utf-8")).toBe("late work\n");
    },
    30_000
  );

  it("stops the Session and preserves a member's new work when the member changes after another removal", async () => {
    const f = fixture();
    const state = f.addSession("feature/race");
    const rootRepo = state.repos.find((repo) => repo.sourceRoot === f.root);

    if (!rootRepo) {
      throw new Error("Missing Root member");
    }

    const original = f.runtime.exec;
    f.runtime.exec = (command, args, options) => {
      const result = original(command, args, options);

      if (command === "git" && args?.includes("remove")) {
        write(rootRepo.worktreePath, "tracked.txt", "late change\n");
      }

      return result;
    };

    const result = await f.run();
    expect(result.report.sessions[0]).toMatchObject({
      execution: {
        completedActions: [{ step: "worktree-removal" }],
        sourceRoot: f.root,
        step: "revalidation"
      },
      outcome: "failed"
    });
    expect(readFileSync(path.join(rootRepo.worktreePath, "tracked.txt"), "utf-8")).toBe(
      "late change\n"
    );
  }, 30_000);

  // Two full Cleanup passes revalidate three real worktrees before and after each effect.
  it("reruns Cleanup commands from the beginning after failure while independent Sessions continue", async () => {
    const f = fixture();
    const state = f.addSession("feature/retry");
    const independent = f.addSession("feature/independent", f.sources[0]);
    const log = path.join(f.cwd, "commands.log");
    const allow = path.join(f.cwd, "allow");

    const withCommands = {
      ...state,
      repos: state.repos.map((repo) => ({
        ...repo,
        cleanupCommand:
          repo.sourceRoot === f.root
            ? `printf 'root\\n' >> '${log}'; printf 'command stdout'`
            : `printf 'dependency\\n' >> '${log}'; test -f '${allow}'`
      }))
    };

    saveSessionState(f.home, withCommands);
    const result = await f.run();
    const failed = result.report.sessions.find((row) => row.session === state.session);
    expect(failed).toMatchObject({
      execution: { sourceRoot: f.sources[0], step: "cleanup-command" },
      outcome: "failed"
    });
    expect(failed?.execution.retryCleanupActions).toHaveLength(2);

    for (const repo of state.repos) {
      expect(existsSync(repo.worktreePath)).toBe(true);
    }

    expect(result.report.sessions.find((row) => row.session === independent.session)?.outcome).toBe(
      "cleaned"
    );
    expect(readFileSync(log, "utf-8")).toBe("root\ndependency\n");
    write(f.cwd, "allow", "yes");
    const retry = await f.run();
    expect(retry.error).toBeUndefined();
    expect(retry.report.sessions[0]?.outcome).toBe("cleaned");
    expect(readFileSync(log, "utf-8")).toBe("root\ndependency\nroot\ndependency\n");
  }, 60_000);

  it("skips a later Session on fresh inspection when a Cleanup command dirties it", async () => {
    const f = fixture();

    const states = [f.addSession("feature/first"), f.addSession("feature/later")].toSorted((a, b) =>
      getSessionStateFilePath(f.home, f.root, a.session).localeCompare(
        getSessionStateFilePath(f.home, f.root, b.session)
      )
    );

    const [first, later] = states;

    if (!first || !later) {
      throw new Error("Missing Sessions");
    }

    const laterRoot = later.repos.find((repo) => repo.sourceRoot === f.root);

    if (!laterRoot) {
      throw new Error("Missing later Root");
    }

    saveSessionState(f.home, {
      ...first,
      repos: first.repos.map((repo) => ({
        ...repo,
        cleanupCommand:
          repo.sourceRoot === f.root
            ? `printf 'new work\\n' > '${path.join(laterRoot.worktreePath, "tracked.txt")}'`
            : undefined
      }))
    });
    const result = await f.run();
    expect(result.report.sessions.map((row) => row.outcome)).toStrictEqual(["cleaned", "skipped"]);
    expect(readFileSync(path.join(laterRoot.worktreePath, "tracked.txt"), "utf-8")).toBe(
      "new work\n"
    );

    for (const repo of later.repos) {
      expect(existsSync(repo.worktreePath)).toBe(true);
    }
  }, 30_000);

  it.each([false, true])(
    "executes in planned order when removing the invoking dependency, combined preservation=%s",
    async (preserve) => {
      const f = fixture();
      const state = f.addSession("feature/current");
      const [dependency] = state.repos;

      if (!dependency) {
        throw new Error("Missing dependency");
      }

      const log = path.join(f.cwd, "cleanup-cwd.log");

      const requireWorktrees = state.repos
        .map((repo) => `test -d '${repo.worktreePath}'`)
        .join(" && ");

      if (preserve) {
        for (const repo of state.repos) {
          git(repo.worktreePath, ["checkout", "--detach"]);
          ageWorktree(repo.worktreePath);
          write(repo.worktreePath, "notes.md", "retained research\n");
          repo.cleanupCommand = `${requireWorktrees} && printf '%s\\n' "$PWD" >> '${log}'`;
        }

        saveSessionState(f.home, state);
      }

      const preservedMembers = preserve
        ? state.repos.map((repo) => ({
            ...repo,
            head: git(repo.worktreePath, ["rev-parse", "HEAD"])
          }))
        : [];

      const flags = preserve ? ["--archive-untracked"] : [];
      const preview = await f.run(true, dependency.worktreePath, flags);
      expect(preview.error).toBeUndefined();
      const result = await f.run(false, dependency.worktreePath, flags);
      expect(result.error).toBeUndefined();
      const [row] = result.report.sessions;
      expect(row?.outcome).toBe("cleaned");

      const commandDirectories = existsSync(log)
        ? readFileSync(log, "utf-8").trim().split("\n")
        : [];

      expect(commandDirectories).toStrictEqual(
        preserve ? state.repos.toReversed().map((repo) => repo.worktreePath) : []
      );

      for (const repo of state.repos) {
        expect(existsSync(repo.worktreePath)).toBe(false);
      }

      expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBe(false);
      expect(row?.execution.completedActions).toStrictEqual(row?.plannedActions);
      expect(row?.execution.completedActions).toStrictEqual(
        preview.report.sessions[0]?.plannedActions
      );
      expect(
        row?.plannedActions.find((action) => action.step === "worktree-removal")?.sourceRoot
      ).toBe(f.root);

      expect(row?.execution.completedActions?.map((action) => action.step)).toStrictEqual(
        preserve
          ? [
              "file-archive",
              "file-archive",
              "head-preservation",
              "head-preservation",
              "cleanup-command",
              "cleanup-command",
              "worktree-removal",
              "worktree-removal",
              "state-removal"
            ]
          : ["worktree-removal", "worktree-removal", "state-removal"]
      );

      for (const repo of preservedMembers) {
        const retainedRef = `refs/monke/retained/${repo.head}`;
        expect(git(repo.sourceRoot, ["rev-parse", retainedRef])).toBe(repo.head);

        const action = row?.execution.completedActions?.find(
          (candidate) =>
            candidate.step === "head-preservation" && candidate.sourceRoot === repo.sourceRoot
        );

        expect(action).toMatchObject({ retainedRef });
        const recovery = action?.recoveryCommand;
        ok(recovery);
        f.runtime.exec("sh", ["-c", recovery]);
        expect(git(repo.worktreePath, ["rev-parse", "HEAD"])).toBe(repo.head);
        expect(git(repo.worktreePath, ["branch", "--show-current"])).toBe("");
      }
    },
    30_000
  );

  it("removes members with a verified forward bundle in Cleanup using member-specific permission", async () => {
    const f = fixture();
    const state = f.addSession("feature/forward");
    preserveForwardBundle(state);
    const result = await f.run();
    expect(result.error).toBeUndefined();
    expect(result.report.sessions[0]?.outcome).toBe("cleaned");

    for (const repo of state.repos) {
      expect(existsSync(repo.worktreePath)).toBe(false);
    }
  }, 30_000);

  it("preserves the worktree when a cleanup command changes an accepted dirty file despite unchanged status", async () => {
    const f = fixture();
    const state = f.addSession("feature/bundle-cleanup-race");
    preserveForwardBundle(state);
    const laterRoot = state.repos.find((repo) => repo.sourceRoot === f.root);

    if (!laterRoot) {
      throw new Error("Missing Root member");
    }

    const before = git(laterRoot.worktreePath, ["status", "--porcelain"]);
    saveSessionState(f.home, {
      ...state,
      repos: state.repos.map((repo) => ({
        ...repo,
        cleanupCommand:
          repo.sourceRoot === f.root
            ? `printf 'late authored work\\n' > '${path.join(laterRoot.worktreePath, "tracked.txt")}'`
            : undefined
      }))
    });
    const result = await f.run();
    expect(result.report.sessions[0]?.outcome).toBe("failed");
    expect(git(laterRoot.worktreePath, ["status", "--porcelain"])).toBe(before);
    expect(readFileSync(path.join(laterRoot.worktreePath, "tracked.txt"), "utf-8")).toBe(
      "late authored work\n"
    );

    for (const repo of state.repos) {
      expect(existsSync(repo.worktreePath)).toBe(true);
    }
  }, 30_000);

  it("prevents removal when process shutdown changes an accepted dirty file", async () => {
    const f = fixture();
    const state = f.addSession("feature/bundle-stop-race");
    preserveForwardBundle(state);
    const laterRoot = state.repos.find((repo) => repo.sourceRoot === f.root);

    if (!laterRoot) {
      throw new Error("Missing Root member");
    }

    const pid = processIn(
      laterRoot.worktreePath,
      true,
      `trap 'echo "shutdown authored work" > tracked.txt; kill "$child"; wait "$child"; exit 0' TERM; sleep 60 & child=$!; wait "$child"`
    );

    ageProcess(f.runtime, pid, 2);
    await expect
      .poll(() => host.exec("pgrep", ["-P", String(pid)], { allowFailure: true }).stdout.trim())
      .not.toBe("");

    const result = await f.run();
    expect(result.report.sessions[0]?.outcome).toBe("failed");
    expect(result.report.sessions[0]?.execution.message).toContain("changed-during-inspection");
    expect(readFileSync(path.join(laterRoot.worktreePath, "tracked.txt"), "utf-8")).toBe(
      "shutdown authored work\n"
    );

    for (const repo of state.repos) {
      expect(existsSync(repo.worktreePath)).toBe(true);
    }
  }, 30_000);

  it.each(["write-failure", "collision", "concurrent collision"])(
    "retains every worktree on detached retention %s",
    async (failure) => {
      const f = fixture();
      const state = f.addSession("feature/detached-failure");
      const [dependency] = state.repos;

      if (!dependency) {
        throw new Error("Missing dependency");
      }

      git(dependency.worktreePath, ["checkout", "--detach"]);
      const head = git(dependency.worktreePath, ["rev-parse", "HEAD"]);

      const retainedRef = `refs/monke/retained/${head}`;

      if (failure !== "write-failure") {
        write(dependency.sourceRoot, "other.txt", "another commit\n");
        git(dependency.sourceRoot, ["add", "other.txt"]);
        git(dependency.sourceRoot, ["commit", "-m", "another commit"]);
      }

      const competingTip = git(dependency.sourceRoot, ["rev-parse", "HEAD"]);

      const createCollision = () =>
        git(dependency.sourceRoot, ["update-ref", retainedRef, competingTip]);

      if (failure === "collision") {
        createCollision();
      } else {
        const original = f.runtime.exec;
        f.runtime.exec = (command, args, options) => {
          if (command === "git" && args?.includes("update-ref") && args.includes(retainedRef)) {
            if (failure === "write-failure") {
              throw new Error("ref write failed");
            }

            createCollision();
          }

          return original(command, args, options);
        };
      }

      ageWorktree(dependency.worktreePath);
      const result = await f.run();
      expect(result.report.sessions[0]).toMatchObject({
        execution: { step: "head-preservation" },
        outcome: "failed"
      });

      const retainedTip = git(dependency.sourceRoot, [
        "for-each-ref",
        "--format=%(objectname)",
        retainedRef
      ]);

      expect(retainedTip).toBe(failure === "write-failure" ? "" : competingTip);

      for (const repo of state.repos) {
        expect(existsSync(repo.worktreePath)).toBe(true);
      }
    },
    30_000
  );

  it("keeps a detached retention ref through a subsequent worktree removal failure", async () => {
    const f = fixture();
    const state = f.addSession("feature/detached-partial");
    const [dependency] = state.repos;

    if (!dependency) {
      throw new Error("Missing dependency");
    }

    git(dependency.worktreePath, ["checkout", "--detach"]);
    ageWorktree(dependency.worktreePath);
    const head = git(dependency.worktreePath, ["rev-parse", "HEAD"]);
    const original = f.runtime.exec;
    f.runtime.exec = (command, args, options) => {
      if (command === "git" && args?.includes("remove")) {
        throw new Error("removal failed after preservation");
      }

      return original(command, args, options);
    };

    const result = await f.run();
    expect(result.report.sessions[0]).toMatchObject({
      execution: { completedActions: [{ step: "head-preservation" }], step: "worktree-removal" },
      outcome: "failed"
    });
    expect(git(dependency.sourceRoot, ["rev-parse", `refs/monke/retained/${head}`])).toBe(head);

    for (const repo of state.repos) {
      expect(existsSync(repo.worktreePath)).toBe(true);
    }
  }, 30_000);

  it("removes the exact pnpm bootstrap deletion in Cleanup with HEAD already in default", async () => {
    const f = fixture();

    const before = readFileSync(
      path.join(import.meta.dirname, "fixtures/cleanup-pnpm-bootstrap-before.txt"),
      "utf-8"
    );

    const after = readFileSync(
      path.join(import.meta.dirname, "fixtures/cleanup-pnpm-bootstrap-after.txt"),
      "utf-8"
    );

    for (const source of f.sources) {
      write(source, "package.json", JSON.stringify({ packageManager: "pnpm@12.1.0" }));
      write(source, "pnpm-lock.yaml", before);
      git(source, ["add", "package.json", "pnpm-lock.yaml"]);
      git(source, ["commit", "-m", "pin package manager"]);
    }

    const state = f.addSession("feature/bootstrap-preserved");

    for (const repo of state.repos) {
      write(repo.worktreePath, "pnpm-lock.yaml", after);
      ageWorktree(repo.worktreePath);
    }

    const result = await f.run();
    expect(result.error).toBeUndefined();
    expect(result.report.sessions[0]?.outcome).toBe("cleaned");

    for (const repo of state.repos) {
      expect(existsSync(repo.worktreePath)).toBe(false);
    }
  }, 30_000);
});
