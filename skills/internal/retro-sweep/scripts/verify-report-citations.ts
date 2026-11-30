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

When --db is omitted, loads ~/.t3/userdata/statev2.sqlite if sibling environment-id exists and is not overridden by --ssh.`;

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

const THREAD_LINK_PATTERN =
  /\[[^\]]*\]\(t3-thread:\/\/v2\/(?<envId>[^/\s)]+)\/(?<threadId>[^\s)]+)\)/gu;

const POSITION_PATTERN = /@(?<start>\d+)(?:\s*[–-]\s*(?<end>\d+))?/gu;
const NEGATIVE_POSITION_PATTERN = /(?:^|[\s([,;:])(?<marker>@-\d+)/gu;
const CURLY_QUOTE_PATTERN = /“(?<quote>[^”]+)”/gu;
const STRAIGHT_QUOTE_PATTERN = /"(?<quote>[^"]+)"/gu;
const NONNEGATIVE_INT_PATTERN = /^\d+$/u;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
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
    | "ambiguous_layout"
    | "invalid_range"
    | "missing_position"
    | "missing_thread"
    | "position_out_of_range"
    | "quote_mismatch"
    | "sparse_ordinal"
    | "unmapped_environment";
  line: number;
  threadId: string;
}

export interface VerificationResult {
  checkedEnvironments: string[];
  failures: CitationFailure[];
  skippedCitations: number;
  skippedEnvironments: string[];
  verifiedCitations: number;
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

interface SegmentParseResult {
  citations: ParsedCitation[];
  failures: CitationFailure[];
}

interface ThreadStore {
  byDense: Map<number, RemoteThreadRow>;
  byRawOrdinal: Map<number, RemoteThreadRow>;
  count: number;
}

export interface CliOptions {
  allowUnmapped: boolean;
  dbByEnv: Map<string, string>;
  json: boolean;
  reportPath: string;
  sshByEnv: Map<string, string>;
}

/** Parse every thread citation with @positions and quotes from a retro-sweep report. */
export function parseReportCitations(markdown: string): ParsedCitation[] {
  return parseReport(markdown).citations;
}

function parseReport(markdown: string): SegmentParseResult {
  const citations: ParsedCitation[] = [];
  const failures: CitationFailure[] = [];
  const lines = markdown.split(/\r?\n/u);

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex] ?? "";
    const segments = rawLine.split(/<br\s*\/?>/iu);

    for (const segment of segments) {
      if (!segment.includes("t3-thread://v2/")) {
        continue;
      }

      for (const clause of splitOnTopLevelSemicolon(segment)) {
        if (!clause.includes("t3-thread://v2/")) {
          continue;
        }

        const result = parseClauseCitations(clause, lineIndex + 1);
        citations.push(...result.citations);
        failures.push(...result.failures);
      }
    }
  }

  return { citations, failures };
}

function splitOnTopLevelSemicolon(segment: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inStraightQuote = false;
  let curlyDepth = 0;
  let parenDepth = 0;

  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index];

    if (char === '"' && curlyDepth === 0) {
      inStraightQuote = !inStraightQuote;
    } else if (char === "“" && !inStraightQuote) {
      curlyDepth += 1;
    } else if (char === "”" && !inStraightQuote && curlyDepth > 0) {
      curlyDepth -= 1;
    } else if (!inStraightQuote && curlyDepth === 0) {
      if (char === "(") {
        parenDepth += 1;
      } else if (char === ")" && parenDepth > 0) {
        parenDepth -= 1;
      } else if (char === ";" && parenDepth === 0) {
        parts.push(segment.slice(start, index));
        start = index + 1;
      }
    }
  }

  parts.push(segment.slice(start));

  return parts;
}

function parseClauseCitations(segment: string, line: number): SegmentParseResult {
  const links = [...segment.matchAll(THREAD_LINK_PATTERN)].map((match) => ({
    end: (match.index ?? 0) + match[0].length,
    envId: decodeThreadSegment(match.groups?.envId ?? ""),
    start: match.index ?? 0,
    threadId: decodeThreadSegment(match.groups?.threadId ?? "")
  }));

  const [firstLink] = links;
  const lastLink = links.at(-1);

  if (firstLink === undefined || lastLink === undefined) {
    return { citations: [], failures: [] };
  }

  if (links.length === 1) {
    const clause = `${segment.slice(0, firstLink.start)} ${segment.slice(firstLink.end)}`;
    const citation = buildParsedCitation(firstLink.envId, firstLink.threadId, line, clause);

    return { citations: citation === null ? [] : [citation], failures: [] };
  }

  const leadingTokens = hasCitationTokens(segment.slice(0, firstLink.start));
  const trailingTokens = hasCitationTokens(segment.slice(lastLink.end));

  if (leadingTokens && trailingTokens) {
    return {
      citations: [],
      failures: [
        {
          detail:
            "Multiple thread links mix quote-before-link and link-before-quote without ';' separators; separate each citation with ';'.",
          envId: firstLink.envId,
          kind: "ambiguous_layout",
          line,
          threadId: firstLink.threadId
        }
      ]
    };
  }

  const parsed: ParsedCitation[] = [];

  for (let index = 0; index < links.length; index += 1) {
    const link = links[index];

    if (link === undefined) {
      continue;
    }

    const previousLink = links[index - 1];
    const nextLink = links[index + 1];

    const clause = leadingTokens
      ? segment.slice(previousLink ? previousLink.end : 0, link.start)
      : segment.slice(link.end, nextLink ? nextLink.start : segment.length);

    const citation = buildParsedCitation(link.envId, link.threadId, line, clause);

    if (citation !== null) {
      parsed.push(citation);
    }
  }

  return { citations: parsed, failures: [] };
}

function buildParsedCitation(
  envId: string,
  threadId: string,
  line: number,
  clause: string
): ParsedCitation | null {
  const withoutLinks = clause.replaceAll(/\[[^\]]*\]\([^)]*\)/gu, " ");
  const quotes = extractQuotes(withoutLinks);
  const withoutQuotes = stripQuotes(withoutLinks);
  const { positions, rangeErrors } = extractPositions(withoutQuotes);

  if (positions.length === 0 && rangeErrors.length === 0 && quotes.length === 0) {
    return null;
  }

  return {
    envId,
    line,
    positions,
    quotes,
    rangeErrors,
    threadId
  };
}

function stripQuotes(text: string): string {
  return text.replaceAll(CURLY_QUOTE_PATTERN, " ").replaceAll(STRAIGHT_QUOTE_PATTERN, " ");
}

function hasCitationTokens(text: string): boolean {
  const withoutLinks = text.replaceAll(/\[[^\]]*\]\([^)]*\)/gu, " ");
  const quotes = extractQuotes(withoutLinks);

  if (quotes.length > 0) {
    return true;
  }

  const withoutQuotes = stripQuotes(withoutLinks);
  const { positions, rangeErrors } = extractPositions(withoutQuotes);

  return positions.length > 0 || rangeErrors.length > 0;
}

function decodeThreadSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractPositions(quoteFreeClause: string): ExtractedPositions {
  const positions: number[] = [];
  const seen = new Set<number>();
  const rangeErrors: string[] = [];

  for (const match of quoteFreeClause.matchAll(NEGATIVE_POSITION_PATTERN)) {
    const marker = match.groups?.marker ?? match[0].trim();
    rangeErrors.push(
      `Malformed position ${marker}: positions must be nonnegative 0-based integers.`
    );
  }

  for (const match of quoteFreeClause.matchAll(POSITION_PATTERN)) {
    const start = Number(match.groups?.start);
    const endText = match.groups?.end;

    if (!Number.isSafeInteger(start)) {
      rangeErrors.push(`Unsafe position value ${match[0]}: position must be a safe integer.`);
      continue;
    }

    if (endText === undefined) {
      if (!seen.has(start)) {
        seen.add(start);
        positions.push(start);
      }

      continue;
    }

    const end = Number(endText);

    if (!Number.isSafeInteger(end)) {
      rangeErrors.push(`Unsafe position value ${match[0]}: position must be a safe integer.`);
      continue;
    }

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

function extractQuotes(withoutLinks: string): string[] {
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
  const parsed = parseReport(markdown);
  const failures: CitationFailure[] = [...parsed.failures];
  const checkedEnvironments = new Set<string>();
  const skippedEnvironments = new Set<string>();
  const databases = new Map<string, Database>();
  const threadCache = new Map<string, ThreadStore | null>();
  const sshByEnv = options.sshByEnv ?? new Map<string, string>();
  const remoteLoader = options.loadRemoteThreads ?? loadRemoteThreadsViaSsh;
  const counts = { skipped: 0, verified: 0 };

  preloadRemoteThreads(parsed.citations, dbByEnv, sshByEnv, remoteLoader, threadCache);

  try {
    for (const citation of parsed.citations) {
      verifyCitation(citation, {
        allowUnmapped: options.allowUnmapped === true,
        checkedEnvironments,
        counts,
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
    checkedEnvironments: [...checkedEnvironments].toSorted(),
    failures,
    skippedCitations: counts.skipped,
    skippedEnvironments: [...skippedEnvironments].toSorted(),
    verifiedCitations: counts.verified
  };
}

interface CitationCheckContext {
  allowUnmapped: boolean;
  checkedEnvironments: Set<string>;
  counts: { skipped: number; verified: number };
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

  if (
    citation.quotes.length > 0 &&
    citation.positions.length === 0 &&
    citation.rangeErrors.length === 0
  ) {
    context.failures.push({
      detail: `Quoted citation in thread ${citation.threadId} is missing an @<position> marker.`,
      envId: citation.envId,
      kind: "missing_position",
      line: citation.line,
      threadId: citation.threadId
    });
  }

  const dbPath = context.dbByEnv.get(citation.envId);
  const sshHost = dbPath === undefined ? context.sshByEnv.get(citation.envId) : undefined;

  if (dbPath === undefined && sshHost === undefined) {
    context.skippedEnvironments.add(citation.envId);
    context.counts.skipped += 1;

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
  context.counts.verified += 1;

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

/** Build a fixed-argv remote Python script carrying thread IDs as base64 JSON over stdin. */
export function buildRemoteQueryScript(threadIds: string[]): string {
  const encodedIds = Buffer.from(JSON.stringify(threadIds), "utf-8").toString("base64");

  return `import base64, json, sqlite3
from pathlib import Path

thread_ids = json.loads(base64.b64decode("${encodedIds}").decode("utf-8"))
db_path = Path.home() / ".t3" / "userdata" / "statev2.sqlite"
conn = sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)
query = """${TURN_ITEMS_SQL}"""
for thread_id in thread_ids:
    for dense_pos, raw_ord, text in conn.execute(query, (thread_id,)):
        encoded = base64.b64encode((text or "").encode("utf-8")).decode("ascii")
        print(f"{thread_id}\\t{dense_pos}\\t{raw_ord}\\t{encoded}")
`;
}

/** Parse and strictly validate tab-delimited rows returned from a remote SSH query. */
export function parseRemoteOutput(host: string, stdout: string): RemoteThreadMap {
  const rowsByThread: RemoteThreadMap = new Map();

  for (const line of stdout.split(/\r?\n/u)) {
    if (line.length === 0) {
      continue;
    }

    const parts = line.split("\t");

    if (parts.length !== 4) {
      throw new Error(`Malformed remote row from ${host}: expected 4 tab-separated fields.`);
    }

    const [threadId, denseText, rawText, encodedText] = parts;

    if (
      threadId === undefined ||
      threadId.length === 0 ||
      denseText === undefined ||
      rawText === undefined ||
      encodedText === undefined ||
      !NONNEGATIVE_INT_PATTERN.test(denseText) ||
      !NONNEGATIVE_INT_PATTERN.test(rawText) ||
      !BASE64_PATTERN.test(encodedText)
    ) {
      throw new Error(`Malformed remote row from ${host}: invalid field format.`);
    }

    const densePosition = Number(denseText);
    const rawOrdinal = Number(rawText);

    if (!Number.isSafeInteger(densePosition) || !Number.isSafeInteger(rawOrdinal)) {
      throw new TypeError(`Malformed remote row from ${host}: position is not a safe integer.`);
    }

    const list = rowsByThread.get(threadId) ?? [];

    list.push({
      densePosition,
      rawOrdinal,
      searchableText: Buffer.from(encodedText, "base64").toString("utf-8")
    });
    rowsByThread.set(threadId, list);
  }

  return rowsByThread;
}

function loadRemoteThreadsViaSsh(host: string, threadIds: string[]): RemoteThreadMap {
  // Keep remote argv fixed and send thread IDs inside stdin so report text never reaches the shell.
  const result = Bun.spawnSync(["ssh", "-o", "BatchMode=yes", host, "python3", "-"], {
    stderr: "pipe",
    stdin: Buffer.from(buildRemoteQueryScript(threadIds), "utf-8"),
    stdout: "pipe"
  });

  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to query ${host} via ssh (exit ${result.exitCode}): ${result.stderr.toString().trim()}`
    );
  }

  return parseRemoteOutput(host, result.stdout.toString());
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

/** Parse CLI flags, giving explicit --db and --ssh mappings priority over implicit local discovery. */
export function parseCliArgs(argv: string[], homeDir: string = os.homedir()): CliOptions | null {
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
    registerImplicitLocalDb(dbByEnv, sshByEnv, homeDir);
  }

  return { allowUnmapped, dbByEnv, json, reportPath, sshByEnv };
}

function registerImplicitLocalDb(
  dbByEnv: Map<string, string>,
  sshByEnv: ReadonlyMap<string, string>,
  homeDir: string
): void {
  const defaultDb = path.join(homeDir, ".t3", "userdata", "statev2.sqlite");
  const envIdFile = path.join(homeDir, ".t3", "userdata", "environment-id");

  if (!existsSync(defaultDb) || !existsSync(envIdFile)) {
    return;
  }

  const envId = readFileSync(envIdFile, "utf-8").trim();

  if (envId.length === 0 || sshByEnv.has(envId)) {
    return;
  }

  dbByEnv.set(envId, defaultDb);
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

function formatSuccessSummary(result: VerificationResult): string {
  const base = `Verified ${result.verifiedCitations} citation(s) across ${result.checkedEnvironments.length} environment(s)`;

  if (result.skippedCitations === 0) {
    return `${base}.\n`;
  }

  return `${base}; skipped ${result.skippedCitations} unmapped citation(s) (${result.skippedEnvironments.join(", ")}).\n`;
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
    process.stdout.write(formatSuccessSummary(result));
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
