import { ok } from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { stringify } from "yaml";

import { getExpectedWorktreePath } from "../src/git.ts";
import { inspectSessionCleanup } from "../src/session-cleanup-eligibility.ts";
import {
  createSessionCleanupReport,
  formatSessionCleanupReport
} from "../src/session-cleanup-report.ts";
import { getSessionStateFilePath, saveSessionState } from "../src/session-state-store.ts";
import { shellQuote } from "../src/shell-quote.ts";
import type { Runtime, SessionState } from "../src/types.ts";
import { preflightWorktreeRemoval } from "../src/worktree-safety.ts";
import { ageWorktree, createRepo, git, makeTempDir, write } from "./helpers.ts";
import { assertReadOnlyGit, beforeEachGit, createTestRuntime } from "./runtime-fixture.ts";

function fixture() {
  const sandbox = makeTempDir("session-cleanup", {
    parentDir: path.resolve("tmp"),
    realpath: false
  });

  const home = path.join(sandbox, "home");
  const root = createRepo(path.join(sandbox, "root"), { "tracked.txt": "root\n" });

  const dependency = createRepo(path.join(sandbox, "dependency"), {
    "tracked.txt": "dependency\n"
  });

  const session = "feature/finished";
  const sources = [dependency, root];

  for (const source of sources) {
    git(source, [
      "remote",
      "add",
      "origin",
      `https://github.com/owner/${path.basename(source)}.git`
    ]);
    git(source, ["worktree", "add", "-b", session, getExpectedWorktreePath(home, source, session)]);
    ageWorktree(getExpectedWorktreePath(home, source, session));
  }

  const state: SessionState = {
    generation: { number: 1, status: "complete" },
    repos: sources.map((sourceRoot) => ({
      assignedPorts: [],
      cleanupObligated: true,
      materializationStatus: "materialized",
      preparationStatus: "prepared",
      sourceRoot,
      worktreePath: getExpectedWorktreePath(home, sourceRoot, session)
    })),
    rootSourceRoot: root,
    session,
    version: 3
  };

  saveSessionState(home, state);
  const rootPath = getExpectedWorktreePath(home, root, session);
  const dependencyPath = getExpectedWorktreePath(home, dependency, session);
  // The Root has exact PR proof; the dependency has only default ancestry proof.
  const rootHead = git(rootPath, ["rev-parse", "HEAD"]);
  const baseRuntime = createTestRuntime({ cwd: root, env: { MONKE_HOME: home } });

  const runtime: Runtime = {
    ...baseRuntime,
    exec(command, args, options) {
      expect(command).toBe("git");
      assertReadOnlyGit(args, options);

      return baseRuntime.exec(command, args, options);
    },
    async execAsync(command, args, options) {
      if (command === "git") {
        assertReadOnlyGit(args, options);

        return await baseRuntime.execAsync(command, args, options);
      }

      expect(command).toBe("gh");
      expect(args).toContain("github.com");
      const endpoint = args?.[1] ?? "";
      const repo = endpoint.includes("owner/dependency") ? "dependency" : "root";
      const source = repo === "root" ? root : dependency;

      const value = (() => {
        if (endpoint.includes("/git/ref/heads/")) {
          return { object: { sha: git(source, ["rev-parse", "main"]) } };
        } else if (endpoint.includes("/pulls?")) {
          return [
            repo === "root"
              ? [
                  {
                    base: { ref: "main", repo: { full_name: "owner/root" } },
                    head: { ref: session, repo: { full_name: "owner/root" }, sha: rootHead },
                    html_url: "https://github.com/owner/root/pull/1",
                    merged_at: "2026-09-06T00:00:00Z",
                    number: 1,
                    state: "closed"
                  }
                ]
              : []
          ];
        } else if (endpoint.includes("/compare/")) {
          return { behind_by: 1, merge_base_commit: { sha: rootHead }, status: "diverged" };
        }

        return { default_branch: "main", full_name: `owner/${repo}` };
      })();

      return { exitCode: 0, stderr: "", stdout: JSON.stringify(value) };
    }
  };

  return { dependency, dependencyPath, home, root, rootPath, runtime, sandbox, state };
}

function nestedChild(f: ReturnType<typeof fixture>, childSource: string) {
  const child = path.join(f.rootPath, "child");
  writeFileSync(path.join(f.root, ".git/info/exclude"), "child/\n");
  git(childSource, ["worktree", "add", "-b", "child-branch", child]);
  write(child, "unfinished.txt", "child work\n");

  return child;
}

async function decisionFor(f: ReturnType<typeof fixture>) {
  const report = await inspectSessionCleanup(f.runtime, f.home);

  const result = report.sessions.find(
    (row) => row.snapshot.session === f.state.session && row.snapshot.rootSourceRoot === f.root
  );

  if (!result) {
    throw new Error("Expected Session missing from report");
  }

  return result;
}

describe("whole-Session read-only eligibility", () => {
  it("reports the Root and dependency roles in live Session audit evidence", () => {
    const f = fixture();

    for (const source of [f.root, f.dependency]) {
      git(source, ["remote", "remove", "origin"]);
    }

    const file = path.basename(getSessionStateFilePath(f.home, f.root, f.state.session));
    const input = path.join(f.sandbox, "inventory.json");
    const output = path.join(f.sandbox, "report.json");
    writeFileSync(
      input,
      JSON.stringify({ capturedAt: "2026-01-01", rows: [{ expected: false, file }] })
    );
    const runtime = createTestRuntime({ cwd: f.sandbox, env: { MONKE_HOME: f.home } });
    runtime.exec(process.execPath, [
      path.resolve(import.meta.dirname, "../scripts/audit-session-cleanup-eligibility.ts"),
      input,
      output
    ]);

    expect(JSON.parse(readFileSync(output, "utf-8"))).toMatchObject({
      sessions: [
        {
          snapshot: {
            members: [
              { evidence: { candidate: { role: "dependency" } }, sourceRoot: f.dependency },
              { evidence: { candidate: { role: "root" } }, sourceRoot: f.root }
            ]
          }
        }
      ]
    });
  });

  it("accepts a Root outside default history on exact PR proof and its unchanged dependency without effects", async () => {
    const f = fixture();
    write(f.root, "tracked.txt", "rewritten default\n");
    git(f.root, ["commit", "--amend", "-am", "rewrite Root default history"]);
    const statePath = getSessionStateFilePath(f.home, f.root, f.state.session);
    const before = readFileSync(statePath, "utf-8");
    const result = await decisionFor(f);
    expect(result.decision).toMatchObject({ eligible: true, kind: "live" });
    expect(result.decision.reasons).toStrictEqual(["unchanged-branch", "exact-merged-pr"]);
    expect(readFileSync(statePath, "utf-8")).toBe(before);
    expect(existsSync(f.rootPath)).toBe(true);
    expect(existsSync(path.join(f.home, "lock"))).toBe(false);
  });

  it.each([
    ["dirty", "dirty-worktree"],
    ["unique-commit", "no-merged-pr"],
    ["locked", "identity-unverified"]
  ])("blocks the entire Session on a %s dependency", async (kind, code) => {
    const f = fixture();

    if (kind === "dirty" || kind === "unique-commit") {
      write(f.dependencyPath, "tracked.txt", "unfinished\n");

      if (kind === "unique-commit") {
        git(f.dependencyPath, ["commit", "-am", "unfinished"]);
      }
    } else {
      git(f.dependency, ["worktree", "lock", f.dependencyPath]);
    }

    const result = await decisionFor(f);
    expect(result.decision).toMatchObject({ eligible: false, reasons: [code] });
  });

  it("reports the open Session-branch PR that changes a detached dependency from eligible to blocked", async () => {
    const f = fixture();
    git(f.dependencyPath, ["checkout", "--detach"]);
    const initial = await decisionFor(f);
    expect(initial.decision.eligible).toBe(true);
    expect(existsSync(f.dependencyPath)).toBe(true);

    const { execAsync } = f.runtime;

    f.runtime.execAsync = async (command, args, options) => {
      const endpoint = args?.[1] ?? "";

      if (!endpoint.includes("repos/owner/dependency/pulls?")) {
        return await execAsync(command, args, options);
      }

      const open = {
        base: { ref: "main", repo: { full_name: "owner/dependency" } },
        head: {
          ref: f.state.session,
          repo: { full_name: "owner/dependency" },
          sha: "f".repeat(40)
        },
        html_url: "https://github.com/owner/dependency/pull/7",
        merged_at: null,
        number: 7,
        state: "open"
      };

      return { exitCode: 0, stderr: "", stdout: JSON.stringify([[open]]) };
    };

    const result = await decisionFor(f);
    expect(result.decision).toMatchObject({ eligible: false, reasons: ["open-pr"] });
    expect(createSessionCleanupReport(result)).toMatchObject({
      outcome: "skipped",
      readiness: "blocked"
    });
  });

  it("blocks both owners when two Session records claim one dependency", async () => {
    const f = fixture();
    const [dependencyRepo] = f.state.repos;

    if (!dependencyRepo) {
      throw new Error("Missing fixture dependency");
    }

    saveSessionState(f.home, { ...f.state, cleanupHold: true });
    saveSessionState(f.home, { ...f.state, repos: [dependencyRepo], rootSourceRoot: f.dependency });
    const report = await inspectSessionCleanup(f.runtime, f.home);
    expect(report.sessions).toHaveLength(2);

    for (const row of report.sessions) {
      expect(row.decision.eligible).toBe(false);
      expect(row.decision.reasons).toContain("ownership-conflict");
    }

    // Same Session name on both records: the message must name the other Root to be useful.
    const rootRow = report.sessions.find((row) => row.snapshot.rootSourceRoot === f.root);
    ok(rootRow, "Missing Root inspection");
    const explanation = createSessionCleanupReport(rootRow);
    expect(explanation.outcome).toBe("skipped");
    expect(explanation.reasons.map((reason) => reason.code).toSorted()).toStrictEqual([
      "held",
      "ownership-conflict"
    ]);
    const conflict = `recorded by Session ${f.state.session} at ${f.dependency}`;
    expect(rootRow.snapshot.problems?.[0]?.message).toContain(conflict);
    expect(formatSessionCleanupReport(explanation)).toContain(conflict);
  });

  it("bounds worktree listings per Source and rejects a dependency locked during provider lookup", async () => {
    const f = fixture();
    const listings: string[] = [];
    beforeEachGit(f.runtime, (args, cwd) => {
      if (args.includes("worktree") && args.includes("list")) {
        listings.push(cwd ?? "");
      }
    });

    const provider = f.runtime.execAsync;
    f.runtime.execAsync = async (command, args, options) => {
      if (args?.[1]?.includes("owner/root/pulls?")) {
        git(f.dependency, ["worktree", "lock", f.dependencyPath]);
      }

      return await provider(command, args, options);
    };

    const result = await decisionFor(f);

    for (const source of [f.root, f.dependency]) {
      expect(listings.filter((cwd) => cwd === source).length).toBeLessThanOrEqual(3);
    }

    expect(result.decision).toMatchObject({
      eligible: false,
      reasons: ["member-changed-during-inspection"]
    });
  });

  it.each([false, true])(
    "isolates a corrupt record with overlap=%s only with bounded ownership",
    async (overlap) => {
      const f = fixture();
      const otherRoot = overlap ? f.dependency : path.join(f.sandbox, "unrelated");

      const corrupt = {
        ...f.state,
        repos: [
          {
            sourceRoot: otherRoot,
            worktreePath: getExpectedWorktreePath(f.home, otherRoot, "broken")
          }
        ],
        rootSourceRoot: otherRoot,
        session: "broken",
        version: 1
      };

      writeFileSync(path.join(f.home, "sessions", "corrupt.yml"), stringify(corrupt));
      const report = await inspectSessionCleanup(f.runtime, f.home);
      const valid = report.sessions.find((row) => row.snapshot.session === f.state.session);
      expect(valid?.decision.eligible).toBe(!overlap);
      expect(
        report.sessions.find((row) => row.snapshot.session === null)?.decision.reasons
      ).toContain("invalid-state");
    }
  );

  it("does not bound unreadable ownership by an unrelated absolute scalar", async () => {
    const f = fixture();
    writeFileSync(
      path.join(f.home, "sessions", "corrupt.yml"),
      "unrelated: /somewhere/else\nrepos: [\n"
    );
    const result = await decisionFor(f);
    expect(result.decision.reasons).toContain("invalid-state-overlap");
  });

  it.each([
    ["hold", "held"],
    ["operation-lock", "operation-lock-present"],
    ["state-change", "state-changed-during-inspection"],
    [
      "member-change",
      expect.toBeOneOf([
        "dirty-worktree",
        "changed-during-inspection",
        "member-changed-during-inspection"
      ])
    ]
  ])("blocks a finished Session on %s", async (kind, reason) => {
    const f = fixture();

    if (kind === "hold") {
      saveSessionState(f.home, { ...f.state, cleanupHold: true });
    } else if (kind === "operation-lock") {
      writeFileSync(path.join(f.home, "lock"), "unverified lock");
    } else {
      const original = f.runtime.execAsync;
      f.runtime.execAsync = async (command, args, options) => {
        const result = await original(command, args, options);

        if (args?.[1]?.includes("owner/root/pulls?")) {
          if (kind === "state-change") {
            saveSessionState(f.home, { ...f.state, cleanupHold: true });
          } else {
            write(f.dependencyPath, "late.txt", "work arrived during Root lookup\n");
          }
        }

        return result;
      };
    }

    const result = await decisionFor(f);
    expect(result.decision).toMatchObject({ eligible: false, reasons: [reason] });
  });

  it.each(["root", "dependency"])(
    "marks a Session eligible for recovery when its %s worktree is missing and the other member is clean",
    async (missing) => {
      const f = fixture();
      const source = missing === "root" ? f.root : f.dependency;
      const target = missing === "root" ? f.rootPath : f.dependencyPath;
      git(source, ["worktree", "remove", target]);
      const result = await decisionFor(f);
      const report = createSessionCleanupReport(result);
      expect(report.outcome).toBe("eligible");
      expect(report.eligibility).toMatchObject({ eligible: true, kind: "recovery" });
      expect(
        report.members.find((member) => member.worktreePath === target)?.checks.committedWork.status
      ).toBe("not-needed");
      expect(formatSessionCleanupReport(report)).toContain("Eligible (not attempted)");
      const remaining = missing === "root" ? f.dependencyPath : f.rootPath;
      write(remaining, "untracked.txt", "unfinished work\n");
      const dirty = await decisionFor(f);
      expect(dirty.decision.eligible).toBe(false);
    }
  );

  it("lets fully absent owned members finalize, but blocks on a Session branch elsewhere", async () => {
    const f = fixture();
    git(f.root, ["worktree", "remove", f.rootPath]);
    git(f.dependency, ["worktree", "remove", f.dependencyPath]);
    const gone = await decisionFor(f);
    expect(gone.decision).toMatchObject({ eligible: true, kind: "finalization" });
    git(f.root, ["worktree", "add", path.join(f.sandbox, "elsewhere"), f.state.session]);
    const result = await decisionFor(f);
    expect(result.decision.eligible).toBe(false);
  });

  it("skips the Session and invalidates an earlier member that changes during provider lookup", async () => {
    const f = fixture();
    const { execAsync } = f.runtime;
    const inspected = Promise.withResolvers<undefined>();
    let fetched = false;

    // Hold the Root response until Git rechecks the dependency after its provider read.
    f.runtime.execAsync = async (command, args, options) => {
      const result = await execAsync(command, args, options);

      if (fetched && options?.cwd === f.dependencyPath && args?.includes("status")) {
        inspected.resolve(undefined);
      }

      if (args?.[1]?.includes("owner/dependency/pulls?")) {
        fetched = true;
      } else if (args?.[1]?.includes("owner/root/pulls?")) {
        await inspected.promise;
        write(f.dependencyPath, "late.txt", "new work\n");
      }

      return result;
    };

    const result = await decisionFor(f);
    expect(result.decision.eligible).toBe(false);
    expect(result.decision.reasons).toContain("member-changed-during-inspection");
    const report = createSessionCleanupReport(result);
    expect(report.members[0]?.checks.local.status).toBe("unknown");
    expect(report.members[0]?.checks.committedWork.status).toBe("unknown");
  });

  it.each([
    { name: "a member", oldRecord: false },
    { name: "a member at a path an old record calls its Source checkout", oldRecord: true }
  ])(
    "does not run the filters of a repository that replaces $name during a GitHub lookup",
    async ({ oldRecord }) => {
      const f = fixture();
      const { execAsync } = f.runtime;
      const filterLog = path.join(f.sandbox, "filter.log");

      if (oldRecord) {
        const [repo] = f.state.repos;
        ok(repo);
        saveSessionState(f.home, {
          ...f.state,
          repos: [
            {
              ...repo,
              sourceRoot: f.dependencyPath,
              worktreePath: path.join(f.sandbox, "old-worktree")
            }
          ],
          rootSourceRoot: f.dependencyPath,
          session: "old"
        });
      }

      f.runtime.execAsync = async (command, args, options) => {
        const result = await execAsync(command, args, options);

        if (args?.[1]?.includes("owner/dependency/pulls?")) {
          renameSync(f.dependencyPath, path.join(f.sandbox, "moved"));
          createRepo(f.dependencyPath, {
            ".gitattributes": "*.txt filter=log\n",
            "file.txt": "before\n"
          });
          git(f.dependencyPath, [
            "config",
            "filter.log.clean",
            `echo ran >> ${shellQuote(filterLog)}; cat`
          ]);
          write(f.dependencyPath, "file.txt", "after!\n");
        }

        return result;
      };

      const { sessions } = await inspectSessionCleanup(f.runtime, f.home);
      const result = sessions.find(({ snapshot }) => snapshot.session === f.state.session);
      expect(result?.decision.eligible).toBe(false);
      expect(result?.decision.reasons).toContain("member-changed-during-inspection");
      expect(existsSync(filterLog)).toBe(false);

      // Status in that repository does run the filter.
      git(f.dependencyPath, ["status"]);
      expect(existsSync(filterLog)).toBe(true);
    }
  );

  it("inspects members at the same time, without a synchronous Git read", async () => {
    const f = fixture();
    const { execAsync } = f.runtime;
    const waiting = new Set<string>();
    const everyMember = Promise.withResolvers<undefined>();

    // Neither member's first status read finishes until the other member's has started.
    f.runtime.execAsync = async (command, args, options) => {
      if (args?.includes("status") && options?.cwd) {
        waiting.add(options.cwd);

        if (waiting.size === 2) {
          everyMember.resolve(undefined);
        }

        await everyMember.promise;
      }

      return await execAsync(command, args, options);
    };

    f.runtime.exec = (command, args) => {
      throw new Error(`Synchronous read: ${command} ${args?.join(" ")}`);
    };

    const result = await decisionFor(f);
    expect(result.decision).toMatchObject({ eligible: true, kind: "live" });
  });

  it("invalidates recovery when a stale member changes registered branches", async () => {
    const f = fixture();
    const admin = git(f.dependencyPath, ["rev-parse", "--absolute-git-dir"]);
    renameSync(f.dependencyPath, path.join(f.sandbox, "moved"));
    const original = f.runtime.execAsync;
    f.runtime.execAsync = async (command, args, options) => {
      const result = await original(command, args, options);

      if (args?.[1]?.includes("owner/root/pulls?")) {
        writeFileSync(path.join(admin, "HEAD"), "ref: refs/heads/different\n");
      }

      return result;
    };

    const result = await decisionFor(f);
    expect(result.decision.eligible).toBe(false);
    expect(result.decision.reasons).toContain("member-changed-during-inspection");
  });

  it("protects a dirty child through nested retained ownership and Ordinary preflight", async () => {
    const f = fixture();
    const child = nestedChild(f, f.root);
    const rootRepo = f.state.repos.find((repo) => repo.sourceRoot === f.root);

    if (!rootRepo) {
      throw new Error("Missing Root fixture");
    }

    const childState = {
      ...f.state,
      repos: [{ ...rootRepo, worktreePath: child }],
      session: `${f.state.session}/child`
    };

    saveSessionState(f.home, childState);
    const owned = await decisionFor(f);
    expect(owned.decision.reasons).toContain("ownership-conflict");
    renameSync(
      getSessionStateFilePath(f.home, f.root, childState.session),
      path.join(f.sandbox, "retained-child.yml")
    );
    const unowned = await decisionFor(f);
    expect(unowned.decision.reasons).toContain("ownership-conflict");

    for (const force of [false, true]) {
      expect(() =>
        preflightWorktreeRemoval(createTestRuntime({ cwd: f.root }), f.root, f.rootPath, { force })
      ).toThrow(/overlaps another registered worktree/u);
    }
  });

  it("blocks the parent on a nested unowned worktree from another known Source", async () => {
    const f = fixture();
    nestedChild(f, f.dependency);
    const unowned = await decisionFor(f);
    expect(unowned.decision.eligible).toBe(false);
    expect(unowned.decision.reasons).toContain("ownership-conflict");
  });

  it("reports an unowned worktree without inferring Session membership", async () => {
    const f = fixture();
    const ordinary = path.join(f.sandbox, "ordinary");
    git(f.root, ["worktree", "add", "-b", "ordinary", ordinary]);
    const report = await inspectSessionCleanup(f.runtime, f.home, [`${f.root}/.`, f.root]);
    expect(report.unownedWorktrees).toStrictEqual([
      { branch: "ordinary", eligible: false, sourceRoot: f.root, worktreePath: ordinary }
    ]);
  });
});
