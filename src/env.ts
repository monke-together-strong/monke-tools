import { copyFileSync, existsSync, globSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { MonkeError } from "./errors.ts";
import { copyMissingEntries } from "./non-clobbering-copy.ts";
import { samePath } from "./path-identity.ts";
import type { AssignedPort, RepoConfig } from "./types.ts";

export function seedWorktreeFiles(
  config: { seedPaths: readonly string[]; sourceRoot: string },
  worktreeRoot: string,
  onWarning?: (message: string) => void
) {
  const seededPaths = new Set<string>();

  for (const relativePath of listLocalFiles(config.sourceRoot)) {
    seedRelativePath(config.sourceRoot, worktreeRoot, relativePath, false, seededPaths, onWarning);
  }

  for (const relativePath of config.seedPaths) {
    seedRelativePath(config.sourceRoot, worktreeRoot, relativePath, true, seededPaths, onWarning);
  }
}

/**
 * Collect the Baseline ports in the Source checkout's managed env files. The config may come from a
 * different branch than the Source checkout, so a value without a readable port is skipped rather
 * than rejected.
 */
export function collectBaselinePorts(config: RepoConfig) {
  const ports = new Set<number>();

  for (const app of config.appsInOrder) {
    if (app.localMappings.length === 0) {
      continue;
    }

    const envPath = path.join(app.absoluteAppPath, app.relativeEnvFile);

    if (!existsSync(envPath)) {
      continue;
    }

    const values = readActiveAssignments(envPath);

    for (const mapping of app.localMappings) {
      for (const rawValue of values.get(mapping.targetEnv) ?? []) {
        const port = readPort(rawValue);

        if (port !== undefined) {
          ports.add(port);
        }
      }
    }
  }

  return ports;
}

export function rewriteManagedEnvFiles(
  config: RepoConfig,
  worktreeRoot: string,
  localAssignments: Map<string, number>,
  externalAssignments: AssignedPort[]
) {
  const externalValuesByKey = new Map(
    externalAssignments.map((assignment) => [assignment.key, assignment.value])
  );

  const externalByApp = new Map<string, { env: string; value: number }[]>();

  for (const mapping of config.externalMappingsInOrder) {
    const value = externalValuesByKey.get(mapping.portKey);

    if (value === undefined) {
      continue;
    }

    const targetEntries = externalByApp.get(mapping.targetApp) ?? [];
    targetEntries.push({ env: mapping.targetEnv, value });
    externalByApp.set(mapping.targetApp, targetEntries);
  }

  for (const app of config.appsInOrder) {
    const requests = [
      ...app.localMappings.map((mapping) => ({
        env: mapping.targetEnv,
        value: requireAssignedPort(localAssignments, mapping.portKey, app.label)
      })),
      ...(externalByApp.get(app.label) ?? [])
    ];

    if (requests.length === 0) {
      continue;
    }

    const envPath = path.join(
      worktreeRoot,
      path.relative(config.sourceRoot, app.absoluteAppPath),
      app.relativeEnvFile
    );

    if (!existsSync(envPath)) {
      throw new MonkeError(
        `Expected Managed env file to exist at ${envPath}. Check apps.*.envFile in monke.yml and supply the file in the Source checkout. For untracked files outside .env and .env.*, add the repo-relative path to seedPaths.`
      );
    }

    rewriteEnvFile(envPath, new Map(requests.map((request) => [request.env, request.value])));
  }
}

export function syncRootEnvFileWithRemovals(
  worktreeRoot: string,
  assignments: { env: string; value: string }[],
  removedEnvNames: string[] = []
) {
  if (assignments.length === 0 && removedEnvNames.length === 0) {
    return;
  }

  const envPath = path.join(worktreeRoot, ".env");

  if (!existsSync(envPath) && assignments.length === 0) {
    return;
  }

  const requests = new Map(assignments.map((assignment) => [assignment.env, assignment.value]));
  const removals = new Set(removedEnvNames.filter((env) => !requests.has(env)));
  const original = existsSync(envPath) ? readFileSync(envPath, "utf-8") : "";
  const lines = original ? stripTrailingNewline(original).split("\n") : [];
  const touched = new Set<string>();
  const rewritten: string[] = [];

  for (const line of lines) {
    const parsed = parseAssignmentLine(line);

    if (!parsed) {
      rewritten.push(line);
      continue;
    }

    const nextValue = requests.get(parsed.key);

    if (nextValue !== undefined) {
      touched.add(parsed.key);
      rewritten.push(`${parsed.prefix}${nextValue}${parsed.comment}`);
      continue;
    }

    if (!removals.has(parsed.key)) {
      rewritten.push(line);
    }
  }

  for (const [env, value] of requests) {
    if (!touched.has(env)) {
      rewritten.push(`${env}=${value}`);
    }
  }

  writeFileSync(envPath, rewritten.length > 0 ? `${rewritten.join("\n")}\n` : "", "utf-8");
}

function rewriteEnvFile(filePath: string, requests: Map<string, number>) {
  const original = readFileSync(filePath, "utf-8");
  const lines = original.split("\n");
  const touched = new Set<string>();

  const rewritten = lines.map((line) => {
    const parsed = parseAssignmentLine(line);

    if (!parsed) {
      return line;
    }

    const newPort = requests.get(parsed.key);

    if (newPort === undefined) {
      return line;
    }

    touched.add(parsed.key);
    const nextValue = replacePortInValue(parsed.rawValue, newPort, `${filePath}:${parsed.key}`);

    return `${parsed.prefix}${nextValue}${parsed.comment}`;
  });

  const missing = [...requests.keys()].filter((key) => !touched.has(key));

  if (missing.length > 0) {
    throw new MonkeError(
      `Missing mapped env vars in ${filePath}: ${missing.join(", ")}. Add them to the Managed env file or update mappings in monke.yml.`
    );
  }

  writeFileSync(filePath, rewritten.join("\n"), "utf-8");
}

function listLocalFiles(root: string) {
  // Bun implements node:fs glob natively and exposes exclusions that Bun.Glob itself lacks.
  return globSync(
    [
      "**/{.env{,.*},CLAUDE.local.md,AGENTS.override.md}",
      "{.claude/settings.local.json,PR.md,monke.yml}"
    ],
    {
      cwd: root,
      exclude: ["**/.git/**", "**/.monke/**", "**/node_modules/**"]
    }
  ).toSorted();
}

function seedRelativePath(
  sourceRoot: string,
  worktreeRoot: string,
  relativePath: string,
  warnIfMissing: boolean,
  seededPaths: Set<string>,
  onWarning?: (message: string) => void
) {
  const normalizedRelativePath = path.normalize(relativePath);

  if (seededPaths.has(normalizedRelativePath)) {
    return;
  }

  seededPaths.add(normalizedRelativePath);

  const sourcePath = path.join(sourceRoot, normalizedRelativePath);

  if (!existsSync(sourcePath)) {
    if (warnIfMissing) {
      onWarning?.(
        `Warning: Seed path ${normalizedRelativePath} is missing at ${sourcePath}; skipping`
      );
    }

    return;
  }

  const targetPath = path.join(worktreeRoot, normalizedRelativePath);

  if (samePath(sourcePath, targetPath)) {
    return;
  }

  copySeedEntry(sourcePath, targetPath);
}

function copySeedEntry(sourcePath: string, targetPath: string) {
  copyMissingEntries(sourcePath, targetPath, {
    onConflict() {
      // Session-local Seed material stays authoritative, so an existing target is left alone.
    },
    onMissingSource(missingPath) {
      throw new MonkeError(`Seed source path disappeared before copy: ${missingPath}`);
    },
    writeFile(entry) {
      copyFileSync(entry.sourcePath, entry.targetPath);
    }
  });
}

function readActiveAssignments(filePath: string) {
  const values = new Map<string, string[]>();

  for (const line of readFileSync(filePath, "utf-8").split("\n")) {
    const parsed = parseAssignmentLine(line);

    if (!parsed) {
      continue;
    }

    const next = values.get(parsed.key) ?? [];
    next.push(parsed.rawValue);
    values.set(parsed.key, next);
  }

  return values;
}

function parseAssignmentLine(line: string) {
  if (!line.trim() || /^\s*#/u.test(line)) {
    return null;
  }

  const match =
    /^(?<prefixStart>\s*(?:export\s+)?)(?<key>[A-Za-z_][A-Za-z0-9_]*)(?<separator>\s*=)(?<remainder>.*|\s*)$/u.exec(
      line
    );

  if (!match?.groups) {
    return null;
  }

  const { key = "", prefixStart = "", remainder = "", separator = "=" } = match.groups;
  const { comment, value } = splitValueAndComment(remainder);

  return {
    comment,
    key,
    prefix: `${prefixStart}${key}${separator}`,
    rawValue: value
  };
}

function stripTrailingNewline(text: string) {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

function splitValueAndComment(value: string) {
  let quote: "'" | '"' | null = null;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if ((char === "'" || char === '"') && (quote === null || quote === char)) {
      quote = quote === char ? null : char;
      continue;
    }

    if (char === "#" && quote === null) {
      const previous = index === 0 ? "" : value[index - 1];

      if (!previous || /\s/u.test(previous)) {
        const uncommented = value.slice(0, index).trimEnd();

        // Without whitespace before the comment, a rewritten value absorbs the `#`.
        return {
          comment: index === 0 ? ` ${value}` : value.slice(uncommented.length),
          value: uncommented
        };
      }
    }
  }

  return { comment: "", value };
}

/** Describe an env value in an error without leaking it. */
export function describeRedactedValue(value: string) {
  return `<redacted length=${value.length}>`;
}

function replacePortInValue(rawValue: string, newPort: number, location: string) {
  const leadingWhitespace = /^\s*/u.exec(rawValue)?.[0] ?? "";
  const trailingWhitespace = /\s*$/u.exec(rawValue)?.[0] ?? "";
  const trimmed = rawValue.trim();

  if (!trimmed) {
    throw new MonkeError(`Empty env value at ${location}`);
  }

  const quote =
    trimmed.startsWith('"') && trimmed.endsWith('"')
      ? '"'
      : trimmed.startsWith("'") && trimmed.endsWith("'")
        ? "'"
        : null;

  const innerValue = quote ? trimmed.slice(1, -1) : trimmed;

  if (!innerValue) {
    throw new MonkeError(`Empty env value at ${location}`);
  }

  let nextInnerValue: string;

  if (/^\d+$/u.test(innerValue)) {
    nextInnerValue = String(newPort);
  } else if (innerValue.includes("://")) {
    nextInnerValue = replaceUrlPort(innerValue, newPort, location);
  } else {
    throw new MonkeError(
      `Unsupported env value at ${location}: ${describeRedactedValue(innerValue)}. Use a numeric port or a URL with an explicit port.`
    );
  }

  const nextCore = quote ? `${quote}${nextInnerValue}${quote}` : nextInnerValue;

  return `${leadingWhitespace}${nextCore}${trailingWhitespace}`;
}

function replaceUrlPort(value: string, newPort: number, location: string) {
  let parsed: URL;

  try {
    parsed = new URL(value);
  } catch {
    throw new MonkeError(`Malformed URL or DSN at ${location}: ${describeRedactedValue(value)}`);
  }

  if (!parsed.port) {
    throw new MonkeError(`Expected explicit port at ${location}: ${describeRedactedValue(value)}`);
  }

  const schemeIndex = value.indexOf("://");
  const authorityStart = schemeIndex + 3;

  const authorityEndCandidates = [
    value.indexOf("/", authorityStart),
    value.indexOf("?", authorityStart),
    value.indexOf("#", authorityStart)
  ].filter((index) => index >= 0);

  const authorityEnd =
    authorityEndCandidates.length > 0 ? Math.min(...authorityEndCandidates) : value.length;

  const authority = value.slice(authorityStart, authorityEnd);
  const lastAt = authority.lastIndexOf("@");
  const hostPort = lastAt === -1 ? authority : authority.slice(lastAt + 1);

  let portStartInHostPort: number;

  if (hostPort.startsWith("[")) {
    const bracketIndex = hostPort.indexOf("]");

    if (bracketIndex === -1 || hostPort[bracketIndex + 1] !== ":") {
      throw new MonkeError(
        `Expected explicit port at ${location}: ${describeRedactedValue(value)}`
      );
    }

    portStartInHostPort = bracketIndex + 2;
  } else {
    const colonIndex = hostPort.lastIndexOf(":");

    if (colonIndex === -1) {
      throw new MonkeError(
        `Expected explicit port at ${location}: ${describeRedactedValue(value)}`
      );
    }

    portStartInHostPort = colonIndex + 1;
  }

  const currentPort = hostPort.slice(portStartInHostPort);

  if (!/^\d+$/u.test(currentPort)) {
    throw new MonkeError(`Malformed explicit port at ${location}: ${describeRedactedValue(value)}`);
  }

  const absolutePortStart = authorityStart + (lastAt === -1 ? 0 : lastAt + 1) + portStartInHostPort;
  const absolutePortEnd = absolutePortStart + currentPort.length;

  return `${value.slice(0, absolutePortStart)}${newPort}${value.slice(absolutePortEnd)}`;
}

function readPort(rawValue: string) {
  const trimmed = rawValue.trim();

  const unwrapped =
    trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1)
      : trimmed.startsWith("'") && trimmed.endsWith("'")
        ? trimmed.slice(1, -1)
        : trimmed;

  if (/^\d+$/u.test(unwrapped)) {
    return Number(unwrapped);
  }

  const port = unwrapped.includes("://") ? URL.parse(unwrapped)?.port : undefined;

  return port ? Number(port) : undefined;
}

function requireAssignedPort(assignments: Map<string, number>, key: string, appLabel: string) {
  const value = assignments.get(key);

  if (value === undefined) {
    throw new MonkeError(`Missing assigned local port ${key} for ${appLabel}`);
  }

  return value;
}
