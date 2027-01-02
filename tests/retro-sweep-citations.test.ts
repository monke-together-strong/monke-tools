import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { array, number, object, string } from "zod";

import { makeTempDir, write } from "./helpers.ts";

const scriptPath = path.resolve(
  import.meta.dirname,
  "../skills/internal/retro-sweep/scripts/verify-report-citations.ts"
);

interface FixtureItem {
  ordinal: number;
  payload: { output?: string; text?: string };
  type?: string;
}

const VerificationResultSchema = object({
  checkedEnvironments: array(string()),
  failures: array(
    object({
      detail: string(),
      envId: string(),
      kind: string(),
      line: number(),
      threadId: string()
    })
  ),
  skippedCitations: number(),
  skippedEnvironments: array(string()),
  verifiedCitations: number()
});

function createStateDb(dir: string, envId: string, threads: Record<string, FixtureItem[]>) {
  const dbPath = path.join(dir, "statev2.sqlite");
  write(dir, "environment-id", `${envId}\n`);

  const db = new Database(dbPath);

  try {
    db.run(`
      CREATE TABLE orchestration_v2_projection_turn_items (
        turn_item_id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        payload_json TEXT
      );
      CREATE TABLE orchestration_v2_turn_item_positions (
        thread_id TEXT NOT NULL,
        turn_item_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL
      );
    `);

    const insertItem = db.prepare(
      "INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, type, payload_json) VALUES (?, ?, ?)"
    );

    const insertPos = db.prepare(
      "INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal) VALUES (?, ?, ?)"
    );

    let counter = 0;

    for (const [threadId, items] of Object.entries(threads)) {
      for (const item of items) {
        counter += 1;
        const itemId = `item-${counter}`;
        insertItem.run(itemId, item.type ?? "user_message", JSON.stringify(item.payload));
        insertPos.run(threadId, itemId, item.ordinal);
      }
    }
  } finally {
    db.close();
  }

  return dbPath;
}

async function runCli(
  args: string[],
  options: {
    cwd?: string;
    home: string;
    pathPrefix?: string;
    sshArgsLog?: string;
    sshRemoteHome?: string;
  }
) {
  const env = {
    ...process.env,
    HOME: options.home,
    ...(options.pathPrefix === undefined
      ? {}
      : { PATH: `${options.pathPrefix}${path.delimiter}${process.env.PATH ?? ""}` }),
    ...(options.sshArgsLog === undefined ? {} : { RETRO_SSH_ARGS_LOG: options.sshArgsLog }),
    ...(options.sshRemoteHome === undefined ? {} : { RETRO_SSH_REMOTE_HOME: options.sshRemoteHome })
  };

  const child = Bun.spawn([process.execPath, scriptPath, ...args], {
    cwd: options.cwd,
    env,
    stderr: "pipe",
    stdout: "pipe"
  });

  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text()
  ]);

  return { exitCode, stderr, stdout };
}

function createSshShim() {
  const shimDir = makeTempDir("retro-ssh-shim");
  const shimPath = path.join(shimDir, "ssh");

  write(
    shimDir,
    "ssh",
    `${[
      "#!/bin/sh",
      'printf \'%s\\n\' "$@" > "$RETRO_SSH_ARGS_LOG"',
      'exec env HOME="$RETRO_SSH_REMOTE_HOME" python3 -'
    ].join("\n")}\n`
  );
  chmodSync(shimPath, 0o755);

  return shimDir;
}

describe("retro-sweep citation verifier", () => {
  it("verifies valid citations and ignores Out of scope, Deferred, prose quotes, code spans, and package versions", async () => {
    const dir = makeTempDir("retro-citations-valid");
    const home = makeTempDir("retro-citations-home-empty");
    const envId = "env-local";

    const dbPath = createStateDb(dir, envId, {
      "mcp:launch:abc": [
        { ordinal: 1_000_001, payload: { text: "Starting cleanup job" } },
        { ordinal: 1_000_002, payload: { output: "can return success after a failed run" } }
      ],
      "thread-1": [
        { ordinal: 1_000_001, payload: { text: "row zero ends with alpha" } },
        { ordinal: 2_000_001, payload: { text: "Look at `main` — it has failed typecheck" } },
        {
          ordinal: 2_000_002,
          payload: { text: "on its last three pushes after PR #12 merged and beta starts." }
        },
        {
          ordinal: 2_000_003,
          payload: { text: "[docs](https://example.com) is required at @12" }
        }
      ]
    });

    const reportPath = path.join(dir, "report.md");
    write(
      dir,
      "report.md",
      [
        "### G1. Example",
        "Evidence: source:s1/c2 @event:m9. Private delivery receipt.",
        `Evidence: [First Thread](t3-thread://v2/${envId}/thread-1) @1–2: "main - it has failed ... last three pushes" (on bun@1.4.4, node@20-alpine, \`bun@9.9.9\`, \`mt "ignored"\`).<br>Since then: Fixed in [PR #42](https://example.com/42) ("export PATH") after [First Thread](t3-thread://v2/${envId}/thread-1).`,
        `Evidence: “can return success after a failed run” at @1. [Cleanup E2E](t3-thread://v2/${envId}/mcp%3Alaunch%3Aabc)`,
        `Evidence: [First Thread](t3-thread://v2/${envId}/thread-1) @3:`,
        `"[docs](https://example.com) is required at @12" (see [PR "note"](https://example.com/@99)).`,
        `Since then: Fixed per [First Thread](t3-thread://v2/${envId}/thread-1) @0, @2: "alpha ... beta".`,
        `Evidence: [First Thread](t3-thread://v2/${envId}/thread-1) @0, @1: "alpha look at main".`,
        `Evidence: [First Thread](t3-thread://v2/${envId}/thread-1) @0: "ends with alpha".`,
        `Could have continued: after the first reply, before "check again".`,
        `Evidence: [First Thread](t3-thread://v2/${envId}/thread-1) @0: "ends with alpha".`,
        `Hands-off test: replay "please sort out my bag" with no later nudge.`,
        "",
        "```markdown",
        `Evidence: [Code Fence Example](t3-thread://v2/${envId}/missing-thread) @999: "fake quote".`,
        "```",
        "",
        "## Out of scope",
        "",
        `- [Auth bug](t3-thread://v2/${envId}/thread-1): OAuth fails with "invalid_grant".`,
        "",
        "## Deferred",
        "",
        `- [Deferred Thread](t3-thread://v2/${envId}/thread-deferred) (waiting)`
      ].join("\n")
    );

    const run = await runCli([reportPath, "--db", dbPath, "--json"], { home });

    expect(run.exitCode).toBe(0);
    expect(run.stderr).toBe("");

    const result = VerificationResultSchema.parse(JSON.parse(run.stdout));
    expect(result.failures).toStrictEqual([]);
    expect(result.verifiedCitations).toBe(7);
    expect(result.skippedCitations).toBe(0);
    expect(result.checkedEnvironments).toStrictEqual([envId]);
  });

  it("rejects swapped quotes, sparse ordinals, malformed ranges, wrapped/link mismatches, skipped gaps, nested titles, and bare URLs", async () => {
    const dir = makeTempDir("retro-citations-invalid");
    const home = makeTempDir("retro-citations-home-empty");
    const envId = "env-local";

    const dbPath = createStateDb(dir, envId, {
      "thread-gap": [
        { ordinal: 1_000_001, payload: { text: "row zero ends with alpha" } },
        { ordinal: 1_000_002, payload: { text: "middle row separates them" } },
        { ordinal: 1_000_003, payload: { text: "beta starts row two" } }
      ],
      "thread-helper": [
        { ordinal: 1_000_001, payload: { text: "is required" } },
        { ordinal: 1_000_005, payload: { text: "the helper posted the test payload" } }
      ]
    });

    const reportPath = path.join(dir, "invalid.md");
    write(
      dir,
      "invalid.md",
      [
        `Evidence: “use the configured cli” at @0. [Helper](t3-thread://v2/${envId}/thread-helper)`,
        `Evidence: [Helper](t3-thread://v2/${envId}/thread-helper) @1000005: "the helper posted".`,
        `Evidence: [Helper](t3-thread://v2/${envId}/thread-helper) @1000005–9: "the helper posted".`,
        `Evidence: [Helper](t3-thread://v2/${envId}/thread-helper) @0–: "is required".`,
        `Evidence: [Helper](t3-thread://v2/${envId}/thread-helper) @-1: "totally invented quote".`,
        `Evidence: [Helper](t3-thread://v2/${envId}/thread-helper): "quoted without position".`,
        `Evidence: [Helper](t3-thread://v2/${envId}/thread-helper) @9007199254740992–9007199254740992.`,
        `Evidence: [Helper](t3-thread://v2/${envId}/thread-helper) @0:`,
        `"wrong quote on continuation line".`,
        `Evidence: [Helper](t3-thread://v2/${envId}/thread-helper) @0: "[docs](https://example.com) is required".`,
        `Evidence: [Gap](t3-thread://v2/${envId}/thread-gap) @0, @2: "alpha beta".`,
        `Evidence: [Helper](t3-thread://v2/${envId}/thread-helper) @0: "alpha<br>beta".`,
        `Evidence: [Helper](t3-thread://v2/${envId}/thread-helper) @0 \`a; b\`: "wrong after code semicolon".`,
        `Evidence: [Fix [BUG] crash](t3-thread://v2/${envId}/thread-helper) @0: "invented".`,
        `Evidence: t3-thread://v2/${envId}/thread-helper @0: "invented bare".`,
        `Evidence: "is required" at @0 [Helper](t3-thread://v2/${envId}/thread-helper); [Missing](t3-thread://v2/${envId}/thread-missing) @99: "invented b".`,
        `Evidence: "is required" at @0 [Helper](t3-thread://v2/${envId}/thread-helper) [Gap](t3-thread://v2/${envId}/thread-gap) @99: "invented b".`,
        "",
        "## Deferred ##",
        "",
        "### Details",
        "",
        `Evidence: [Skipped](t3-thread://v2/${envId}/thread-missing) @0: "ignored inside deferred".`,
        "",
        "# Findings",
        "",
        `Evidence: [Helper](t3-thread://v2/${envId}/thread-helper) @0: "wrong after level-1 heading".`
      ].join("\n")
    );

    const run = await runCli([reportPath, "--db", dbPath, "--json"], { home });

    expect(run.exitCode).toBe(1);

    const result = VerificationResultSchema.parse(JSON.parse(run.stdout));
    expect(result.verifiedCitations).toBe(1);
    expect(result.checkedEnvironments).toStrictEqual([envId]);
    expect(result.failures.map((failure) => failure.kind)).toStrictEqual([
      "ambiguous_layout",
      "quote_mismatch",
      "sparse_ordinal",
      "invalid_range",
      "invalid_range",
      "invalid_range",
      "missing_position",
      "invalid_range",
      "quote_mismatch",
      "quote_mismatch",
      "quote_mismatch",
      "quote_mismatch",
      "quote_mismatch",
      "quote_mismatch",
      "quote_mismatch",
      "missing_thread",
      "quote_mismatch"
    ]);
    expect(result.failures.find((failure) => failure.kind === "sparse_ordinal")?.detail).toContain(
      "use @1"
    );
  });

  it("auto-loads local store alongside --db/--ssh, verifies remote stores via ssh, and rejects remote environment-id mismatches", async () => {
    const localHome = makeTempDir("retro-local-home");
    const remoteHome = makeTempDir("retro-remote-home");
    const workDir = makeTempDir("retro-multi-host");
    const injectedThreadId = "mcp:launch:abc; touch /tmp/pwned";

    createStateDb(path.join(localHome, ".t3", "userdata"), "env-local", {
      "thread-local": [{ ordinal: 1_000_001, payload: { text: "local evidence quote" } }]
    });

    const remoteDb = createStateDb(path.join(remoteHome, ".t3", "userdata"), "env-rémote", {
      [injectedThreadId]: [
        { ordinal: 1_000_001, payload: { text: "Setup" } },
        { ordinal: 2_000_001, payload: { text: "use the configured cli" } }
      ]
    });

    const reportPath = path.join(workDir, "cross-host.md");
    write(
      workDir,
      "cross-host.md",
      [
        `Evidence: [Local](t3-thread://v2/env-local/thread-local) @0: "local evidence quote".`,
        `Evidence: [Remote](t3-thread://v2/${encodeURIComponent("env-rémote")}/${encodeURIComponent(injectedThreadId)}) @1: "use the configured cli".`
      ].join("\n")
    );

    const unmapped = await runCli([reportPath], { home: localHome });
    expect(unmapped.exitCode).toBe(1);
    expect(unmapped.stderr).toContain("[unmapped_environment]");

    const allowedUnmapped = await runCli([reportPath, "--allow-unmapped"], { home: localHome });
    expect(allowedUnmapped.exitCode).toBe(0);
    expect(allowedUnmapped.stdout).toContain(
      "Verified 1 citation(s) across 1 environment(s); skipped 1 unmapped citation(s) (env-rémote)."
    );

    const withRemoteDb = await runCli([reportPath, "--db", `env-rémote=${remoteDb}`], {
      home: localHome
    });

    expect(withRemoteDb.exitCode).toBe(0);
    expect(withRemoteDb.stdout).toContain("Verified 2 citation(s) across 2 environment(s).");

    const argsLog = path.join(workDir, "ssh-args.txt");
    const shimDir = createSshShim();

    const viaSsh = await runCli([reportPath, "--ssh", "env-rémote=remote-host"], {
      home: localHome,
      pathPrefix: shimDir,
      sshArgsLog: argsLog,
      sshRemoteHome: remoteHome
    });

    expect(viaSsh.exitCode).toBe(0);
    expect(viaSsh.stdout).toContain("Verified 2 citation(s) across 2 environment(s).");

    const argsText = await Bun.file(argsLog).text();
    const capturedArgv = argsText.trim().split("\n");
    expect(capturedArgv).toStrictEqual([
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "--",
      "remote-host",
      "python3",
      "-"
    ]);

    const mismatchReport = path.join(workDir, "mismatch.md");
    write(
      workDir,
      "mismatch.md",
      `Evidence: [Wrong Env](t3-thread://v2/env-expected/${encodeURIComponent(injectedThreadId)}) @1: "use the configured cli".\n`
    );

    const envMismatch = await runCli([mismatchReport, "--ssh", "env-expected=remote-host"], {
      home: localHome,
      pathPrefix: shimDir,
      sshArgsLog: argsLog,
      sshRemoteHome: remoteHome
    });

    expect(envMismatch.exitCode).toBe(1);
    expect(envMismatch.stderr).toContain("expected env-expected, got env-rémote");
  });

  it("validates CLI flags and operands and reports runtime errors without stack traces", async () => {
    const dir = makeTempDir("retro-citations-cli");
    const home = makeTempDir("retro-citations-home-empty");

    const dashDb = path.join(dir, "-store.sqlite");

    const validDb = createStateDb(dir, "env-dash", {
      "thread-1": [{ ordinal: 1_000_001, payload: { text: "exact quote here" } }]
    });

    await Bun.write(dashDb, Bun.file(validDb));

    const reportPath = path.join(dir, "report.md");
    write(
      dir,
      "report.md",
      `Evidence: [T](t3-thread://v2/env-dash/thread-1) @0: "exact quote here".\n`
    );

    const help = await runCli(["--help"], { home });
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("Usage: bun verify-report-citations.ts");

    const invalidCases = [
      [reportPath, "--db", "--json"],
      [reportPath, "--db", "env-a="],
      [reportPath, "--db", "=/tmp/statev2.sqlite"],
      [reportPath, "--db="],
      [reportPath, "--ssh", "env-a= "],
      [reportPath, "--ssh", " =remote-host"],
      [reportPath, "--ssh", "env-a=-oProxyCommand=bad"]
    ];

    for (const args of invalidCases) {
      const res = await runCli(args, { home });
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("Usage: bun verify-report-citations.ts");
    }

    const dashPathOk = await runCli([reportPath, "--db", "./-store.sqlite"], { cwd: dir, home });
    expect(dashPathOk.exitCode).toBe(0);
    expect(dashPathOk.stdout).toContain("Verified 1 citation(s) across 1 environment(s).");

    const localEnvMismatch = await runCli([reportPath, "--db", `env-other=${validDb}`], { home });
    expect(localEnvMismatch.exitCode).toBe(1);
    expect(localEnvMismatch.stderr).toContain("expected env-other, got env-dash");

    const noMetaDir = makeTempDir("retro-no-meta");
    const copiedDb = path.join(noMetaDir, "statev2.sqlite");
    await Bun.write(copiedDb, Bun.file(validDb));

    const explicitCopyOk = await runCli([reportPath, "--db", `env-dash=${copiedDb}`], { home });
    expect(explicitCopyOk.exitCode).toBe(0);

    const missingMeta = await runCli([reportPath, "--db", copiedDb], { home });

    expect(missingMeta.exitCode).toBe(1);
    expect(missingMeta.stderr).toContain("Cannot infer environment ID");
    expect(missingMeta.stderr).not.toMatch(/^\s*at\s+/mu);
  });
});
