import { ok } from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, readFileSync, readdirSync, lstatSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as z from "zod";

import { checkoutResourceFile } from "../src/checkout-resource-store.ts";
import { getExpectedWorktreePath } from "../src/git.ts";
import { runCliAsync } from "../src/index.ts";
import { saveSessionState, getSessionStateFilePath } from "../src/session-state-store.ts";
import type { Runtime, SessionState } from "../src/types.ts";
import { ageWorktree, createRepo, git, makeTempDir, runMonke, write } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

const ActionSchema = z.object({
  command: z.string().optional(),
  recoveryCommand: z.string().optional(),
  resources: z.array(z.object({ name: z.string(), run: z.string().optional() })).optional(),
  retainedRef: z.string().optional(),
  sourceRoot: z.string(),
  step: z.string(),
  worktreePath: z.string().optional()
});

const ReportSchema = z.object({
  exitCode: z.number(),
  globalFailure: z.string().nullable(),
  sessions: z.array(
    z.object({
      execution: z.object({
        attemptedAction: ActionSchema.optional(),
        completedActions: z.array(ActionSchema).optional(),
        message: z.string().optional(),
        outcome: z.string(),
        remainingActions: z.array(ActionSchema).optional(),
        retryCleanupActions: z.array(ActionSchema).optional(),
        sourceRoot: z.string().optional(),
        step: z.string().optional()
      }),
      inspectionFailed: z.boolean(),
      members: z.array(
        z.object({
          checks: z.object({
            committedWork: z.object({ code: z.string().nullable(), status: z.string() }),
            local: z.object({ status: z.string() })
          })
        })
      ),
      outcome: z.string(),
      plannedActions: z.array(ActionSchema),
      readiness: z.string(),
      reasons: z.array(z.object({ code: z.string() })),
      session: z.string().nullable()
    })
  ),
  sources: z.array(
    z.object({
      sourceRoot: z.string(),
      status: z.enum(["inspected", "missing", "unavailable"]),
      worktreeCount: z.number().nullable()
    })
  ),
  summary: z.object({
    registeredWorktrees: z.number(),
    removedWorktrees: z.number(),
    sessionsInspected: z.number(),
    sourcesInspected: z.number(),
    sourcesSkipped: z.number(),
    wouldRemoveWorktrees: z.number()
  }),
  unavailableSources: z.array(z.string()),
  unownedWorktrees: z.array(
    z.looseObject({
      outcome: z.string().optional(),
      reason: z.string().optional(),
      worktreePath: z.string()
    })
  )
});

const children: number[] = [];
const host = createTestRuntime();

function sandbox() {
  return makeTempDir("global-cleanup", { parentDir: path.resolve("tmp"), realpath: false });
}

describe("global Session cleanup", () => {
  afterEach(() => {
    for (const pid of children.splice(0)) {
      try {
        // Each fixture owns a detached process group, including any orphaned children.
        process.kill(-pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  });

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
    expect(existsSync(home)).toBeFalsy();
  });

  function fixture() {
    const cwd = sandbox();
    const home = path.join(cwd, "home");

    const sources = ["dependency", "root"].map((name) => {
      const source = createRepo(path.join(cwd, name), { "tracked.txt": `${name}\n` });
      git(source, ["remote", "add", "origin", `https://github.com/owner/${name}.git`]);

      return source;
    });

    const root = sources.at(1);

    if (!root) {
      throw new Error("Missing fixture Root");
    }

    const states: SessionState[] = [];

    function addSession(session: string, rootSourceRoot: string = root ?? "") {
      const state: SessionState = {
        generation: { number: 1, status: "complete" },
        repos: sources
          .filter((source) => rootSourceRoot === root || source === rootSourceRoot)
          .map((sourceRoot) => {
            const worktreePath = getExpectedWorktreePath(home, sourceRoot, session);
            git(sourceRoot, ["worktree", "add", "-b", session, worktreePath]);
            ageWorktree(worktreePath);

            return {
              assignedPorts: [],
              cleanupObligated: true,
              materializationStatus: "materialized",
              preparationStatus: "prepared",
              sourceRoot,
              worktreePath
            };
          }),
        rootSourceRoot,
        session,
        version: 3
      };

      saveSessionState(home, state);
      states.push(state);

      return state;
    }

    let stdout = "";

    const runtime = createTestRuntime({
      cwd,
      env: { GIT_CEILING_DIRECTORIES: path.dirname(cwd), MONKE_HOME: home },
      onStdout: (text) => {
        stdout += text;
      }
    });

    runtime.execAsync = async (command, args) => {
      expect(command).toBe("gh");
      const endpoint = args?.[1] ?? "";
      const name = endpoint.includes("owner/dependency") ? "dependency" : "root";
      const source = sources.find((candidate) => path.basename(candidate) === name);

      if (!source) {
        throw new Error("Missing fixture Source");
      }

      const value = endpoint.includes("/git/ref/heads/")
        ? { object: { sha: git(source, ["rev-parse", "main"]) } }
        : endpoint.includes("/pulls?")
          ? [
              states
                .filter((state) => state.rootSourceRoot === source)
                .map((state, index) => ({
                  base: { ref: "main", repo: { full_name: `owner/${name}` } },
                  head: {
                    ref: state.session,
                    repo: { full_name: `owner/${name}` },
                    sha: git(source, ["rev-parse", state.session])
                  },
                  html_url: `https://github.com/owner/${name}/pull/${index + 1}`,
                  merged_at: "2026-09-06T00:00:00Z",
                  number: index + 1,
                  state: "closed"
                }))
            ]
          : { default_branch: "main", full_name: `owner/${name}` };

      return { exitCode: 0, stderr: "", stdout: JSON.stringify(value) };
    };

    async function run(dryRun = false, invocationCwd = runtime.cwd, extra: string[] = []) {
      stdout = "";
      let failure: unknown;

      try {
        await runCliAsync(["cleanup", "--json", ...(dryRun ? ["--dry-run"] : []), ...extra], {
          ...runtime,
          cwd: invocationCwd
        });
      } catch (cause) {
        failure = cause;
      }

      return { error: failure, report: ReportSchema.parse(JSON.parse(stdout)) };
    }

    return { addSession, cwd, home, root, run, runtime, sources };
  }

  function resourceSession(modules: Record<string, string>) {
    const f = fixture();
    write(
      f.root,
      "monke.yml",
      `apps: {}\nresources:\n  commands:\n${Object.keys(modules)
        .map(
          (name) =>
            `    ${name}:\n      acquire: explicit\n      run: ${name}.ts\n      outputs: [${name.toUpperCase()}]\n`
        )
        .join("")}`
    );

    for (const [name, content] of Object.entries(modules)) {
      write(f.root, `${name}.ts`, content);
    }

    git(f.root, ["add", "."]);
    git(f.root, ["commit", "-m", "Configure explicit resources"]);
    runMonke({ args: ["spawn", "feature/resources"], cwd: f.root, monkeHome: f.home });
    const worktree = getExpectedWorktreePath(f.home, f.root, "feature/resources");
    runMonke({ args: ["resources", "acquire"], cwd: worktree, monkeHome: f.home });
    ageWorktree(worktree);

    return { ...f, worktree };
  }

  function explicitResourceSession(legacy = false) {
    return resourceSession({
      slot:
        `export ${legacy ? "default " : ""}function acquire() { return { SLOT: "allocated" }; }\n` +
        'export async function release({owner}) { await Bun.write(owner.sourceRoot + "/released", "yes"); }\n'
    });
  }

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
      expect(existsSync(path.join(f.root, "released"))).toBeFalsy();
      expect(existsSync(getSessionStateFilePath(f.home, f.root, "feature/resources"))).toBeTruthy();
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
    expect(existsSync(path.join(f.root, "released"))).toBeFalsy();
    expect(existsSync(checkoutResourceFile(f.home, f.root, f.worktree))).toBeFalsy();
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
    expect(existsSync(f.worktree)).toBeTruthy();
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
    expect(existsSync(f.home)).toBeFalsy();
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
      expect(state.repos.every((repo) => existsSync(repo.worktreePath))).toBeTruthy();
      expect(
        existsSync(getSessionStateFilePath(f.home, state.rootSourceRoot, state.session))
      ).toBeTruthy();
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
    expect(state.repos.every((repo) => existsSync(repo.worktreePath))).toBeTruthy();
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
    expect(state.repos.every((repo) => !existsSync(repo.worktreePath))).toBeTruthy();
    expect(untouched.repos.every((repo) => existsSync(repo.worktreePath))).toBeTruthy();
  }, 15_000);

  it("reports missing cleanup worktrees and runs explicitly selected recovery with saved resources", async () => {
    const f = fixture();
    const state = f.addSession("feature/recover");
    const root = state.repos.at(-1);
    ok(root);
    root.cleanupCommand = "exit 99";
    root.resourceValues = [{ env: "RESOURCE_ID", value: "owned-resource" }];
    saveSessionState(f.home, state);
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
    expect(existsSync(state.repos[0]?.worktreePath ?? "")).toBeFalsy();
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
    expect(existsSync(member.worktreePath)).toBeFalsy();
    expect(existsSync(blockedMember.worktreePath)).toBeTruthy();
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
    expect(existsSync(selected)).toBeFalsy();
    expect(existsSync(untouched)).toBeTruthy();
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

    const blockers = new Map([
      [staged, `Stale registration has staged changes: ${staged}`],
      [intent, `Stale registration has staged changes: ${intent}`],
      [hidden, "hidden index entries"],
      [locked, "preserved branch"],
      [detached, "preserved branch"],
      [operation, "recovery metadata"],
      [missing, "/index"]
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
      expect(existsSync(registration)).toBeTruthy();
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
    expect(existsSync(admin)).toBeTruthy();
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
      expect(existsSync(root.worktreePath)).toBeTruthy();
      expect(
        existsSync(getSessionStateFilePath(f.home, state.rootSourceRoot, state.session))
      ).toBeTruthy();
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
      const original = f.runtime.exec;
      f.runtime.exec = (command, args, options) => {
        if (
          command === "git" &&
          options?.cwd === invocation &&
          args?.includes("worktree") &&
          args.includes("list")
        ) {
          throw new Error("Known Source registration inspection failed");
        }

        return original(command, args, options);
      };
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
    expect(existsSync(selected)).toBeTruthy();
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
    expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBeTruthy();
    expect(existsSync(state.repos.at(-1)?.worktreePath ?? "")).toBeTruthy();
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
      const original = f.runtime.exec;
      f.runtime.exec = (command, args, options) => {
        if (
          command === "git" &&
          options?.cwd === invocation &&
          args?.includes("worktree") &&
          args.includes("list")
        ) {
          throw new Error("Known Source registration inspection failed");
        }

        return original(command, args, options);
      };

      const result = await f.run(false, invocation, [root.worktreePath]);
      expect(readFileSync(path.join(nested, "unfinished.txt"), "utf-8")).toBe("unique work");
      expect(result.report.sessions[0]?.outcome).toBe("skipped");
      expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBeTruthy();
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
    expect(existsSync(busy)).toBeTruthy();
    expect(existsSync(idle)).toBeTruthy();
    expect(alive(busyPid)).toBeTruthy();
    ok(newPid !== undefined);
    expect(alive(newPid)).toBeTruthy();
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

    expect(roots.every((dir) => existsSync(dir))).toBeTruthy();
  }, 15_000);

  it.each([false, true])(
    "retains sanitized authentication diagnostics for ordinary worktrees, dirty=%s",
    async (dirty) => {
      const f = fixture();
      const selected = path.join(f.cwd, "ordinary");
      git(f.root, ["worktree", "add", "-b", "ordinary", selected]);
      ageWorktree(selected);
      const secret = "synthetic-credential-must-not-appear";
      f.runtime.execAsync = async () => {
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

      expect(existsSync(selected)).toBeTruthy();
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

      expect(existsSync(selected)).toBeTruthy();
      expect(result.report.unownedWorktrees).toStrictEqual(
        expect.arrayContaining([
          expect.objectContaining({ outcome: "failed", worktreePath: selected })
        ])
      );
    },
    15_000
  );

  function files(directory: string) {
    return Object.fromEntries(
      readdirSync(directory, { encoding: "utf-8", recursive: true }).map((relative) => {
        const target = path.join(directory, relative);
        const stat = lstatSync(target);

        return [
          relative,
          {
            content: stat.isFile() ? readFileSync(target).toString("base64") : null,
            mode: stat.mode,
            mtime: stat.mtimeMs
          }
        ];
      })
    );
  }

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
      expect(
        existsSync(getSessionStateFilePath(f.home, state.rootSourceRoot, state.session))
      ).toBeFalsy();

      for (const repo of state.repos) {
        expect(existsSync(repo.worktreePath)).toBeFalsy();
        expect(git(repo.sourceRoot, ["rev-parse", "--verify", state.session])).toBe(
          tips.get(repo.sourceRoot)
        );
      }
    }

    expect(existsSync(unowned)).toBeTruthy();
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
      expect(existsSync(repo.worktreePath)).toBeTruthy();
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
      expect(existsSync(repo.worktreePath)).toBeTruthy();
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
      expect(existsSync(repo.worktreePath)).toBeTruthy();
    }
  }, 30_000);

  /** A long-lived child inside the worktree. `attached` puts the worktree path in its argv. */
  function processIn(
    worktreePath: string,
    attached: boolean,
    command = "trap '' TERM; sleep 60 & wait"
  ) {
    // oxlint-disable-next-line mts/no-raw-detached-spawn -- Cleanup must discover an unmanaged worktree process; afterEach kills its group.
    const child = spawn("sh", ["-c", command, ...(attached ? [worktreePath] : [])], {
      cwd: worktreePath,
      detached: true,
      stdio: "ignore"
    });

    child.unref();
    const { pid } = child;

    if (pid === undefined) {
      throw new Error("Missing child pid");
    }

    children.push(pid);

    return pid;
  }

  /** Report the child as `days` old to Cleanup's process scan without waiting. */
  function ageProcess(runtime: Runtime, pid: number, days: number) {
    const original = runtime.exec;
    const started = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const stamp = `${started.toDateString().slice(0, 3)} ${started.toDateString().slice(4, 7)} ${String(started.getDate()).padStart(2, " ")} ${started.toTimeString().slice(0, 8)} ${started.getFullYear()}`;
    runtime.exec = (command, args, options) => {
      const result = original(command, args, options);

      if (command !== "ps") {
        return result;
      }

      const stdout = result.stdout
        .split("\n")
        .map((line) =>
          new RegExp(`^\\s*${pid}\\s`, "u").test(line)
            ? line.replace(/\S+ \S+\s+\d+ \d\d:\d\d:\d\d \d{4}/u, stamp)
            : line
        )
        .join("\n");

      return { ...result, stdout };
    };
  }

  /**
   * A killed child stays a zombie until this test process reaps it, so check the state, not the
   * signal.
   */
  function alive(pid: number) {
    const stat = host.exec("ps", ["-o", "stat=", "-p", String(pid)], { allowFailure: true });
    const state = stat.stdout.trim();

    return state.length > 0 && !state.startsWith("Z");
  }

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
        expect(alive(member), `pid ${member} should be stopped`).toBeFalsy();
      }

      expect(existsSync(termMarker)).toBe(!forceKill);
      expect(bystanders.filter((bystander) => !alive(bystander))).toStrictEqual([]);
      expect(result.report.sessions[0]).toMatchObject({ outcome: "cleaned" });
      expect(result.report.sessions[0]?.execution.completedActions?.[0]).toMatchObject({
        sourceRoot: dependency.sourceRoot,
        step: "process-stop"
      });
      expect(existsSync(dependency.worktreePath)).toBeFalsy();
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
      expect(existsSync(member.worktreePath)).toBeTruthy();
    }

    expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBeTruthy();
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
      expect(alive(pid)).toBeTruthy();
      expect(row).toMatchObject({
        execution: { outcome: "skipped", step: "process-stop" },
        outcome: "skipped"
      });
      expect(row?.execution.message).toContain("is in use");

      for (const repo of state.repos) {
        expect(existsSync(repo.worktreePath)).toBeTruthy();
      }

      expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBeTruthy();
    }
  }, 30_000);

  it("prevents ordinary resource recovery when process shutdown inspection fails", async () => {
    const f = fixture();
    const selected = path.join(f.cwd, "ordinary-shutdown-failure");
    git(f.root, ["worktree", "add", "-b", "ordinary", selected]);
    ageWorktree(selected);
    const pid = processIn(selected, true);
    await expect.poll(() => alive(pid)).toBeTruthy();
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

    expect(existsSync(path.join(f.root, "recovery-started"))).toBeFalsy();
    expect(existsSync(selected)).toBeTruthy();
    expect(alive(pid)).toBeTruthy();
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
      await expect.poll(() => pids.every(alive)).toBeTruthy();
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
        expect(existsSync(candidate)).toBeTruthy();
      }

      expect(pids.every(alive)).toBeTruthy();
      expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBeTruthy();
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
      expect(alive(pid)).toBeTruthy();
      expect(result.report.sessions[0]?.outcome).toBe("failed");

      for (const candidate of state.repos) {
        expect(existsSync(candidate.worktreePath)).toBeTruthy();
      }

      expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBeTruthy();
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
    expect(alive(pid)).toBeTruthy();
    expect(result.report.sessions[0]).toMatchObject({ outcome: "cleaned" });
    expect(result.report.sessions[0]?.execution.completedActions?.[0]?.step).not.toBe(
      "process-stop"
    );
    expect(existsSync(dependency.worktreePath)).toBeFalsy();
  }, 30_000);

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
    expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBeTruthy();
    f.runtime.exec = original;
    const retry = await f.run();
    expect(retry.error).toBeUndefined();
    expect(retry.report.summary.removedWorktrees).toBe(1);
    expect(retry.report.sessions[0]?.outcome).toBe("cleaned");
  }, 30_000);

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
      expect(existsSync(repo.worktreePath)).toBeTruthy();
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
      expect(existsSync(repo.worktreePath)).toBeTruthy();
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
        expect(existsSync(repo.worktreePath)).toBeFalsy();
      }

      expect(existsSync(getSessionStateFilePath(f.home, f.root, state.session))).toBeFalsy();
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
    expect(row?.inspectionFailed).toBeFalsy();
    expect(row?.reasons.map((reason) => reason.code)).toStrictEqual(["source-missing"]);
    expect(row?.members[0]?.checks.local.status).toBe("blocked");
    const result = await f.run();
    expect(result.error).toBeUndefined();
    expect(
      result.report.sessions.find((session) => session.session === clean.session)?.outcome
    ).toBe("cleaned");
    expect(
      existsSync(getSessionStateFilePath(f.home, dead.rootSourceRoot, dead.session))
    ).toBeTruthy();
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
    expect(existsSync(path.join(f.home, "lock"))).toBeFalsy();
    expect(existsSync(path.join(f.home, "lock.reclaim"))).toBeTruthy();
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
      expect(existsSync(repo.worktreePath)).toBeTruthy();
    }
  }, 30_000);

  function preserveForwardBundle(state: SessionState) {
    for (const repo of state.repos) {
      write(repo.sourceRoot, "tracked.txt", "preserved forward content\n");
      git(repo.sourceRoot, ["commit", "-am", "preserve pending work"]);
      write(repo.worktreePath, "tracked.txt", "preserved forward content\n");
      ageWorktree(repo.worktreePath);
    }
  }

  it("removes members with a verified forward bundle in Cleanup using member-specific permission", async () => {
    const f = fixture();
    const state = f.addSession("feature/forward");
    preserveForwardBundle(state);
    const result = await f.run();
    expect(result.error).toBeUndefined();
    expect(result.report.sessions[0]?.outcome).toBe("cleaned");

    for (const repo of state.repos) {
      expect(existsSync(repo.worktreePath)).toBeFalsy();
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
      expect(existsSync(repo.worktreePath)).toBeTruthy();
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
      expect(existsSync(repo.worktreePath)).toBeTruthy();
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
        expect(existsSync(repo.worktreePath)).toBeTruthy();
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
      expect(existsSync(repo.worktreePath)).toBeTruthy();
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
      expect(existsSync(repo.worktreePath)).toBeFalsy();
    }
  }, 30_000);
});
