#!/usr/bin/env bun

import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const USAGE = `Usage: bun verify-report-citations.ts <report.md> [--db [<envId>=]<statev2.sqlite>]... [--ssh <envId>=<host>]... [--allow-unmapped] [--json]

Verifies every t3-thread://v2/<envId>/<threadId> citation with @<position> in a retro-sweep report:
  1. The thread exists in that environment's read-only statev2.sqlite store.
  2. Each @<position> is a 0-based dense t3_thread_read position (rejecting raw sparse SQLite ordinals).
  3. Every quoted string attached to the citation appears in the cited item(s) of that exact thread.

When neither --db nor --ssh is passed, loads ~/.t3/userdata/statev2.sqlite using sibling environment-id if present.`;

const TURN_ITEMS_SQL = `SELECT
  ROW_NUMBER() OVER (ORDER BY p.ordinal) - 1 AS dense_position,
  p.ordinal AS raw_ordinal,
  CASE
    WHEN json_valid(i.payload_json) THEN COALESCE(
      (SELECT group_concat(value, ' ') FROM json_tree(i.payload_json) WHERE type = 'text'),
      ''
    )
    ELSE COALESCE(i.payload_json, '')
  END AS searchable_text
FROM orchestration_v2_turn_item_positions p
JOIN orchestration_v2_projection_turn_items i USING (turn_item_id)
WHERE p.thread_id = ?
ORDER BY p.ordinal`;

const REMOTE_QUERY_PYTHON = `import base64, sqlite3, sys
from pathlib import Path

db_path = Path.home() / ".t3" / "userdata" / "statev2.sqlite"
conn = sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)
query = """${TURN_ITEMS_SQL}"""
for thread_id in sys.argv[1:]:
    for dense_pos, raw_ord, text in conn.execute(query, (thread_id,)):
        encoded = base64.b64encode((text or "").encode("utf-8")).decode("ascii")
        print(f"{thread_id}\\t{dense_pos}\\t{raw_ord}\\t{encoded}")
`;

const THREAD_LINK_PATTERN =
  /\[[^\]]*\]\(t3-thread:\/\/v2\/(?<envId>[^/\s)]+)\/(?<threadId>[^\s)]+)\)/gu;

const POSITION_PATTERN = /@(?<start>\d+)(?:\s*[–-]\s*(?<end>\d+))?/gu;
const CURLY_QUOTE_PATTERN = /“(?<quote>[^”]+)”/gu;
const STRAIGHT_QUOTE_PATTERN = /"(?<quote>[^"]+)"/gu;
const MAX_RANGE_SPAN = 50;

export interface ParsedCitation {
  envId: string;
  line: number;
  positions: number[];
  quotes: string[];
  rangeErrors: string[];
  threadId: string;
}

export interface CitationFailure {
  detail: string;
  envId: string;
  kind:
    | "invalid_range"
    | "missing_thread"
    | "position_out_of_range"
    | "quote_mismatch"
    | "sparse_ordinal"
    | "unmapped_environment";
  line: number;
  threadId: string;
}

export interface VerificationResult {
  checkedCitations: number;
  checkedEnvironments: string[];
  failures: CitationFailure[];
  skippedEnvironments: string[];
}

export interface RemoteThreadRow {
  densePosition: number;
  rawOrdinal: number;
  searchableText: string;
}

export type RemoteThreadMap = Map<string, RemoteThreadRow[]>;

export interface VerifyOptions {
  allowUnmapped?: boolean;
  loadRemoteThreads?: (host: string, threadIds: string[]) => RemoteThreadMap;
  sshByEnv?: ReadonlyMap<string, string>;
}

interface ExtractedPositions {
  positions: number[];
  rangeErrors: string[];
}

interface ThreadStore {
  byDense: Map<number, RemoteThreadRow>;
  byRawOrdinal: Map<number, RemoteThreadRow>;
  count: number;
}

interface CliOptions {
  allowUnmapped: boolean;
  dbByEnv: Map<string, string>;
  json: boolean;
  reportPath: string;
  sshByEnv: Map<string, string>;
}

/** Parse every thread citation with @positions and quotes from a retro-sweep report. */
export function parseReportCitations(markdown: string): ParsedCitation[] {
  const citations: ParsedCitation[] = [];
  const lines = markdown.split(/\r?\n/u);

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex] ?? "";
    const segments = rawLine.split(/<br\s*\/?>/iu);

    for (const segment of segments) {
      if (!segment.includes("t3-thread://v2/")) {
        continue;
      }

      citations.push(...parseSegmentCitations(segment, lineIndex + 1));
    }
  }

  return citations;
}

function parseSegmentCitations(segment: string, line: number): ParsedCitation[] {
  const links = [...segment.matchAll(THREAD_LINK_PATTERN)].map((match) => ({
    end: (match.index ?? 0) + match[0].length,
    envId: decodeThreadSegment(match.groups?.envId ?? ""),
    start: match.index ?? 0,
    threadId: decodeThreadSegment(match.groups?.threadId ?? "")
  }));

  const [firstLink] = links;

  if (firstLink === undefined) {
    return [];
  }

  const prefixBeforeFirst = segment.slice(0, firstLink.start);
  const quotePrecedesLink = hasCitationTokens(prefixBeforeFirst);
  const parsed: ParsedCitation[] = [];

  for (let index = 0; index < links.length; index += 1) {
    const link = links[index];

    if (link === undefined) {
      continue;
    }

    const previousLink = links[index - 1];
    const nextLink = links[index + 1];

    const clause =
      links.length === 1
        ? `${segment.slice(0, link.start)} ${segment.slice(link.end)}`
        : quotePrecedesLink
          ? segment.slice(previousLink ? previousLink.end : 0, link.start)
          : segment.slice(link.end, nextLink ? nextLink.start : segment.length);

    const { positions, rangeErrors } = extractPositions(clause);
    const quotes = extractQuotes(clause);

    if (positions.length === 0 && rangeErrors.length === 0 && quotes.length === 0) {
      continue;
    }

    parsed.push({
      envId: link.envId,
      line,
      positions,
      quotes,
      rangeErrors,
      threadId: link.threadId
    });
  }

  return parsed;
}

function hasCitationTokens(text: string): boolean {
  const found =
    POSITION_PATTERN.test(text) ||
    CURLY_QUOTE_PATTERN.test(text) ||
    STRAIGHT_QUOTE_PATTERN.test(text);

  POSITION_PATTERN.lastIndex = 0;
  CURLY_QUOTE_PATTERN.lastIndex = 0;
  STRAIGHT_QUOTE_PATTERN.lastIndex = 0;

  return found;
}

function decodeThreadSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractPositions(clause: string): ExtractedPositions {
  const positions: number[] = [];
  const seen = new Set<number>();
  const rangeErrors: string[] = [];

  for (const match of clause.matchAll(POSITION_PATTERN)) {
    const start = Number(match.groups?.start);
    const endText = match.groups?.end;

    if (endText === undefined) {
      if (!seen.has(start)) {
        seen.add(start);
        positions.push(start);
      }

      continue;
    }

    const end = Number(endText);

    if (end < start) {
      rangeErrors.push(`Invalid abbreviated range ${match[0]}: write full 0-based end position.`);
      continue;
    }

    if (end - start > MAX_RANGE_SPAN) {
      rangeErrors.push(`Position range ${match[0]} exceeds ${MAX_RANGE_SPAN} items.`);
      continue;
    }

    for (let position = start; position <= end; position += 1) {
      if (!seen.has(position)) {
        seen.add(position);
        positions.push(position);
      }
    }
  }

  return { positions, rangeErrors };
}

function extractQuotes(clause: string): string[] {
  const withoutLinks = clause.replaceAll(/\[[^\]]*\]\([^)]*\)/gu, " ");
  const quotes: string[] = [];

  for (const pattern of [CURLY_QUOTE_PATTERN, STRAIGHT_QUOTE_PATTERN]) {
    for (const match of withoutLinks.matchAll(pattern)) {
      const text = (match.groups?.quote ?? "").trim();

      if (text.length > 0) {
        quotes.push(text);
      }
    }
  }

  return quotes;
}

/** Verify parsed report citations against local SQLite and optional SSH-backed T3 stores. */
export function verifyReportCitations(
  markdown: string,
  dbByEnv: ReadonlyMap<string, string>,
  options: VerifyOptions = {}
): VerificationResult {
  const citations = parseReportCitations(markdown);
  const failures: CitationFailure[] = [];
  const checkedEnvironments = new Set<string>();
  const skippedEnvironments = new Set<string>();
  const databases = new Map<string, Database>();
  const threadCache = new Map<string, ThreadStore | null>();
  const sshByEnv = options.sshByEnv ?? new Map<string, string>();
  const remoteLoader = options.loadRemoteThreads ?? loadRemoteThreadsViaSsh;

  preloadRemoteThreads(citations, dbByEnv, sshByEnv, remoteLoader, threadCache);

  try {
    for (const citation of citations) {
      verifyCitation(citation, {
        allowUnmapped: options.allowUnmapped === true,
        checkedEnvironments,
        databases,
        dbByEnv,
        failures,
        skippedEnvironments,
        sshByEnv,
        threadCache
      });
    }
  } finally {
    for (const db of databases.values()) {
      db.close();
    }
  }

  return {
    checkedCitations: citations.length,
    checkedEnvironments: [...checkedEnvironments].toSorted(),
    failures,
    skippedEnvironments: [...skippedEnvironments].toSorted()
  };
}

interface CitationCheckContext {
  allowUnmapped: boolean;
  checkedEnvironments: Set<string>;
  databases: Map<string, Database>;
  dbByEnv: ReadonlyMap<string, string>;
  failures: CitationFailure[];
  skippedEnvironments: Set<string>;
  sshByEnv: ReadonlyMap<string, string>;
  threadCache: Map<string, ThreadStore | null>;
}

function verifyCitation(citation: ParsedCitation, context: CitationCheckContext): void {
  for (const rangeError of citation.rangeErrors) {
    context.failures.push({
      detail: rangeError,
      envId: citation.envId,
      kind: "invalid_range",
      line: citation.line,
      threadId: citation.threadId
    });
  }

  const dbPath = context.dbByEnv.get(citation.envId);
  const sshHost = dbPath === undefined ? context.sshByEnv.get(citation.envId) : undefined;

  if (dbPath === undefined && sshHost === undefined) {
    context.skippedEnvironments.add(citation.envId);

    if (!context.allowUnmapped) {
      context.failures.push({
        detail: `No store mapped for environment ${citation.envId}; pass --db ${citation.envId}=<statev2.sqlite> or --ssh ${citation.envId}=<host>.`,
        envId: citation.envId,
        kind: "unmapped_environment",
        line: citation.line,
        threadId: citation.threadId
      });
    }

    return;
  }

  context.checkedEnvironments.add(citation.envId);

  const thread =
    dbPath !== undefined
      ? loadThreadStore(
          getOrOpenDatabase(context.databases, citation.envId, dbPath),
          context.threadCache,
          citation.envId,
          citation.threadId
        )
      : (context.threadCache.get(`${citation.envId}\0${citation.threadId}`) ?? null);

  if (thread === null) {
    const location = dbPath ?? `ssh:${sshHost}`;
    context.failures.push({
      detail: `Thread ${citation.threadId} has no turn items in ${location}.`,
      envId: citation.envId,
      kind: "missing_thread",
      line: citation.line,
      threadId: citation.threadId
    });

    return;
  }

  const matchedItems = verifyCitationPositions(citation, thread, context.failures);
  verifyCitationQuotes(citation, matchedItems, context.failures);
}

function verifyCitationPositions(
  citation: ParsedCitation,
  thread: ThreadStore,
  failures: CitationFailure[]
): RemoteThreadRow[] {
  const matchedItems: RemoteThreadRow[] = [];

  for (const position of citation.positions) {
    const denseItem = thread.byDense.get(position);

    if (denseItem !== undefined) {
      matchedItems.push(denseItem);
      continue;
    }

    const rawItem = thread.byRawOrdinal.get(position);

    if (rawItem !== undefined) {
      failures.push({
        detail: `@${position} is a raw SQLite ordinal, not a 0-based t3_thread_read position (use @${rawItem.densePosition}).`,
        envId: citation.envId,
        kind: "sparse_ordinal",
        line: citation.line,
        threadId: citation.threadId
      });
      continue;
    }

    failures.push({
      detail: `Position @${position} is out of range for thread ${citation.threadId} (valid 0-based positions: 0..${thread.count - 1}).`,
      envId: citation.envId,
      kind: "position_out_of_range",
      line: citation.line,
      threadId: citation.threadId
    });
  }

  return matchedItems;
}

function verifyCitationQuotes(
  citation: ParsedCitation,
  matchedItems: RemoteThreadRow[],
  failures: CitationFailure[]
): void {
  if (citation.quotes.length === 0 || matchedItems.length === 0) {
    return;
  }

  const combinedText = normalizeForMatch(matchedItems.map((item) => item.searchableText).join(" "));

  for (const quote of citation.quotes) {
    if (!matchesQuote(combinedText, quote)) {
      failures.push({
        detail: `Quote "${quote}" not found in thread ${citation.threadId} at ${citation.positions.map((pos) => `@${pos}`).join(", ")}.`,
        envId: citation.envId,
        kind: "quote_mismatch",
        line: citation.line,
        threadId: citation.threadId
      });
    }
  }
}

function preloadRemoteThreads(
  citations: ParsedCitation[],
  dbByEnv: ReadonlyMap<string, string>,
  sshByEnv: ReadonlyMap<string, string>,
  loadRemoteThreads: (host: string, threadIds: string[]) => RemoteThreadMap,
  cache: Map<string, ThreadStore | null>
): void {
  const threadsByEnv = new Map<string, Set<string>>();

  for (const citation of citations) {
    if (dbByEnv.has(citation.envId) || !sshByEnv.has(citation.envId)) {
      continue;
    }

    const set = threadsByEnv.get(citation.envId) ?? new Set<string>();
    set.add(citation.threadId);
    threadsByEnv.set(citation.envId, set);
  }

  for (const [envId, threadSet] of threadsByEnv) {
    const host = sshByEnv.get(envId);

    if (host === undefined) {
      continue;
    }

    const threadIds = [...threadSet];
    const fetched = loadRemoteThreads(host, threadIds);

    for (const threadId of threadIds) {
      const rows = fetched.get(threadId) ?? [];
      cache.set(`${envId}\0${threadId}`, buildThreadStore(rows));
    }
  }
}

function loadRemoteThreadsViaSsh(host: string, threadIds: string[]): RemoteThreadMap {
  const result = Bun.spawnSync(["ssh", "-o", "BatchMode=yes", host, "python3", "-", ...threadIds], {
    stderr: "pipe",
    stdin: Buffer.from(REMOTE_QUERY_PYTHON),
    stdout: "pipe"
  });

  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to query ${host} via ssh (exit ${result.exitCode}): ${result.stderr.toString().trim()}`
    );
  }

  const rowsByThread: RemoteThreadMap = new Map();

  for (const line of result.stdout.toString().split(/\r?\n/u)) {
    if (line.length === 0) {
      continue;
    }

    const [threadId, denseText, rawText, encodedText] = line.split("\t");

    if (
      threadId === undefined ||
      denseText === undefined ||
      rawText === undefined ||
      encodedText === undefined
    ) {
      throw new Error(`Malformed remote row from ${host}`);
    }

    const list = rowsByThread.get(threadId) ?? [];

    list.push({
      densePosition: Number(denseText),
      rawOrdinal: Number(rawText),
      searchableText: Buffer.from(encodedText, "base64").toString("utf-8")
    });
    rowsByThread.set(threadId, list);
  }

  return rowsByThread;
}

function buildThreadStore(rows: RemoteThreadRow[]): ThreadStore | null {
  if (rows.length === 0) {
    return null;
  }

  const byDense = new Map<number, RemoteThreadRow>();
  const byRawOrdinal = new Map<number, RemoteThreadRow>();

  for (const item of rows) {
    byDense.set(item.densePosition, item);
    byRawOrdinal.set(item.rawOrdinal, item);
  }

  return {
    byDense,
    byRawOrdinal,
    count: rows.length
  };
}

function getOrOpenDatabase(
  databases: Map<string, Database>,
  envId: string,
  dbPath: string
): Database {
  const existing = databases.get(envId);

  if (existing !== undefined) {
    return existing;
  }

  const db = new Database(dbPath, { readonly: true });
  databases.set(envId, db);

  return db;
}

function loadThreadStore(
  db: Database,
  cache: Map<string, ThreadStore | null>,
  envId: string,
  threadId: string
): ThreadStore | null {
  const key = `${envId}\0${threadId}`;

  if (cache.has(key)) {
    return cache.get(key) ?? null;
  }

  const rows = db
    .query<{ dense_position: number; raw_ordinal: number; searchable_text: string }, [string]>(
      TURN_ITEMS_SQL
    )
    .all(threadId);

  const store = buildThreadStore(
    rows.map((row) => ({
      densePosition: row.dense_position,
      rawOrdinal: row.raw_ordinal,
      searchableText: row.searchable_text
    }))
  );

  cache.set(key, store);

  return store;
}

function normalizeForMatch(text: string): string {
  return text
    .replaceAll(/[‘’]/gu, "'")
    .replaceAll(/[“”]/gu, '"')
    .replaceAll(/[–—]/gu, "-")
    .replaceAll("`", "")
    .replaceAll(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

function matchesQuote(normalizedHaystack: string, rawQuote: string): boolean {
  const parts = rawQuote
    .split(/\s*(?:\.{3}|…)\s*/u)
    .map((part) => normalizeForMatch(part))
    .filter((part) => part.length > 0);

  if (parts.length === 0) {
    return true;
  }

  let cursor = 0;

  for (const part of parts) {
    const found = normalizedHaystack.indexOf(part, cursor);

    if (found === -1) {
      return false;
    }

    cursor = found + part.length;
  }

  return true;
}

function parseCliArgs(argv: string[]): CliOptions | null {
  let reportPath: string | undefined;
  let allowUnmapped = false;
  let json = false;
  const dbByEnv = new Map<string, string>();
  const sshByEnv = new Map<string, string>();

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === undefined) {
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      return null;
    }

    if (arg === "--allow-unmapped") {
      allowUnmapped = true;
      continue;
    }

    if (arg === "--json") {
      json = true;
      continue;
    }

    if (arg === "--db") {
      const value = argv[index + 1];

      if (value === undefined) {
        return null;
      }

      index += 1;
      registerDbMapping(dbByEnv, value);
      continue;
    }

    if (arg.startsWith("--db=")) {
      registerDbMapping(dbByEnv, arg.slice("--db=".length));
      continue;
    }

    if (arg === "--ssh") {
      const value = argv[index + 1];

      if (value === undefined || !registerSshMapping(sshByEnv, value)) {
        return null;
      }

      index += 1;
      continue;
    }

    if (arg.startsWith("--ssh=")) {
      if (!registerSshMapping(sshByEnv, arg.slice("--ssh=".length))) {
        return null;
      }

      continue;
    }

    if (arg.startsWith("-") || reportPath !== undefined) {
      return null;
    }

    reportPath = arg;
  }

  if (reportPath === undefined) {
    return null;
  }

  if (dbByEnv.size === 0) {
    const defaultDb = path.join(os.homedir(), ".t3", "userdata", "statev2.sqlite");

    if (existsSync(defaultDb)) {
      registerDbMapping(dbByEnv, defaultDb);
    }
  }

  return { allowUnmapped, dbByEnv, json, reportPath, sshByEnv };
}

function registerDbMapping(dbByEnv: Map<string, string>, spec: string): void {
  const separator = spec.indexOf("=");

  if (separator > 0) {
    const envId = spec.slice(0, separator).trim();
    const dbPath = path.resolve(spec.slice(separator + 1).trim());
    dbByEnv.set(envId, dbPath);

    return;
  }

  const dbPath = path.resolve(spec);
  const envIdFile = path.join(path.dirname(dbPath), "environment-id");

  if (!existsSync(envIdFile)) {
    throw new Error(
      `Cannot infer environment ID for ${dbPath}: pass --db <envId>=${dbPath} when sibling environment-id is absent.`
    );
  }

  const envId = readFileSync(envIdFile, "utf-8").trim();
  dbByEnv.set(envId, dbPath);
}

function registerSshMapping(sshByEnv: Map<string, string>, spec: string): boolean {
  const separator = spec.indexOf("=");

  if (separator <= 0 || separator === spec.length - 1) {
    return false;
  }

  sshByEnv.set(spec.slice(0, separator).trim(), spec.slice(separator + 1).trim());

  return true;
}

function main(): void {
  const options = parseCliArgs(process.argv.slice(2));

  if (options === null) {
    process.stderr.write(`${USAGE}\n`);
    process.exit(2);
  }

  const markdown = readFileSync(path.resolve(options.reportPath), "utf-8");

  const result = verifyReportCitations(markdown, options.dbByEnv, {
    allowUnmapped: options.allowUnmapped,
    sshByEnv: options.sshByEnv
  });

  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.failures.length === 0) {
    process.stdout.write(
      `Verified ${result.checkedCitations} citation(s) across ${result.checkedEnvironments.length} environment(s).\n`
    );
  } else {
    for (const failure of result.failures) {
      process.stderr.write(
        `line ${failure.line} [${failure.kind}] (${failure.envId}/${failure.threadId}): ${failure.detail}\n`
      );
    }
  }

  process.exit(result.failures.length === 0 ? 0 : 1);
}

if (import.meta.main) {
  main();
}
