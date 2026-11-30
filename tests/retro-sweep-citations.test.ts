import { Database } from "bun:sqlite";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { verifyReportCitations } from "../skills/internal/retro-sweep/scripts/verify-report-citations.ts";
import type { RemoteThreadMap } from "../skills/internal/retro-sweep/scripts/verify-report-citations.ts";
import { makeTempDir, write } from "./helpers.ts";

interface FixturePayload {
  output?: string;
  text?: string;
}

interface FixtureItem {
  ordinal: number;
  payload: FixturePayload;
  type?: string;
}

function createStateDb(dir: string, envId: string, threads: Record<string, FixtureItem[]>): string {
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

describe("retro-sweep citation verifier", () => {
  it("verifies dense 0-based citations in canonical, reverse, range, ellipsis, and encoded-id forms", () => {
    const dir = makeTempDir("retro-citations-valid");
    const envId = "env-local";

    const dbPath = createStateDb(dir, envId, {
      "mcp:launch:abc": [
        { ordinal: 1_000_001, payload: { text: "Starting cleanup job" } },
        { ordinal: 1_000_002, payload: { output: "can return success after a failed run" } }
      ],
      "thread-1": [
        { ordinal: 1_000_001, payload: { text: "First turn" } },
        { ordinal: 2_000_001, payload: { text: "Look at `main` — it has failed typecheck" } },
        {
          ordinal: 2_000_002,
          payload: { text: "on its last three pushes after PR #12 merged." }
        }
      ]
    });

    const report = [
      "### G1. Example",
      `Evidence: [First Thread](t3-thread://v2/${envId}/thread-1) @1–2: "main - it has failed ... last three pushes".<br>Since then: Fixed.`,
      `Evidence: “can return success after a failed run” at @1. [Cleanup E2E](t3-thread://v2/${envId}/mcp%3Alaunch%3Aabc)`
    ].join("\n");

    const result = verifyReportCitations(report, new Map([[envId, dbPath]]));

    expect(result.failures).toStrictEqual([]);
    expect(result.checkedCitations).toBe(2);
    expect(result.checkedEnvironments).toStrictEqual([envId]);
  });

  it("rejects a quote attached to the wrong thread", () => {
    const dir = makeTempDir("retro-citations-swapped");
    const envId = "env-local";

    const dbPath = createStateDb(dir, envId, {
      "thread-right": [{ ordinal: 1_000_001, payload: { text: "use the configured cli" } }],
      "thread-wrong": [
        { ordinal: 1_000_001, payload: { text: "Reviewing unrelated build settings" } }
      ]
    });

    const report = `Evidence: “use the configured cli” at @0. [Wrong Thread](t3-thread://v2/${envId}/thread-wrong)\n`;
    const result = verifyReportCitations(report, new Map([[envId, dbPath]]));

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({
      kind: "quote_mismatch",
      line: 1,
      threadId: "thread-wrong"
    });
  });

  it("rejects raw sparse SQLite ordinals and reports the 0-based t3_thread_read position", () => {
    const dir = makeTempDir("retro-citations-sparse");
    const envId = "env-local";

    const dbPath = createStateDb(dir, envId, {
      "thread-helper": [
        { ordinal: 1_000_001, payload: { text: "Turn 0" } },
        { ordinal: 1_000_005, payload: { text: "the helper posted the test payload" } }
      ]
    });

    const report = [
      `Evidence: [Helper Run](t3-thread://v2/${envId}/thread-helper) @1000005: "the helper posted".`,
      `Evidence: [Helper Run](t3-thread://v2/${envId}/thread-helper) @1000005–9: "the helper posted".`
    ].join("\n");

    const result = verifyReportCitations(report, new Map([[envId, dbPath]]));

    expect(result.failures.map((failure) => failure.kind)).toStrictEqual([
      "sparse_ordinal",
      "invalid_range"
    ]);
    expect(result.failures[0]?.detail).toContain("use @1");
  });

  it("fails unmapped remote environments by default and verifies them when mapped over ssh", () => {
    const localDir = makeTempDir("retro-citations-local");
    const localEnv = "env-local";
    const remoteEnv = "env-remote";
    const localDb = createStateDb(localDir, localEnv, {});

    const report = `Evidence: [Remote Thread](t3-thread://v2/${remoteEnv}/thread-remote) @1: "use the configured cli".\n`;

    const unmapped = verifyReportCitations(report, new Map([[localEnv, localDb]]));

    expect(unmapped.failures.map((failure) => failure.kind)).toStrictEqual([
      "unmapped_environment"
    ]);

    const remoteRows: RemoteThreadMap = new Map([
      [
        "thread-remote",
        [
          { densePosition: 0, rawOrdinal: 1_000_001, searchableText: "Setup" },
          {
            densePosition: 1,
            rawOrdinal: 2_000_001,
            searchableText: "use the configured cli"
          }
        ]
      ]
    ]);

    const verified = verifyReportCitations(report, new Map([[localEnv, localDb]]), {
      loadRemoteThreads(host, threadIds) {
        expect(host).toBe("remote-host");
        expect(threadIds).toStrictEqual(["thread-remote"]);

        return remoteRows;
      },
      sshByEnv: new Map([[remoteEnv, "remote-host"]])
    });

    expect(verified.failures).toStrictEqual([]);
    expect(verified.checkedEnvironments).toStrictEqual([remoteEnv]);
  });

  it("runs as a CLI inferring sibling environment-id and exits non-zero on citation errors", async () => {
    const dir = makeTempDir("retro-citations-cli");
    const envId = "env-cli";

    const dbPath = createStateDb(dir, envId, {
      "thread-1": [{ ordinal: 1_000_001, payload: { text: "exact quote here" } }]
    });

    const script = path.resolve(
      import.meta.dirname,
      "../skills/internal/retro-sweep/scripts/verify-report-citations.ts"
    );

    const goodReport = path.join(dir, "good.md");
    const badReport = path.join(dir, "bad.md");
    write(
      dir,
      "good.md",
      `Evidence: [T](t3-thread://v2/${envId}/thread-1) @0: "exact quote here".\n`
    );
    write(dir, "bad.md", `Evidence: [T](t3-thread://v2/${envId}/thread-1) @0: "wrong quote".\n`);

    const run = async (reportFile: string) => {
      const child = Bun.spawn([process.execPath, script, reportFile, "--db", dbPath], {
        stderr: "pipe",
        stdout: "pipe"
      });

      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text()
      ]);

      return { exitCode, stderr, stdout };
    };

    const ok = await run(goodReport);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain("Verified 1 citation(s)");

    const fail = await run(badReport);
    expect(fail.exitCode).toBe(1);
    expect(fail.stderr).toContain("[quote_mismatch]");
  });
});
