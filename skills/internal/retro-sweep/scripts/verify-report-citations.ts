#!/usr/bin/env bun

import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const USAGE = `Usage: bun verify-report-citations.ts <report.md> [--db [<envId>=]<statev2.sqlite>]... [--ssh <envId>=<host>]... [--allow-unmapped] [--json]

Verifies every t3-thread://v2/<envId>/<threadId> citation with @<position> in a retro-sweep report:
  1. The thread exists in that environment's read-only statev2.sqlite store.
  2. Each @<position> is a 0-based dense t3_thread_read position (rejecting raw sparse SQLite ordinals).
  3. Every quoted string attached to the citation appears in the cited item(s) of that exact thread.

Auto-loads ~/.t3/userdata/statev2.sqlite when sibling environment-id exists and is not overridden by --db or --ssh.`;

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
  /(?:\[(?:[^[\]]|\[[^\]]*\])*\]\(t3-thread:\/\/v2\/(?<mdEnvId>[^/\s)]+)\/(?<mdThreadId>[^\s)]+)\)|t3-thread:\/\/v2\/(?<bareEnvId>[^/\s)>]+)\/(?<bareThreadId>[^\s)>]+))/gu;

const POSITION_PATTERN =
  /(?:^|[\s([,;:])@(?<start>\d+)(?:\s*[–-]\s*(?<end>\d+)(?![\dA-Za-z_/–-]|\.\d)|(?<dangling>[–-](?!\s*[A-Za-z])|\s+[–-](?=\s*(?:$|[:,.;)\]])))|(?![\dA-Za-z_/–-]|\.\d))/gu;

const NEGATIVE_POSITION_PATTERN = /(?:^|[\s([,;:])(?<marker>@-\d+)(?![\dA-Za-z_/]|\.\d)/gu;
const EVIDENCE_FIELD_PATTERN = /^\s*(?:\*\*|__)?evidence(?:\*\*|__)?\s*:/iu;

const FIELD_LABEL_PATTERN =
  /^\s*(?:\*\*|__)?(?:window|coverage|category|severity|fix target|evidence|since then|remaining|fix|proposed change|already fixed|other exclusions|unverified|out of scope|deferred)(?:\*\*|__)?\s*:/iu;

const ATX_HEADING_PATTERN = /^\s*(?<hashes>#{1,6})(?:\s+(?<title>.*?))?\s*$/u;
const CLOSING_ATX_HASHES_PATTERN = /(?:^|\s)#+\s*$/u;
const BR_TAG_AT_START = /^<br\s*\/?>/iu;
const FENCE_OPEN_PATTERN = /^\s*(?<fence>`{3,}|~{3,})/u;
const SINGLE_LINE_BLOCK_PATTERN = /^\s*(?:#{1,6}\s|\||(?:[-*_]\s*){3,}$)/u;
const LIST_ITEM_PATTERN = /^\s*(?:[-*+]\s|\d+[.)]\s)/u;
const MARKDOWN_LINK_AT_START = /^\[(?:[^[\]]|\[[^\]]*\])*\]\([^)]*\)/u;
const TRAILING_URL_PUNCTUATION = /[.,;:]+$/u;
const SKIPPED_SECTIONS = new Set(["deferred", "out of scope"]);
const MAX_RANGE_SPAN = 50;
const SSH_QUERY_TIMEOUT_MS = 30_000;

interface ParsedCitation {
  envId: string;
  line: number;
  positions: number[];
  quotes: string[];
  rangeErrors: string[];
  requirePosition: boolean;
  threadId: string;
}

interface CitationFailure {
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

interface VerificationResult {
  checkedEnvironments: string[];
  failures: CitationFailure[];
  skippedCitations: number;
  skippedEnvironments: string[];
  verifiedCitations: number;
}

interface ThreadRow {
  densePosition: number;
  rawOrdinal: number;
  searchableText: string;
}

interface ThreadStore {
  byDense: Map<number, ThreadRow>;
  byRawOrdinal: Map<number, ThreadRow>;
  count: number;
}

interface SegmentParseResult {
  citations: ParsedCitation[];
  failures: CitationFailure[];
}

interface MarkdownUnit {
  isBlockquote: boolean;
  line: number;
  requirePosition: boolean;
  text: string;
}

interface ThreadLinkMatch {
  end: number;
  envId: string;
  start: number;
  threadId: string;
}

interface FenceState {
  char: string;
  length: number;
}

function isClosingFence(line: string, fence: FenceState) {
  const trimmed = line.trim();

  if (trimmed.length < fence.length) {
    return false;
  }

  for (const char of trimmed) {
    if (char !== fence.char) {
      return false;
    }
  }

  return true;
}

function matchFenceOpen(line: string): FenceState | null {
  const fence = FENCE_OPEN_PATTERN.exec(line)?.groups?.fence;

  return fence === undefined ? null : { char: fence[0] ?? "`", length: fence.length };
}

function parseAtxHeading(line: string) {
  const match = ATX_HEADING_PATTERN.exec(line);
  const hashes = match?.groups?.hashes;

  if (hashes === undefined) {
    return null;
  }

  const rawTitle = match?.groups?.title ?? "";
  const title = rawTitle.replace(CLOSING_ATX_HASHES_PATTERN, "").trim().toLowerCase();

  return { level: hashes.length, title };
}

function groupMarkdownUnits(markdown: string) {
  const units: MarkdownUnit[] = [];
  const lines = markdown.split(/\r?\n/u);
  let current: MarkdownUnit | null = null;
  let skippedLevel: number | null = null;
  let fence: FenceState | null = null;

  const flush = () => {
    if (current !== null) {
      units.push(current);
      current = null;
    }
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex] ?? "";
    const lineNumber = lineIndex + 1;

    if (fence !== null) {
      if (isClosingFence(rawLine, fence)) {
        fence = null;
      }

      continue;
    }

    const openedFence = matchFenceOpen(rawLine);

    if (openedFence !== null) {
      flush();
      fence = openedFence;
      continue;
    }

    const heading = parseAtxHeading(rawLine);

    if (heading !== null) {
      flush();

      if (skippedLevel === null || heading.level <= skippedLevel) {
        skippedLevel = SKIPPED_SECTIONS.has(heading.title) ? heading.level : null;
      }

      continue;
    }

    if (skippedLevel !== null) {
      continue;
    }

    const isBlockquote = /^\s*>/u.test(rawLine);
    const content = isBlockquote ? rawLine.replace(/^\s*>\s?/u, "") : rawLine;
    const trimmedContent = content.trim();

    if (trimmedContent.length === 0) {
      flush();
      continue;
    }

    if (SINGLE_LINE_BLOCK_PATTERN.test(content)) {
      flush();
      units.push({ isBlockquote, line: lineNumber, requirePosition: false, text: content });
      continue;
    }

    if (
      current === null ||
      current.isBlockquote !== isBlockquote ||
      LIST_ITEM_PATTERN.test(content) ||
      FIELD_LABEL_PATTERN.test(content)
    ) {
      flush();
      current = {
        isBlockquote,
        line: lineNumber,
        requirePosition: EVIDENCE_FIELD_PATTERN.test(content),
        text: content
      };
      continue;
    }

    current.text = `${current.text} ${trimmedContent}`;
  }

  flush();

  return units;
}

function parseReport(markdown: string) {
  const citations: ParsedCitation[] = [];
  const failures: CitationFailure[] = [];

  for (const unit of groupMarkdownUnits(markdown)) {
    const segments = splitTopLevelBr(unit.text);

    for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
      const segment = segments[segmentIndex] ?? "";

      if (!segment.includes("t3-thread://v2/")) {
        continue;
      }

      const segmentRequiresPosition =
        segmentIndex === 0 ? unit.requirePosition : EVIDENCE_FIELD_PATTERN.test(segment);

      for (const clause of splitOnTopLevelSemicolon(segment)) {
        if (!clause.includes("t3-thread://v2/")) {
          continue;
        }

        const result = parseClauseCitations(clause, unit.line, segmentRequiresPosition);
        citations.push(...result.citations);
        failures.push(...result.failures);
      }
    }
  }

  return { citations, failures };
}

function splitTopLevelBr(text: string) {
  const parts: string[] = [];
  let start = 0;
  let inStraightQuote = false;
  let curlyDepth = 0;
  let index = 0;

  while (index < text.length) {
    const char = text[index];

    if (char === '"' && curlyDepth === 0) {
      inStraightQuote = !inStraightQuote;
    } else if (char === "“" && !inStraightQuote) {
      curlyDepth += 1;
    } else if (char === "”" && !inStraightQuote && curlyDepth > 0) {
      curlyDepth -= 1;
    } else if (!inStraightQuote && curlyDepth === 0) {
      if (char === "`") {
        const spanEnd = findCodeSpanEnd(text, index);

        if (spanEnd !== -1) {
          index = spanEnd;
          continue;
        }
      }

      if (char === "<") {
        const brMatch = BR_TAG_AT_START.exec(text.slice(index));

        if (brMatch !== null) {
          parts.push(text.slice(start, index));
          index += brMatch[0].length;
          start = index;
          continue;
        }
      }
    }

    index += 1;
  }

  parts.push(text.slice(start));

  return parts;
}

function splitOnTopLevelSemicolon(segment: string) {
  const parts: string[] = [];
  let start = 0;
  let inStraightQuote = false;
  let curlyDepth = 0;
  let parenDepth = 0;
  let index = 0;

  while (index < segment.length) {
    const char = segment[index];

    if (char === '"' && curlyDepth === 0) {
      inStraightQuote = !inStraightQuote;
    } else if (char === "“" && !inStraightQuote) {
      curlyDepth += 1;
    } else if (char === "”" && !inStraightQuote && curlyDepth > 0) {
      curlyDepth -= 1;
    } else if (!inStraightQuote && curlyDepth === 0) {
      if (char === "`") {
        const spanEnd = findCodeSpanEnd(segment, index);

        if (spanEnd !== -1) {
          index = spanEnd;
          continue;
        }
      }

      if (char === "(") {
        parenDepth += 1;
      } else if (char === ")" && parenDepth > 0) {
        parenDepth -= 1;
      } else if (char === ";" && parenDepth === 0) {
        parts.push(segment.slice(start, index));
        start = index + 1;
      }
    }

    index += 1;
  }

  parts.push(segment.slice(start));

  return parts;
}

function extractThreadLinks(segment: string) {
  const links: ThreadLinkMatch[] = [];

  for (const match of segment.matchAll(THREAD_LINK_PATTERN)) {
    const start = match.index ?? 0;
    const rawEnd = start + match[0].length;
    const mdEnvId = match.groups?.mdEnvId;
    const mdThreadId = match.groups?.mdThreadId;

    if (mdEnvId !== undefined && mdThreadId !== undefined) {
      links.push({
        end: rawEnd,
        envId: decodeThreadSegment(mdEnvId),
        start,
        threadId: decodeThreadSegment(mdThreadId)
      });
      continue;
    }

    const bareEnvId = match.groups?.bareEnvId ?? "";
    const bareThreadId = match.groups?.bareThreadId ?? "";
    const trimmedThreadId = bareThreadId.replace(TRAILING_URL_PUNCTUATION, "");
    const trimmedChars = bareThreadId.length - trimmedThreadId.length;

    if (bareEnvId.length === 0 || trimmedThreadId.length === 0) {
      continue;
    }

    links.push({
      end: rawEnd - trimmedChars,
      envId: decodeThreadSegment(bareEnvId),
      start,
      threadId: decodeThreadSegment(trimmedThreadId)
    });
  }

  return links;
}

function parseClauseCitations(
  segment: string,
  line: number,
  requirePosition: boolean
): SegmentParseResult {
  const links = extractThreadLinks(segment);
  const [firstLink] = links;
  const lastLink = links.at(-1);

  if (firstLink === undefined || lastLink === undefined) {
    return { citations: [], failures: [] };
  }

  if (links.length === 1) {
    const clause = `${segment.slice(0, firstLink.start)} ${segment.slice(firstLink.end)}`;

    const citation = buildParsedCitation(
      firstLink.envId,
      firstLink.threadId,
      line,
      clause,
      requirePosition
    );

    return {
      citations: citation === null ? [] : [citation],
      failures: []
    };
  }

  const leadingTokens = hasCitationTokens(segment.slice(0, firstLink.start), requirePosition);
  const trailingTokens = hasCitationTokens(segment.slice(lastLink.end), requirePosition);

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

    const citation = buildParsedCitation(link.envId, link.threadId, line, clause, requirePosition);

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
  clause: string,
  requirePosition: boolean
): ParsedCitation | null {
  const { quotes, unquoted } = extractClauseParts(clause);
  const { positions, rangeErrors } = extractPositions(unquoted);
  const hasPositions = positions.length > 0 || rangeErrors.length > 0;

  if (!hasPositions && (!requirePosition || quotes.length === 0)) {
    return null;
  }

  return {
    envId,
    line,
    positions,
    quotes,
    rangeErrors,
    requirePosition,
    threadId
  };
}

function findCodeSpanEnd(text: string, start: number) {
  let tickCount = 0;

  while (text[start + tickCount] === "`") {
    tickCount += 1;
  }

  let cursor = start + tickCount;

  while (cursor < text.length) {
    if (text[cursor] === "`") {
      let run = 0;

      while (text[cursor + run] === "`") {
        run += 1;
      }

      if (run === tickCount) {
        return cursor + run;
      }

      cursor += run;
      continue;
    }

    cursor += 1;
  }

  return -1;
}

function extractClauseParts(clause: string) {
  const quotes: string[] = [];
  let unquoted = "";
  let index = 0;

  while (index < clause.length) {
    const char = clause[index];

    if (char === "`") {
      const spanEnd = findCodeSpanEnd(clause, index);

      if (spanEnd !== -1) {
        unquoted += " ";
        index = spanEnd;
        continue;
      }
    }

    if (char === "[") {
      const linkMatch = MARKDOWN_LINK_AT_START.exec(clause.slice(index));

      if (linkMatch !== null) {
        unquoted += " ";
        index += linkMatch[0].length;
        continue;
      }
    }

    if (char === '"' || char === "“") {
      const closer = char === '"' ? '"' : "”";
      const endIndex = clause.indexOf(closer, index + 1);

      if (endIndex !== -1) {
        const text = clause.slice(index + 1, endIndex).trim();

        if (text.length > 0) {
          quotes.push(text);
        }

        unquoted += " ";
        index = endIndex + 1;
        continue;
      }
    }

    unquoted += char ?? "";
    index += 1;
  }

  return { quotes, unquoted };
}

function hasCitationTokens(text: string, requirePosition: boolean) {
  const { quotes, unquoted } = extractClauseParts(text);

  if (requirePosition && quotes.length > 0) {
    return true;
  }

  const { positions, rangeErrors } = extractPositions(unquoted);

  return positions.length > 0 || rangeErrors.length > 0;
}

function decodeThreadSegment(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractPositions(quoteFreeClause: string) {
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
    const token = match[0].trim();
    const start = Number(match.groups?.start);
    const endText = match.groups?.end;
    const dangling = match.groups?.dangling;

    if (dangling !== undefined) {
      rangeErrors.push(`Incomplete position range ${token}: include an end position.`);
      continue;
    }

    if (!Number.isSafeInteger(start)) {
      rangeErrors.push(`Unsafe position value ${token}: position must be a safe integer.`);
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
      rangeErrors.push(`Unsafe position value ${token}: position must be a safe integer.`);
      continue;
    }

    if (end < start) {
      rangeErrors.push(`Invalid abbreviated range ${token}: write full 0-based end position.`);
      continue;
    }

    if (end - start > MAX_RANGE_SPAN) {
      rangeErrors.push(`Position range ${token} exceeds ${MAX_RANGE_SPAN} items.`);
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

function verifyReportCitations(
  markdown: string,
  dbByEnv: ReadonlyMap<string, string>,
  sshByEnv: ReadonlyMap<string, string>,
  allowUnmapped: boolean
): VerificationResult {
  const parsed = parseReport(markdown);
  const failures: CitationFailure[] = [...parsed.failures];
  const checkedEnvironments = new Set<string>();
  const skippedEnvironments = new Set<string>();
  const databases = new Map<string, Database>();
  const threadCache = new Map<string, ThreadStore | null>();
  let skippedCitations = 0;
  let verifiedCitations = 0;

  preloadRemoteThreads(parsed.citations, dbByEnv, sshByEnv, threadCache);

  try {
    for (const citation of parsed.citations) {
      const initialFailureCount = failures.length;

      for (const rangeError of citation.rangeErrors) {
        failures.push({
          detail: rangeError,
          envId: citation.envId,
          kind: "invalid_range",
          line: citation.line,
          threadId: citation.threadId
        });
      }

      if (
        citation.requirePosition &&
        citation.quotes.length > 0 &&
        citation.positions.length === 0 &&
        citation.rangeErrors.length === 0
      ) {
        failures.push({
          detail: `Quoted citation in thread ${citation.threadId} is missing an @<position> marker.`,
          envId: citation.envId,
          kind: "missing_position",
          line: citation.line,
          threadId: citation.threadId
        });
      }

      const dbPath = dbByEnv.get(citation.envId);
      const sshHost = dbPath === undefined ? sshByEnv.get(citation.envId) : undefined;

      if (dbPath === undefined && sshHost === undefined) {
        skippedEnvironments.add(citation.envId);
        skippedCitations += 1;

        if (!allowUnmapped) {
          failures.push({
            detail: `No store mapped for environment ${citation.envId}; pass --db ${citation.envId}=<statev2.sqlite> or --ssh ${citation.envId}=<host>.`,
            envId: citation.envId,
            kind: "unmapped_environment",
            line: citation.line,
            threadId: citation.threadId
          });
        }

        continue;
      }

      checkedEnvironments.add(citation.envId);

      const thread =
        dbPath !== undefined
          ? loadThreadStore(
              getOrOpenDatabase(databases, citation.envId, dbPath),
              threadCache,
              citation.envId,
              citation.threadId
            )
          : (threadCache.get(`${citation.envId}\0${citation.threadId}`) ?? null);

      if (thread === null) {
        const location = dbPath ?? `ssh:${sshHost}`;
        failures.push({
          detail: `Thread ${citation.threadId} has no turn items in ${location}.`,
          envId: citation.envId,
          kind: "missing_thread",
          line: citation.line,
          threadId: citation.threadId
        });
        continue;
      }

      const matchedItems = verifyCitationPositions(citation, thread, failures);
      verifyCitationQuotes(citation, matchedItems, failures);

      if (failures.length === initialFailureCount) {
        verifiedCitations += 1;
      }
    }
  } finally {
    for (const db of databases.values()) {
      db.close();
    }
  }

  return {
    checkedEnvironments: [...checkedEnvironments].toSorted(),
    failures,
    skippedCitations,
    skippedEnvironments: [...skippedEnvironments].toSorted(),
    verifiedCitations
  };
}

function verifyCitationPositions(
  citation: ParsedCitation,
  thread: ThreadStore,
  failures: CitationFailure[]
) {
  const matchedItems: ThreadRow[] = [];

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
  matchedItems: ThreadRow[],
  failures: CitationFailure[]
) {
  if (citation.quotes.length === 0 || matchedItems.length === 0) {
    return;
  }

  const contiguousRuns = buildContiguousRuns(matchedItems);

  for (const quote of citation.quotes) {
    if (!matchesQuote(contiguousRuns, quote)) {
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

function buildContiguousRuns(matchedItems: ThreadRow[]) {
  const sorted = matchedItems.toSorted((left, right) => left.densePosition - right.densePosition);
  const runs: string[] = [];
  let currentParts: string[] = [];
  let previousPosition: number | undefined;

  for (const item of sorted) {
    if (previousPosition !== undefined && item.densePosition === previousPosition) {
      continue;
    }

    if (previousPosition !== undefined && item.densePosition !== previousPosition + 1) {
      runs.push(normalizeForMatch(currentParts.join(" ")));
      currentParts = [];
    }

    currentParts.push(item.searchableText);
    previousPosition = item.densePosition;
  }

  if (currentParts.length > 0) {
    runs.push(normalizeForMatch(currentParts.join(" ")));
  }

  return runs;
}

function preloadRemoteThreads(
  citations: ParsedCitation[],
  dbByEnv: ReadonlyMap<string, string>,
  sshByEnv: ReadonlyMap<string, string>,
  cache: Map<string, ThreadStore | null>
) {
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
    const fetched = loadRemoteThreadsViaSsh(host, threadIds, envId);

    for (const threadId of threadIds) {
      cache.set(`${envId}\0${threadId}`, buildThreadStore(fetched.get(threadId) ?? []));
    }
  }
}

function buildRemoteQueryScript(threadIds: string[], expectedEnvId: string) {
  const encodedPayload = Buffer.from(
    JSON.stringify({ expectedEnvId, threadIds }),
    "utf-8"
  ).toString("base64");

  return `import base64, json, sqlite3
from pathlib import Path

payload = json.loads(base64.b64decode("${encodedPayload}").decode("utf-8"))
expected_env_id = payload["expectedEnvId"]
thread_ids = payload["threadIds"]
userdata_dir = Path.home() / ".t3" / "userdata"
env_id_path = userdata_dir / "environment-id"
if not env_id_path.is_file():
    raise SystemExit(f"Remote store is missing {env_id_path}")
actual_env_id = env_id_path.read_text(encoding="utf-8").strip()
if actual_env_id != expected_env_id:
    raise SystemExit(f"Remote environment-id mismatch: expected {expected_env_id}, got {actual_env_id or '<empty>'}")
print(json.dumps(actual_env_id))
db_path = userdata_dir / "statev2.sqlite"
conn = sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)
query = """${TURN_ITEMS_SQL}"""
for thread_id in thread_ids:
    for dense_pos, raw_ord, text in conn.execute(query, (thread_id,)):
        print(json.dumps([thread_id, dense_pos, raw_ord, text or ""]))
`;
}

function parseRemoteHeader(host: string, line: string, expectedEnvId: string) {
  let raw: unknown;

  try {
    raw = JSON.parse(line);
  } catch {
    throw new Error(`Malformed JSON header from ${host}.`);
  }

  const actualEnvId = String(raw);

  if (raw !== actualEnvId || actualEnvId !== expectedEnvId) {
    throw new Error(
      `Remote environment-id mismatch on ${host}: expected ${expectedEnvId}, got ${actualEnvId || "<empty>"}.`
    );
  }
}

function parseRemoteRowLine(host: string, line: string) {
  let raw: unknown;

  try {
    raw = JSON.parse(line);
  } catch {
    throw new Error(`Malformed JSON row from ${host}.`);
  }

  if (!Array.isArray(raw) || raw.length !== 4) {
    throw new Error(`Malformed remote row from ${host}: expected 4-element tuple.`);
  }

  const rawThreadId: unknown = raw[0];
  const rawDense: unknown = raw[1];
  const rawOrd: unknown = raw[2];
  const rawText: unknown = raw[3];

  const threadId = String(rawThreadId);
  const densePosition = Number(rawDense);
  const rawOrdinal = Number(rawOrd);
  const searchableText = String(rawText);

  if (
    rawThreadId !== threadId ||
    threadId.length === 0 ||
    rawText !== searchableText ||
    rawDense !== densePosition ||
    !Number.isSafeInteger(densePosition) ||
    densePosition < 0 ||
    rawOrd !== rawOrdinal ||
    !Number.isSafeInteger(rawOrdinal) ||
    rawOrdinal < 0
  ) {
    throw new Error(`Invalid remote row field from ${host}.`);
  }

  return { row: { densePosition, rawOrdinal, searchableText }, threadId };
}

function parseRemoteJson(host: string, stdout: string, expectedEnvId: string) {
  const lines = stdout.split(/\r?\n/u).filter((line) => line.length > 0);
  const [headerLine, ...rowLines] = lines;

  if (headerLine === undefined) {
    throw new Error(`Malformed remote payload from ${host}: missing environment-id header.`);
  }

  parseRemoteHeader(host, headerLine, expectedEnvId);

  const rowsByThread = new Map<string, ThreadRow[]>();

  for (const line of rowLines) {
    const { row, threadId } = parseRemoteRowLine(host, line);
    const list = rowsByThread.get(threadId) ?? [];
    list.push(row);
    rowsByThread.set(threadId, list);
  }

  return rowsByThread;
}

function loadRemoteThreadsViaSsh(host: string, threadIds: string[], expectedEnvId: string) {
  // Keep remote argv fixed and send IDs via stdin so report text never reaches a remote shell.
  const result = Bun.spawnSync(
    ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", host, "python3", "-"],
    {
      stderr: "pipe",
      stdin: Buffer.from(buildRemoteQueryScript(threadIds, expectedEnvId), "utf-8"),
      stdout: "pipe",
      timeout: SSH_QUERY_TIMEOUT_MS
    }
  );

  if (result.exitedDueToTimeout) {
    throw new Error(`Timed out after ${SSH_QUERY_TIMEOUT_MS}ms querying ${host} via ssh.`);
  }

  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to query ${host} via ssh (exit ${result.exitCode ?? result.signalCode ?? "unknown"}): ${result.stderr.toString().trim()}`
    );
  }

  return parseRemoteJson(host, result.stdout.toString(), expectedEnvId);
}

function buildThreadStore(rows: ThreadRow[]): ThreadStore | null {
  if (rows.length === 0) {
    return null;
  }

  const byDense = new Map<number, ThreadRow>();
  const byRawOrdinal = new Map<number, ThreadRow>();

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

function getOrOpenDatabase(databases: Map<string, Database>, envId: string, dbPath: string) {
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
) {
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

function normalizeForMatch(text: string) {
  return text
    .replaceAll(/[‘’]/gu, "'")
    .replaceAll(/[“”]/gu, '"')
    .replaceAll(/[–—]/gu, "-")
    .replaceAll("`", "")
    .replaceAll(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

function matchesQuote(contiguousRuns: string[], rawQuote: string) {
  const parts = rawQuote
    .split(/\s*(?:\.{3}|…)\s*/u)
    .map((part) => normalizeForMatch(part))
    .filter((part) => part.length > 0);

  if (parts.length === 0) {
    return true;
  }

  let runIndex = 0;
  let cursor = 0;

  for (const part of parts) {
    let matched = false;

    while (runIndex < contiguousRuns.length) {
      const runText = contiguousRuns[runIndex] ?? "";
      const found = runText.indexOf(part, cursor);

      if (found !== -1) {
        cursor = found + part.length;
        matched = true;
        break;
      }

      runIndex += 1;
      cursor = 0;
    }

    if (!matched) {
      return false;
    }
  }

  return true;
}

function parseRawCliArgs(argv: string[]) {
  try {
    return parseArgs({
      allowPositionals: true,
      args: argv,
      options: {
        "allow-unmapped": { default: false, type: "boolean" },
        db: { multiple: true, type: "string" },
        help: { default: false, short: "h", type: "boolean" },
        json: { default: false, type: "boolean" },
        ssh: { multiple: true, type: "string" }
      },
      strict: true
    });
  } catch {
    return null;
  }
}

function parseCliArgs(argv: string[]) {
  const parsed = parseRawCliArgs(argv);

  if (parsed === null) {
    return { kind: "usage_error" as const };
  }

  if (parsed.values.help) {
    return { kind: "help" as const };
  }

  const [reportPath] = parsed.positionals;

  if (parsed.positionals.length !== 1 || reportPath === undefined) {
    return { kind: "usage_error" as const };
  }

  const dbByEnv = new Map<string, string>();
  const sshByEnv = new Map<string, string>();

  for (const spec of parsed.values.db ?? []) {
    if (!registerDbMapping(dbByEnv, spec)) {
      return { kind: "usage_error" as const };
    }
  }

  for (const spec of parsed.values.ssh ?? []) {
    if (!registerSshMapping(sshByEnv, spec)) {
      return { kind: "usage_error" as const };
    }
  }

  registerImplicitLocalDb(dbByEnv, sshByEnv);

  return {
    allowUnmapped: parsed.values["allow-unmapped"],
    dbByEnv,
    json: parsed.values.json,
    kind: "run" as const,
    reportPath,
    sshByEnv
  };
}

function registerImplicitLocalDb(
  dbByEnv: Map<string, string>,
  sshByEnv: ReadonlyMap<string, string>
) {
  const userdataDir = path.join(os.homedir(), ".t3", "userdata");
  const defaultDb = path.join(userdataDir, "statev2.sqlite");
  const envIdFile = path.join(userdataDir, "environment-id");

  if (!existsSync(defaultDb) || !existsSync(envIdFile)) {
    return;
  }

  const envId = readFileSync(envIdFile, "utf-8").trim();

  if (envId.length === 0 || dbByEnv.has(envId) || sshByEnv.has(envId)) {
    return;
  }

  dbByEnv.set(envId, defaultDb);
}

function registerDbMapping(dbByEnv: Map<string, string>, spec: string) {
  const trimmed = spec.trim();

  if (trimmed.length === 0 || trimmed.startsWith("-")) {
    return false;
  }

  const separator = spec.indexOf("=");

  if (separator !== -1) {
    const envId = spec.slice(0, separator).trim();
    const rawPath = spec.slice(separator + 1).trim();

    if (envId.length === 0 || rawPath.length === 0) {
      return false;
    }

    const dbPath = path.resolve(rawPath);
    const envIdFile = path.join(path.dirname(dbPath), "environment-id");

    if (existsSync(envIdFile)) {
      const siblingEnvId = readFileSync(envIdFile, "utf-8").trim();

      if (siblingEnvId.length > 0 && siblingEnvId !== envId) {
        throw new Error(
          `Local store environment-id mismatch for ${dbPath}: expected ${envId}, got ${siblingEnvId}.`
        );
      }
    }

    dbByEnv.set(envId, dbPath);

    return true;
  }

  const dbPath = path.resolve(trimmed);
  const envIdFile = path.join(path.dirname(dbPath), "environment-id");

  if (!existsSync(envIdFile)) {
    throw new Error(
      `Cannot infer environment ID for ${dbPath}: pass --db <envId>=${dbPath} when sibling environment-id is absent.`
    );
  }

  const envId = readFileSync(envIdFile, "utf-8").trim();

  if (envId.length === 0) {
    throw new Error(`Sibling environment-id for ${dbPath} is empty.`);
  }

  dbByEnv.set(envId, dbPath);

  return true;
}

function registerSshMapping(sshByEnv: Map<string, string>, spec: string) {
  const separator = spec.indexOf("=");

  if (separator === -1) {
    return false;
  }

  const envId = spec.slice(0, separator).trim();
  const host = spec.slice(separator + 1).trim();

  if (envId.length === 0 || host.length === 0 || envId.startsWith("-") || host.startsWith("-")) {
    return false;
  }

  sshByEnv.set(envId, host);

  return true;
}

function formatSuccessSummary(result: VerificationResult) {
  const base = `Verified ${result.verifiedCitations} citation(s) across ${result.checkedEnvironments.length} environment(s)`;

  if (result.skippedCitations === 0) {
    return `${base}.\n`;
  }

  return `${base}; skipped ${result.skippedCitations} unmapped citation(s) (${result.skippedEnvironments.join(", ")}).\n`;
}

function main() {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));

    if (parsed.kind === "help") {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    }

    if (parsed.kind === "usage_error") {
      process.stderr.write(`${USAGE}\n`);
      process.exit(2);
    }

    const markdown = readFileSync(path.resolve(parsed.reportPath), "utf-8");

    const result = verifyReportCitations(
      markdown,
      parsed.dbByEnv,
      parsed.sshByEnv,
      parsed.allowUnmapped
    );

    if (parsed.json) {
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
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  }
}

main();
