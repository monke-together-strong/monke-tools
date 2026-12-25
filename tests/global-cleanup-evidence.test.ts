import { existsSync, renameSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { getSessionStateFilePath, saveSessionState } from "../src/session-state-store.ts";
import type { SessionState } from "../src/types.ts";
import { fixture } from "./global-cleanup-fixtures.ts";
import { ageWorktree, git, write } from "./helpers.ts";

type Fixture = ReturnType<typeof fixture>;

const LIST = /^repos\/(?<name>[^/]+\/[^/]+)\/pulls\?/u;

/** The fixture merges a PR for every Session. Add an open PR for `branch` once `opened` holds. */
function github(f: Fixture) {
  const requests: string[] = [];
  const openPrs: { branch: string; opened: () => boolean }[] = [];
  const { execAsync } = f.runtime;

  f.runtime.execAsync = async (command, args, options) => {
    if (command !== "gh") {
      return await execAsync(command, args, options);
    }

    const endpoint = args?.[1] ?? "";
    const name = LIST.exec(endpoint)?.groups?.name;
    const open = openPrs.filter(({ opened }) => opened());
    requests.push(endpoint);

    if (endpoint.includes("/commits/")) {
      return { exitCode: 0, stderr: "", stdout: "[[]]" };
    }

    const result = await execAsync(command, args, options);

    if (!name) {
      return result;
    }

    const added = open.map(({ branch }, index) => ({
      base: { ref: "main", repo: { full_name: name } },
      head: { ref: branch, repo: { full_name: name }, sha: "a".repeat(40) },
      html_url: `https://github.com/${name}/pull/${100 + index}`,
      merged_at: null,
      number: 100 + index,
      state: "open"
    }));

    const pages = z.array(z.unknown()).parse(JSON.parse(result.stdout));

    return { ...result, stdout: JSON.stringify([...pages, added]) };
  };

  return {
    lists: () => requests.filter((endpoint) => LIST.test(endpoint)),
    openPr: (branch: string, opened = () => true) => openPrs.push({ branch, opened }),
    requests
  };
}

function setup() {
  const f = fixture();
  const [source] = f.sources;

  if (!source) {
    throw new Error("Missing fixture Source");
  }

  const addSessions = (...names: string[]) =>
    names
      .map((name) => f.addSession(name, source))
      // Cleanup visits Sessions in state file order.
      .toSorted((a, b) =>
        getSessionStateFilePath(f.home, source, a.session).localeCompare(
          getSessionStateFilePath(f.home, source, b.session)
        )
      );

  const addOrdinary = (branch: string) => {
    const worktree = path.join(f.cwd, branch);
    git(source, ["worktree", "add", "-b", branch, worktree]);
    ageWorktree(worktree);

    return worktree;
  };

  return { ...f, addOrdinary, addSessions, gh: github(f), source };
}

function worktreeOf(state: SessionState | undefined) {
  const worktree = state?.repos[0]?.worktreePath;

  if (!worktree) {
    throw new Error("Missing Session worktree");
  }

  return worktree;
}

describe("Cleanup GitHub evidence", () => {
  it.each(["inspection", "another removal"])(
    "keeps a Session whose branch gets an open PR after %s",
    async (moment) => {
      const f = setup();
      const [first, later] = f.addSessions("feature/a", "feature/b");
      const [kept, removed] = moment === "inspection" ? [first, later] : [later, first];

      f.gh.openPr(kept?.session ?? "", () =>
        moment === "inspection" ? f.gh.lists().length > 0 : !existsSync(worktreeOf(removed))
      );

      const { report } = await f.run();

      expect(report.sessions.find((row) => row.session === kept?.session)).toMatchObject({
        outcome: "skipped",
        reasons: [{ code: "open-pr" }]
      });
      expect(existsSync(worktreeOf(kept))).toBe(true);
      expect(existsSync(worktreeOf(removed))).toBe(false);
    },
    30_000
  );

  it.each(["inspection", "another removal"])(
    "keeps an Ordinary worktree whose branch gets an open PR after %s",
    async (moment) => {
      const f = setup();
      const [session] = f.addSessions("feature/keep");
      f.gh.openPr("feature/keep");
      const removed = f.addOrdinary("ordinary-a");
      const kept = f.addOrdinary("ordinary-b");

      f.gh.openPr("ordinary-b", () =>
        moment === "inspection" ? f.gh.lists().length > 0 : !existsSync(removed)
      );

      const { report } = await f.run(false, f.cwd, [
        worktreeOf(session),
        removed,
        kept,
        "--include-unowned",
        "--recover-with",
        "true"
      ]);

      expect(report.unownedWorktrees).toStrictEqual([
        expect.objectContaining({ outcome: "cleaned", worktreePath: removed }),
        expect.objectContaining({ outcome: "skipped", reason: "open-pr", worktreePath: kept })
      ]);
      expect(existsSync(kept)).toBe(true);
    },
    30_000
  );

  it("keeps a Session that has a new commit after inspection", async () => {
    const f = setup();
    const [state] = f.addSessions("feature/a");
    const worktree = worktreeOf(state);
    const { execAsync } = f.runtime;

    f.runtime.execAsync = async (command, args, options) => {
      const inspected = f.gh.lists().length > 0;

      if (command === "gh" && inspected && !existsSync(path.join(worktree, "new.txt"))) {
        write(worktree, "new.txt", "new work\n");
        git(worktree, ["add", "."]);
        git(worktree, ["commit", "-m", "New work"]);
      }

      return await execAsync(command, args, options);
    };

    const { report } = await f.run();

    expect(report.sessions).toMatchObject([{ outcome: "skipped" }]);
    expect(existsSync(path.join(worktree, "new.txt"))).toBe(true);
  }, 30_000);

  it("keeps a Session that becomes eligible after inspection until the next run", async () => {
    const f = setup();
    const [state] = f.addSessions("feature/a");
    f.gh.openPr("feature/a", () => f.gh.lists().length === 0);

    const { report } = await f.run();

    expect(report.sessions).toMatchObject([{ outcome: "skipped", reasons: [{ code: "open-pr" }] }]);
    expect(existsSync(worktreeOf(state))).toBe(true);

    const next = await f.run();

    expect(next.report.sessions).toMatchObject([{ outcome: "cleaned" }]);
  }, 30_000);

  it("asks GitHub again before keeping a Session because a request failed", async () => {
    const f = setup();
    const [state] = f.addSessions("feature/a");
    const { execAsync } = f.runtime;
    let failed = false;

    f.runtime.execAsync = async (command, args, options) => {
      if (command === "gh" && !failed) {
        failed = true;

        return { exitCode: 1, stderr: "gh: HTTP 503", stdout: "" };
      }

      return await execAsync(command, args, options);
    };

    const { report } = await f.run();

    expect(report.sessions).toMatchObject([{ outcome: "cleaned" }]);
    expect(existsSync(worktreeOf(state))).toBe(false);
  }, 30_000);

  it("asks GitHub again when another reason to keep a Session hides a failed request", async () => {
    const f = setup();
    const [state] = f.addSessions("feature/a");
    const head = git(f.source, ["rev-parse", "feature/a"]);
    const { execAsync } = f.runtime;
    let comparisons = 0;

    f.runtime.execAsync = async (command, args, options) => {
      const endpoint = command === "gh" ? (args?.[1] ?? "") : "";

      if (endpoint.includes("/compare/")) {
        comparisons += 1;

        return comparisons === 1
          ? { exitCode: 1, stderr: "gh: HTTP 503", stdout: "" }
          : {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                behind_by: 0,
                merge_base_commit: { sha: head },
                status: "ahead"
              })
            };
      }

      const result = await execAsync(command, args, options);

      if (endpoint.includes("/git/ref/heads/")) {
        // The default branch moved on GitHub, so only a comparison can prove ancestry.
        return { ...result, stdout: JSON.stringify({ object: { sha: "b".repeat(40) } }) };
      }

      // The branch's merged PR had another head, which alone keeps the Session.
      return LIST.test(endpoint)
        ? { ...result, stdout: result.stdout.replaceAll(head, "c".repeat(40)) }
        : result;
    };

    const { report } = await f.run();

    expect(comparisons).toBeGreaterThan(1);
    expect(report.sessions).toMatchObject([{ outcome: "cleaned" }]);
    expect(existsSync(worktreeOf(state))).toBe(false);
  }, 30_000);

  it("asks GitHub again when a request failed for a Session that is held anyway", async () => {
    const f = setup();
    const [state] = f.addSessions("feature/a");
    const { execAsync } = f.runtime;
    let failed = false;

    if (!state) {
      throw new Error("Missing Session");
    }

    saveSessionState(f.home, { ...state, cleanupHold: true });

    f.runtime.execAsync = async (command, args, options) => {
      if (command === "gh" && !failed) {
        failed = true;

        return { exitCode: 1, stderr: "gh: HTTP 503", stdout: "" };
      }

      return await execAsync(command, args, options);
    };

    const { report } = await f.run();

    expect(report.sessions).toMatchObject([{ inspectionFailed: false, outcome: "skipped" }]);
    expect(report.exitCode).toBe(0);
  }, 30_000);

  it.each([
    ["damages", (file: string) => `printf broken > '${file}'; exit 1`],
    ["deletes", (file: string) => `rm '${file}'; exit 1`]
  ])(
    "stops before Ordinary worktrees when a cleanup command %s a kept Session's state",
    async (_, command) => {
      const f = setup();
      const [first, kept] = f.addSessions("feature/a", "feature/b");
      const ordinary = f.addOrdinary("ordinary-a");

      if (!first || !kept) {
        throw new Error("Missing Sessions");
      }

      const [repo] = first.repos;
      const keptFile = getSessionStateFilePath(f.home, f.source, kept.session);
      saveSessionState(f.home, { ...kept, cleanupHold: true });

      if (repo) {
        repo.cleanupObligated = true;
        repo.cleanupCommand = command(keptFile);
      }

      saveSessionState(f.home, first);

      // Its registration is stale, so Cleanup can remove it without a recovery command.
      renameSync(ordinary, path.join(f.cwd, "moved"));

      const { report } = await f.run(false, f.source, ["--include-unowned"]);

      expect(report.globalFailure).not.toBeNull();
      expect(report.sessions[0]?.outcome).toBe("failed");
      expect(git(f.source, ["worktree", "list"])).toContain("ordinary-a");
    },
    30_000
  );

  it.each(["live", "stale"])(
    "keeps a %s Ordinary worktree when the last Session's cleanup command damages Session state",
    async (registration) => {
      const f = setup();
      const [only] = f.addSessions("feature/a");
      const ordinary = f.addOrdinary("ordinary-a");
      const [repo] = only?.repos ?? [];

      if (!only || !repo) {
        throw new Error("Missing Session");
      }

      repo.cleanupObligated = true;
      const damage = `printf broken > '${path.join(f.home, "sessions", "damaged.yml")}'; exit 1`;
      repo.cleanupCommand = damage;
      saveSessionState(f.home, only);

      if (registration === "stale") {
        renameSync(ordinary, path.join(f.cwd, "moved"));
      }

      const { report } = await f.run(false, f.source, [
        "--include-unowned",
        ...(registration === "live"
          ? [
              ordinary,
              repo.worktreePath,
              "--recover-with",
              // This replaces the Session's own command, and also runs for the Ordinary worktree.
              `if [ "$MONKE_WORKTREE_PATH" = '${repo.worktreePath}' ]; then ${damage}; fi`
            ]
          : [])
      ]);

      expect(report.sessions[0]?.outcome).toBe("failed");
      expect(report.unownedWorktrees).toMatchObject([{ outcome: "skipped" }]);
      expect(git(f.source, ["worktree", "list"])).toContain("ordinary-a");
    },
    30_000
  );

  it("downloads each repository's PR list once to report, however many worktrees it keeps", async () => {
    const f = setup();
    const names = ["feature/a", "feature/b", "feature/c"];
    f.addSessions(...names);

    for (const name of names) {
      f.gh.openPr(name);
    }

    for (const name of ["ordinary-a", "ordinary-b", "ordinary-c"]) {
      f.addOrdinary(name);
    }

    const preview = await f.run(true, f.source, ["--include-unowned"]);

    // Repository, default branch, and PR list.
    expect(f.gh.requests).toHaveLength(3);

    f.gh.requests.length = 0;
    const actual = await f.run(false, f.source, ["--include-unowned"]);

    // One set for the Sessions, and one collected after the last possible Session removal.
    expect(f.gh.requests).toHaveLength(6);

    for (const { report } of [preview, actual]) {
      expect(report.sessions.map((row) => row.outcome)).toStrictEqual(names.map(() => "skipped"));
      expect(report.unownedWorktrees.map((row) => row.reason)).toStrictEqual(
        names.map(() => "resource-recovery-required")
      );
    }
  }, 30_000);
});
