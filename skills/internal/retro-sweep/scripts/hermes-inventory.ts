#!/usr/bin/env bun

import { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

// A run may have no prompt, or only tool activity between two sweeps.
// Keep content on the host until the assigned worker opens the transcript.
const sessions = `
  SELECT s.id, s.source, s.parent_session_id, s.started_at, s.ended_at, s.end_reason,
         count(m.timestamp) AS messages
  FROM sessions s LEFT JOIN messages m
    ON m.session_id = s.id AND m.timestamp >= $start AND m.timestamp < $end
  GROUP BY s.id
  HAVING count(m.timestamp) > 0
      OR (s.started_at >= $start AND s.started_at < $end)
      OR (s.last_activity_at >= $start AND s.last_activity_at < $end)
      OR (s.ended_at >= $start AND s.ended_at < $end)
  ORDER BY s.source, s.started_at, s.id`;

// Scheduler timestamps carry local offsets. Some jobs never open a session.
const executions = `
  WITH bounds AS (SELECT julianday($start, 'unixepoch') AS lo, julianday($end, 'unixepoch') AS hi)
  SELECT id, job_id, source, status, claimed_at, started_at, finished_at, delivery_outcome
  FROM executions, bounds
  WHERE (julianday(claimed_at) >= lo AND julianday(claimed_at) < hi)
     OR (julianday(started_at) >= lo AND julianday(started_at) < hi)
     OR (julianday(finished_at) >= lo AND julianday(finished_at) < hi)
  ORDER BY job_id, julianday(claimed_at), id`;

// Hermes holds these until the owner answers, so age does not make one irrelevant.
// Keep the proposed text on the host, as with transcripts. One without a date is still listed.
const proposals = `
  SELECT json_extract($text, '$.id') AS id, json_extract($text, '$.subsystem') AS subsystem,
         json_extract($text, '$.origin') AS origin, json_extract($text, '$.created_at') AS created_at
  WHERE coalesce(json_extract($text, '$.created_at') < $end, true)`;

function stagedProposals(store: string, before: number) {
  using db = new Database(":memory:");
  const query = db.query(proposals);

  return [...new Bun.Glob("*/*.json").scanSync(store)].toSorted().flatMap((file) => {
    const proposal = path.join(store, file);

    try {
      return query.all({ $end: before, $text: readFileSync(proposal, "utf-8") });
    } catch (cause) {
      process.stdout.write(`${JSON.stringify({ error: String(cause), store: proposal })}\n`);
      process.exitCode = 1;

      return [];
    }
  });
}

const [from, to, ...homes] = Bun.argv.slice(2);
const start = Date.parse(from ?? "") / 1000;
const end = Date.parse(to ?? "") / 1000;

if (!(start < end) || homes.length === 0) {
  process.stderr.write("Usage: bun hermes-inventory.ts <start-UTC> <end-UTC> <hermes-home>...\n");
  process.exit(2);
}

const seen = new Set<string>();

for (const home of homes) {
  for (const [file, sql] of [
    ["state.db", sessions],
    ["cron/executions.db", executions]
  ] as const) {
    const store = path.resolve(home, file);

    try {
      const stat = statSync(store, { bigint: true });
      const key = `${stat.dev}:${stat.ino}`;

      if (seen.has(key)) {
        continue;
      }

      using db = new Database(store, { readonly: true });
      const records = db.query(sql).all({ $end: end, $start: start });
      process.stdout.write(`${JSON.stringify({ records, store })}\n`);
      seen.add(key);
    } catch (cause) {
      process.stdout.write(`${JSON.stringify({ error: String(cause), store })}\n`);
      process.exitCode = 1;
    }
  }

  const pending = path.resolve(home, "pending");

  if (existsSync(pending)) {
    try {
      const stat = statSync(pending, { bigint: true });
      const key = `${stat.dev}:${stat.ino}`;

      if (!seen.has(key)) {
        const records = stagedProposals(pending, end);
        process.stdout.write(`${JSON.stringify({ records, store: pending })}\n`);
        seen.add(key);
      }
    } catch (cause) {
      process.stdout.write(`${JSON.stringify({ error: String(cause), store: pending })}\n`);
      process.exitCode = 1;
    }
  }
}
