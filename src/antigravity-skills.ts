import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import * as z from "zod";

import { MonkeError } from "./errors.ts";
import { assertDirectoryMutationAccess } from "./path-boundary.ts";
import { unwrapBoundaryResult } from "./validation.ts";

const OWNER = "monke-tools";

const Entry = z.looseObject({
  exclude: z.array(z.string()).optional(),
  include_only: z.array(z.string()).optional(),
  managedBy: z.unknown().optional(),
  path: z.string().min(1)
});

const SkillsConfig = z.looseObject({
  entries: z.array(Entry).optional(),
  inherits: z.array(Entry).optional()
});

function readConfig(file: string) {
  let raw: unknown;

  try {
    raw = JSON.parse(readFileSync(file, "utf-8"));
  } catch (cause) {
    throw new MonkeError(`Cannot read Antigravity skill configuration at ${file}`, { cause });
  }

  return unwrapBoundaryResult(SkillsConfig.safeParse(raw), file);
}

export function prepareAntigravityConfig(file: string, folders: string[]) {
  const stat = lstatSync(file, { throwIfNoEntry: false });

  if (stat && !stat.isFile()) {
    throw new MonkeError(
      `Refusing to replace Antigravity skill configuration at ${file}: destination must be a regular file`
    );
  }

  const config = stat ? readConfig(file) : {};
  const previous = config.entries ?? [];
  const entries = previous.filter((entry) => entry.managedBy !== OWNER);

  for (const folder of folders) {
    if (!entries.some((entry) => entry.path === folder)) {
      entries.push({ managedBy: OWNER, path: folder });
    }
  }

  const changed = !isDeepStrictEqual(entries, previous);
  const directory = path.dirname(file);

  if (changed) {
    assertDirectoryMutationAccess(directory, "Antigravity skill configuration directory");
  }

  return () => {
    if (!changed) {
      return;
    }

    mkdirSync(directory, { recursive: true });
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;

    try {
      writeFileSync(temporary, `${JSON.stringify({ ...config, entries }, null, 2)}\n`, {
        flag: "wx",
        mode: stat?.mode ?? 0o600
      });
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
  };
}
