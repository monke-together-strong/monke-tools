import { ok } from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { getSessionStateFilePath } from "../src/session-state-store.ts";
import { ageProcess, alive, fixture, host, processIn } from "./global-cleanup-fixtures.ts";
import { ageWorktree, git } from "./helpers.ts";

describe("global Session cleanup process shutdown and inspection", () => {
  it.each([
    {
      forceKill: true,
      label: "a worktree path",
      start: (worktree: string) => processIn(worktree, true)
    },
    {
      label: "a worktree path after a longer path with the same prefix",
      start: (worktree: string, gracefulStop: string) =>
        processIn(worktree, false, `: ${worktree}-cache "${worktree}" ; ${gracefulStop}`),
      startBystander: (worktree: string) =>
        processIn(
          worktree,
          false,
          `: ${worktree}-cache /archive${worktree}/server; trap '' TERM; sleep 60 & wait`
        )
    },
    {
      label: "a file URL under the worktree",
      start: (worktree: string, gracefulStop: string) =>
        processIn(worktree, false, `: --import=file://${worktree}/x.mjs ; ${gracefulStop}`)
    }
  ])(
    "stops a process tree at least a day old before removal and reports the stop when its command contains $label",
    async ({ forceKill, start, startBystander }) => {
      const f = fixture();
      const state = f.addSession("feature/served");
      const [dependency] = state.repos;

      if (!dependency) {
        throw new Error("Missing dependency");
      }

      const termMarker = path.join(f.cwd, "received-term");
      const markerFromWorktree = path.relative(dependency.worktreePath, termMarker);
      const gracefulStop = `trap ': > "${markerFromWorktree}"; kill "$child"; wait "$child"; exit 0' TERM; sleep 60 & child=$!; wait "$child"`;
      const pid = start(dependency.worktreePath, gracefulStop);
      ageProcess(f.runtime, pid, 2);
      const bystanders = startBystander ? [startBystander(dependency.worktreePath)] : [];

      for (const bystander of bystanders) {
        ageProcess(f.runtime, bystander, 2);
      }

      let descendants: number[] = [];
      await expect
        .poll(() => {
          descendants = host
            .exec("pgrep", ["-P", String(pid)], { allowFailure: true })
            .stdout.split("\n")
            .filter(Boolean)
            .map(Number);

          return descendants.length;
        })
        .toBeGreaterThan(0);
      const result = await f.run();
      expect(result.error).toBeUndefined();

      for (const member of [pid, ...descendants]) {
        expect(alive(member), `pid ${member} should be stopped`).toBe(false);
      }

      expect(existsSync(termMarker)).toBe(!forceKill);
      expect(bystanders.filter((bystander) => !alive(bystander))).toStrictEqual([]);
      expect(result.report.sessions[0]).toMatchObject({ outcome: "cleaned" });
      expect(result.report.sessions[0]?.execution.completedActions?.[0]).toMatchObject({
        sourceRoot: dependency.sourceRoot,
        step: "process-stop"
      });
      expect(existsSync(dependency.worktreePath)).toBe(false);
    },
    30_000
  );

  it("retains every Session member when a child spawns during shutdown", async () => {
    const f = fixture();
    const state = f.addSession("feature/respawning");
    const [repo] = state.repos;
    ok(repo);
    const pid = processIn(repo.worktreePath, true, "trap 'sleep 60 &' TERM; sleep 60 & wait; wait");
    ageProcess(f.runtime, pid, 2);
    await expect
      .poll(() => host.exec("pgrep", ["-P", String(pid)], { allowFailure: true }).stdout.trim())
      .not.toBe("");
    const result = await f.run();
    expect(result.report.sessions[0]).toMatchObject({ outcome: "failed" });
    expect(result.report.sessions[0]?.execution.message).toContain("is in use");

    for (const member of state.repos) {
      expect(existsSync(member.worktreePath)).toBe(true);
    }

    expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBe(true);
  }, 30_000);

  it("retains the Session before any effect for recent attached and unattached processes", async () => {
    const f = fixture();

    const active = [true, false].map((attached) => {
      const state = f.addSession(attached ? "feature/attached" : "feature/unattached");
      const [dependency] = state.repos;
      ok(dependency);

      return { pid: processIn(dependency.worktreePath, attached), state };
    });

    const result = await f.run();

    for (const { pid, state } of active) {
      const row = result.report.sessions.find((entry) => entry.session === state.session);
      expect(alive(pid)).toBe(true);
      expect(row).toMatchObject({
        execution: { outcome: "skipped", step: "process-stop" },
        outcome: "skipped"
      });
      expect(row?.execution.message).toContain("is in use");

      for (const repo of state.repos) {
        expect(existsSync(repo.worktreePath)).toBe(true);
      }

      expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBe(true);
    }
  }, 30_000);

  it("prevents ordinary resource recovery when process shutdown inspection fails", async () => {
    const f = fixture();
    const selected = path.join(f.cwd, "ordinary-shutdown-failure");
    git(f.root, ["worktree", "add", "-b", "ordinary", selected]);
    ageWorktree(selected);
    const pid = processIn(selected, true);
    await expect.poll(() => alive(pid)).toBe(true);
    ageProcess(f.runtime, pid, 2);
    const original = f.runtime.exec;
    f.runtime.exec = (command, args, options) =>
      command === "ps" && args?.some((arg) => arg.includes("stat="))
        ? { exitCode: 2, stderr: "Process inspection failed", stdout: "" }
        : original(command, args, options);

    const result = await f.run(false, f.cwd, [
      selected,
      "--include-unowned",
      "--recover-with",
      "touch recovery-started"
    ]);

    expect(existsSync(path.join(f.root, "recovery-started"))).toBe(false);
    expect(existsSync(selected)).toBe(true);
    expect(alive(pid)).toBe(true);
    expect(result.report.exitCode).toBe(1);
  }, 30_000);

  it.each(["lsof", "ps"])(
    "retains Session and ordinary worktrees when %s inspection fails",
    async (failedCommand) => {
      const f = fixture();
      const state = f.addSession("feature/scan-failure");
      const root = state.repos.at(-1);
      ok(root);
      const ordinary = path.join(f.cwd, "ordinary-scan-failure");
      git(f.root, ["worktree", "add", "-b", "ordinary", ordinary]);
      ageWorktree(ordinary);
      const pids = [processIn(root.worktreePath, true), processIn(ordinary, true)];
      await expect.poll(() => pids.every(alive)).toBe(true);
      const original = f.runtime.exec;
      f.runtime.exec = (command, args, options) =>
        command === failedCommand
          ? { exitCode: 1, stderr: "Process inspection failed", stdout: "" }
          : original(command, args, options);

      const result = await f.run(false, f.cwd, [
        root.worktreePath,
        ordinary,
        "--include-unowned",
        "--recover-with",
        "true"
      ]);

      expect(result.report.exitCode).toBe(1);

      const diagnostic =
        failedCommand === "lsof"
          ? "Cannot inspect worktree process directories"
          : "Cannot inspect worktree processes";

      expect(result.report.sessions[0]?.execution.message).toContain(
        `${diagnostic}: Process inspection failed`
      );
      expect(result.report.unownedWorktrees).toContainEqual(
        expect.objectContaining({
          reason: `${diagnostic}: Process inspection failed`,
          worktreePath: ordinary
        })
      );

      for (const candidate of [...state.repos.map((repo) => repo.worktreePath), ordinary]) {
        expect(existsSync(candidate)).toBe(true);
      }

      expect(pids.every(alive)).toBe(true);
      expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBe(true);
    },
    30_000
  );

  it.each(["root", "dependency"])(
    "retains every Session member for a recent process started by recovery: %s",
    async (member) => {
      const f = fixture();
      const state = f.addSession("feature/recovery-process");
      const repo = member === "root" ? state.repos.at(-1) : state.repos[0];
      ok(repo);
      let pid: number | undefined;
      const original = f.runtime.exec;
      f.runtime.exec = (command, args, options) => {
        const result = original(command, args, options);

        if (command === "sh" && args?.[1] === "true" && pid === undefined) {
          pid = processIn(repo.worktreePath, true);
        }

        return result;
      };

      const result = await f.run(false, f.cwd, [repo.worktreePath, "--recover-with", "true"]);
      ok(pid !== undefined);
      expect(alive(pid)).toBe(true);
      expect(result.report.sessions[0]?.outcome).toBe("failed");

      for (const candidate of state.repos) {
        expect(existsSync(candidate.worktreePath)).toBe(true);
      }

      expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBe(true);
    },
    30_000
  );

  it("leaves an old process merely inside the worktree running without blocking", async () => {
    const f = fixture();
    const state = f.addSession("feature/visited");
    const [dependency] = state.repos;

    if (!dependency) {
      throw new Error("Missing dependency");
    }

    const pid = processIn(dependency.worktreePath, false);
    ageProcess(f.runtime, pid, 30);
    const result = await f.run();
    expect(result.error).toBeUndefined();
    expect(alive(pid)).toBe(true);
    expect(result.report.sessions[0]).toMatchObject({ outcome: "cleaned" });
    expect(result.report.sessions[0]?.execution.completedActions?.[0]?.step).not.toBe(
      "process-stop"
    );
    expect(existsSync(dependency.worktreePath)).toBe(false);
  }, 30_000);
});
