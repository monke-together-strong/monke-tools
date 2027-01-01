#!/usr/bin/env bun

// The caller verifies the grant independently. This script must also run from
// a standalone skill installation without downloading dependencies.
import assert from "node:assert/strict";

const [from, until, owner, dot, purpose, conversation] = Bun.argv.slice(2);

function alias(value: string) {
  assert.match(value, /^[a-z][0-9]{1,8}$/iu);

  return value;
}

function instant(value: string) {
  assert.match(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u);
  const time = Date.parse(value);
  assert.equal(
    new Date(time).toISOString(),
    value.includes(".") ? value : value.replace("Z", ".000Z")
  );

  return time;
}

// JSON.parse is the only input boundary. Compare each object with its exact
// projection so unexpected fields and coerced values cannot pass validation.
function readPages(text: string) {
  const pages: unknown = JSON.parse(text);
  assert.ok(Array.isArray(pages) && pages.length > 0);

  const inputs: unknown[] = pages;

  return inputs.map((raw) => {
    assert.ok(raw instanceof Object && "cursor" in raw && "next" in raw && "items" in raw);
    assert.ok(Array.isArray(raw.items));
    const currentToken = String(raw.cursor);
    const nextToken = String(raw.next);
    const cursor = raw.cursor === null ? null : alias(currentToken);
    const next = raw.next === null ? null : alias(nextToken);
    const items: unknown[] = raw.items;

    const page = {
      complete: true,
      conversation: conversation ?? null,
      cursor,
      dot,
      items,
      next,
      owner,
      purpose
    };

    assert.deepEqual(raw, page);

    return page;
  });
}

function selectItem(row: { id: unknown }, start: number, end: number) {
  const id = alias(String(row.id));

  if (conversation !== undefined) {
    assert.ok("at" in row);
    const at = String(row.at);
    assert.deepEqual(row, { at, id });
    const time = instant(at);

    return { id, include: time >= start && time < end };
  }

  assert.ok("created" in row && "updated" in row && "eligibility" in row);
  const created = String(row.created);
  const updated = String(row.updated);
  const eligibility = String(row.eligibility);
  assert.deepEqual(row, { created, eligibility, id, updated });
  const first = instant(created);
  const last = instant(updated);
  assert.ok(first <= last);
  const overlaps = first < end && last >= start;

  if (overlaps) {
    assert.ok(eligibility === "private-owner-dot" || eligibility === "excluded");
  }

  return { id, include: overlaps && eligibility === "private-owner-dot" };
}

function select(text: string) {
  assert.ok(from && until && owner && dot && purpose && Bun.argv.length <= 8);
  const start = instant(from);
  const end = instant(until);
  assert.ok(start < end);

  for (const key of [owner, dot, purpose]) {
    alias(key);
  }

  if (conversation !== undefined) {
    alias(conversation);
  }

  const pages = readPages(text);
  const seen = new Map<string, object>();
  const selected: string[] = [];
  const cursors = new Set<string | null>();
  let cursor: string | null = null;

  for (const part of pages) {
    assert.ok(part.cursor === cursor && !cursors.has(cursor));
    cursors.add(cursor);
    cursor = part.next;

    for (const row of part.items) {
      assert.ok(row instanceof Object && "id" in row);
      const { id, include } = selectItem(row, start, end);

      if (seen.has(id)) {
        assert.deepEqual(seen.get(id), row);
        continue;
      }

      seen.set(id, row);

      if (include) {
        selected.push(id);
      }
    }
  }

  assert.equal(cursor, null);

  return { pages: pages.length, selected };
}

try {
  process.stdout.write(`${JSON.stringify(select(await Bun.stdin.text()))}\n`);
} catch {
  // Even parser errors can quote untrusted input.
  process.stderr.write(
    "Dot coverage gap. Check scope, UTC bounds, metadata and page continuity. Retain original window.\n"
  );
  process.exitCode = 1;
}
