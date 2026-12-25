import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import * as z from "zod";

import { MonkeError } from "./errors.ts";
import { assertDirectoryMutationAccess } from "./path-boundary.ts";
import { replaceFile } from "./replace-file.ts";
import { parseOwnedJsonFile } from "./validation.ts";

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

export function prepareAntigravityConfig(file: string, folders: string[]) {
  const stat = lstatSync(file, { throwIfNoEntry: false });

  if (stat && !stat.isFile()) {
    throw new MonkeError(
      `Refusing to replace Antigravity skill configuration at ${file}: destination must be a regular file`
    );
  }

  const config = stat
    ? parseOwnedJsonFile(file, "Antigravity skill configuration", SkillsConfig)
    : {};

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
    replaceFile(file, `${JSON.stringify({ ...config, entries }, null, 2)}\n`, stat?.mode ?? 0o600);
  };
}
