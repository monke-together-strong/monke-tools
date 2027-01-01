import { Database } from "bun:sqlite";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { array, looseObject, object, string } from "zod";

import { createTempDirSync } from "../packages/kit/src/temp.ts";

const skill = path.resolve(import.meta.dirname, "../skills/internal/retro-sweep");
const script = path.join(skill, "scripts/hermes-inventory.ts");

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

describe("retro-sweep T3 inventory", () => {
  it("discovers a sidechat at the window start even when its parent is older", () => {
    // The skill ships the SQLite fallback inline. Run that query against a synthetic T3 store.
    const guide = readFileSync(path.join(skill, "SKILL.md"), "utf-8");
    const query = /<<'SQL'\r?\n(?<sql>[\s\S]*?)\r?\nSQL\b/u.exec(guide)?.groups?.sql;

    if (!query) {
      throw new Error("Missing T3 sidechat inventory query");
    }

    using db = new Database(":memory:");
    db.run(`
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT, project_id TEXT, updated_at TEXT, deleted_at TEXT, payload_json TEXT
      );
      CREATE TABLE orchestration_v2_turn_item_positions (thread_id TEXT, ordinal INTEGER);
      INSERT INTO orchestration_v2_projection_threads VALUES
        ('parent', 'shop', '2026-11-30T20:00:00Z', NULL, '{}'),
        ('normal', 'shop', '2026-12-01T00:10:00Z', NULL, '{"lineage":{"sideChat":false}}'),
        ('old', 'shop', '2026-11-30T23:59:59Z', NULL, '{"lineage":{"sideChat":true}}'),
        ('gone', 'shop', '2026-12-01T00:05:00Z', '2026-12-01T00:06:00Z', '{"lineage":{"sideChat":true}}'),
        ('side', 'shop', '2026-11-30T17:00:00-07:00', NULL,
         '{"lineage":{"sideChat":true,"parentThreadId":"parent"},"forkedFrom":{"runId":"r7"}}');
      INSERT INTO orchestration_v2_turn_item_positions VALUES ('parent', 1), ('side', 2), ('side', 9);
    `);
    expect(db.query(query.replace("<start>", "2026-12-01T00:00:00Z")).all()).toStrictEqual([
      { fork_run: "r7", item_count: 2, parent: "parent", project_id: "shop", thread_id: "side" }
    ]);
  });
});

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
        ('resumed', 'discord', NULL, 1796000000, 1796100000, NULL, NULL),
        ('old', 'new_source', NULL, 1796083000, 1796100000, NULL, NULL),
        ('previous', 'oneshot', NULL, 1796083000, NULL, 1796083199, 'complete'),
        ('next', 'eval', NULL, 1796086800, NULL, NULL, NULL);
      INSERT INTO messages VALUES
        ('mail', 1796083201, 'user', 'private input'),
        ('mail', 1796083202, 'tool', 'private output'),
        ('resumed', 1796083200, 'user', 'private follow-up'),
        ('resumed', 1796086800, 'assistant', 'next window'),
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
      "quiet",
      "resumed"
    ]);
    expect(records).toContainEqual(expect.objectContaining({ id: "resumed", messages: 1 }));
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

describe("retro-sweep Dot metadata", () => {
  const start = "2027-01-01T20:00:00Z";
  const end = "2027-01-01T23:00:00Z";
  const before = "2026-12-20T08:00:00Z";
  const later = "2027-01-01T23:01:00Z";

  const base = {
    complete: true,
    conversation: null,
    cursor: null,
    dot: "d1",
    items: [],
    next: null,
    owner: "o1",
    purpose: "p1"
  };

  const resumed = { created: before, eligibility: "private-owner-dot", id: "c2", updated: later };

  function check(input: object[], conversation?: string) {
    using standalone = createTempDirSync({ prefix: "dot-skill" });
    const checker = path.join(standalone.path, "dot-inventory.ts");

    copyFileSync(path.join(skill, "scripts/dot-inventory.ts"), checker);

    return Bun.spawnSync(
      [
        process.execPath,
        "--no-install",
        checker,
        start,
        end,
        "o1",
        "d1",
        "p1",
        ...(conversation ? [conversation] : [])
      ],
      {
        stdin: Buffer.from(JSON.stringify(input))
      }
    );
  }

  it("selects eligible conversations through empty pages and ties, then only unique in-window events", () => {
    const result = check([
      {
        ...base,
        items: [
          { ...resumed, id: "c1", updated: start },
          { ...resumed, eligibility: "excluded", id: "c3" },
          { ...resumed, created: end, id: "c4" },
          { ...resumed, eligibility: "unknown", id: "c5", updated: before }
        ],
        next: "k1"
      },
      { ...base, cursor: "k1", next: "k2" },
      { ...base, cursor: "k2", items: [resumed, { ...resumed, id: "c1", updated: start }] }
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe(
      JSON.stringify({ pages: 3, selected: ["c1", "c2"] })
    );
    const first = { at: start, id: "m1" };

    const events = check(
      [
        { ...base, conversation: "c2", items: [{ at: before, id: "m0" }, first], next: "k3" },
        {
          ...base,
          conversation: "c2",
          cursor: "k3",
          items: [first, { at: "2027-01-01T22:59:59.999Z", id: "m2" }, { at: end, id: "m3" }]
        }
      ],
      "c2"
    );

    expect(events.exitCode).toBe(0);
    expect(events.stdout.toString().trim()).toBe(
      JSON.stringify({ pages: 2, selected: ["m1", "m2"] })
    );
  });

  it("rejects incomplete or untrusted listings before emitting any candidates or input text", () => {
    const first = { ...base, items: [resumed], next: "k1" };
    const last = { ...base, cursor: "k1" };

    for (const pages of [
      [],
      [first],
      [first, { ...last, cursor: "k2" }],
      [first, { ...last, next: "k1" }, last],
      [first, { ...last, complete: false }],
      [first, { ...last, owner: "o2" }],
      [first, { ...last, dot: "d2" }],
      [first, { ...last, purpose: "p2" }],
      [first, { ...last, items: [{ ...resumed, eligibility: "excluded" }] }],
      [first, { ...last, items: [{ ...resumed, eligibility: "unknown", id: "c3" }] }],
      [first, { ...last, items: [{ ...resumed, preview: "private sample" }] }],
      [first, { ...last, items: [{ ...resumed, created: "bad date" }] }]
    ]) {
      const result = check(pages);
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).toContain("coverage gap");
      expect(result.stderr.toString()).not.toContain("private sample");
    }

    expect(
      check([{ ...base, conversation: "c1", items: [{ at: start, id: "m1" }] }], "c2").exitCode
    ).toBe(1);
    expect(check([{ ...base, conversation: "c2", next: "k2" }], "c2").exitCode).toBe(1);
  });
});
