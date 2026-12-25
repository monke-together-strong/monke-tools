import { spawn } from "node:child_process";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { afterEach, expect } from "vite-plus/test";
import * as z from "zod";

import { getExpectedWorktreePath } from "../src/git.ts";
import { runCliAsync } from "../src/index.ts";
import { saveSessionState } from "../src/session-state-store.ts";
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

export const ReportSchema = z.object({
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
export const host = createTestRuntime();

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

export function sandbox() {
  return makeTempDir("global-cleanup", { parentDir: path.resolve("tmp"), realpath: false });
}

export function fixture() {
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

  const { execAsync } = runtime;

  runtime.execAsync = async (command, args, options) => {
    if (command === "git") {
      return await execAsync(command, args, options);
    }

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

export function resourceSession(modules: Record<string, string>) {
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

export function explicitResourceSession(legacy = false) {
  return resourceSession({
    slot:
      `export ${legacy ? "default " : ""}function acquire() { return { SLOT: "allocated" }; }\n` +
      'export async function release({owner}) { await Bun.write(owner.sourceRoot + "/released", "yes"); }\n'
  });
}

export function files(directory: string) {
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

/** A long-lived child inside the worktree. `attached` puts the worktree path in its argv. */
export function processIn(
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
export function ageProcess(runtime: Runtime, pid: number, days: number) {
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
export function alive(pid: number) {
  const stat = host.exec("ps", ["-o", "stat=", "-p", String(pid)], { allowFailure: true });
  const state = stat.stdout.trim();

  return state.length > 0 && !state.startsWith("Z");
}

export function preserveForwardBundle(state: SessionState) {
  for (const repo of state.repos) {
    write(repo.sourceRoot, "tracked.txt", "preserved forward content\n");
    git(repo.sourceRoot, ["commit", "-am", "preserve pending work"]);
    write(repo.worktreePath, "tracked.txt", "preserved forward content\n");
    ageWorktree(repo.worktreePath);
  }
}
