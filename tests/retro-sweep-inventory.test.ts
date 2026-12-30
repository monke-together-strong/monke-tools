import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { array, looseObject, object, string } from "zod";

import { createTempDirSync } from "../packages/kit/src/temp.ts";

const script = path.resolve(
  import.meta.dirname,
  "../skills/internal/retro-sweep/scripts/hermes-inventory.ts"
);

const storeSchema = object({
  error: string().optional(),
  records: array(looseObject({ id: string() })).optional(),
  store: string()
});

function scheduler(home: string) {
  mkdirSync(path.join(home, "cron"));
  const cron = new Database(path.join(home, "cron/executions.db"));
  cron.run(
    "CREATE TABLE executions (id, job_id, source, status, claimed_at, started_at, finished_at, delivery_outcome)"
  );

  return cron;
}

function inventory(...homes: string[]) {
  const result = Bun.spawnSync([
    process.execPath,
    script,
    "2026-12-01T00:00:00Z",
    "2026-12-01T01:00:00Z",
    ...homes
  ]);

  const stores = result.stdout
    .toString()
    .trim()
    .split("\n")
    .map((line) => storeSchema.parse(JSON.parse(line)));

  return { code: result.exitCode, stores };
}

describe("retro-sweep Hermes inventory", () => {
  it("includes every source, empty runs and tool activity on older sessions once per backing store", () => {
    using home = createTempDirSync({ prefix: "retro-inventory" });
    const alias = path.join(home.path, "alias");
    symlinkSync(home.path, alias, "dir");
    using _cron = scheduler(home.path);
    using state = new Database(path.join(home.path, "state.db"));
    state.run(`
      CREATE TABLE sessions (id, source, parent_session_id, started_at, last_activity_at, ended_at, end_reason);
      CREATE TABLE messages (session_id, timestamp, role, content);
      INSERT INTO sessions VALUES
        ('mail', 'oneshot', NULL, 1796083200, NULL, 1796083210, 'complete'),
        ('child', 'subagent', 'mail', 1796083201, NULL, NULL, NULL),
        ('quiet', 'cron', NULL, 1796083202, NULL, 1796083203, 'cron_suppressed'),
        ('human', 'discord', NULL, 1796083203, NULL, NULL, NULL),
        ('old', 'new_source', NULL, 1796083000, 1796100000, NULL, NULL),
        ('previous', 'oneshot', NULL, 1796083000, NULL, 1796083199, 'complete'),
        ('next', 'eval', NULL, 1796086800, NULL, NULL, NULL);
      INSERT INTO messages VALUES
        ('mail', 1796083201, 'user', 'private input'),
        ('mail', 1796083202, 'tool', 'private output'),
        ('old', 1796086799.9, 'tool', 'private output'),
        ('old', 1796086800, 'tool', 'next window');
    `);
    const { code, stores } = inventory(home.path, alias);
    expect(code).toBe(0);
    expect(stores).toHaveLength(2);
    const records = stores.find((row) => row.store.endsWith("/state.db"))?.records;
    expect(records?.map((row) => row.id).toSorted()).toStrictEqual([
      "child",
      "human",
      "mail",
      "old",
      "quiet"
    ]);
    expect(records).toContainEqual(expect.objectContaining({ id: "old", messages: 1 }));
    expect(records).toContainEqual(
      expect.objectContaining({ id: "child", parent_session_id: "mail" })
    );
    expect(JSON.stringify(stores)).not.toContain("private");
  });

  it("reports a missing profile database while retaining scheduler-only runs, including successes", () => {
    using home = createTempDirSync({ prefix: "retro-scheduler" });
    using cron = scheduler(home.path);
    cron.run(`
      INSERT INTO executions VALUES
        ('ok', 'job', 'builtin', 'completed', '2026-11-30T17:01:00-07:00', NULL, NULL, 'suppressed'),
        ('miss', 'job', 'builtin', 'missed', '2026-12-01T00:45:00Z', NULL, NULL, NULL),
        ('late', 'job', 'builtin', 'failed', '2026-11-30T23:59:00Z', NULL, '2026-12-01T00:01:00Z', NULL),
        ('next', 'job', 'builtin', 'claimed', '2026-12-01T01:00:00Z', NULL, NULL, NULL);
    `);
    const { code, stores } = inventory(home.path);
    expect(code).toBe(1);
    expect(stores.find((row) => row.store.endsWith("/state.db"))?.error).toMatch(/\S/u);
    expect(existsSync(path.join(home.path, "state.db"))).toBe(false);
    expect(
      stores
        .find((row) => row.store.endsWith("/executions.db"))
        ?.records?.map((row) => row.id)
        .toSorted()
    ).toStrictEqual(["late", "miss", "ok"]);
  });

  it("lists proposals still waiting for the owner, however old, without their text or a broken file hiding them", () => {
    using home = createTempDirSync({ prefix: "retro-pending" });
    const memory = path.join(home.path, "pending/memory");
    mkdirSync(memory, { recursive: true });

    for (const [id, created_at] of [
      ["july", 1_784_649_600],
      ["later", 1_796_086_800]
    ] as const) {
      writeFileSync(
        path.join(memory, `${id}.json`),
        JSON.stringify({
          created_at,
          id,
          origin: "background_review",
          payload: { content: "private lesson" },
          subsystem: "memory",
          summary: "private lesson"
        })
      );
    }

    writeFileSync(
      path.join(memory, "undated.json"),
      JSON.stringify({ id: "undated", subsystem: "memory" })
    );
    writeFileSync(path.join(memory, "broken.json"), "{");
    const { stores } = inventory(home.path);
    expect(stores.find((row) => row.store.endsWith("/broken.json"))?.error).toMatch(/\S/u);
    expect(stores.find((row) => row.store.endsWith("/pending"))?.records).toStrictEqual([
      { created_at: 1_784_649_600, id: "july", origin: "background_review", subsystem: "memory" },
      { created_at: null, id: "undated", origin: null, subsystem: "memory" }
    ]);
    expect(JSON.stringify(stores)).not.toContain("private lesson");
  });
});
