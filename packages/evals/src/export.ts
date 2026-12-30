import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { env } from "node:process";

import { resolveCollections } from "./collections.ts";
import { EvalError, secureDir } from "./sources.ts";

export function exportCollections(root: string, output: string, pinned = false) {
  if (readdirSync(secureDir(output)).length) {
    throw new EvalError("Use an empty export directory.");
  }

  // Older readers reject extra fields and select suites only from project changes.
  const packs = resolveCollections(root, pinned || env.MTS_EVALS_EXPORT_LOCAL !== "1");
  const skippedLocal = packs.filter((pack) => pack.skipped).length;
  const local = packs.flatMap(({ changed }, index) => (changed ? [{ changed, index }] : []));

  for (const [index, { files, pack }] of packs.entries()) {
    const dir = path.join(output, String(index));
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(path.join(dir, "pack.yaml"), JSON.stringify(pack), { flag: "wx", mode: 0o600 });

    for (const [file, contents] of files) {
      const destination = path.join(dir, file);
      mkdirSync(path.dirname(destination), { mode: 0o700, recursive: true });
      writeFileSync(destination, contents, { flag: "wx", mode: 0o600 });
    }
  }

  return {
    collections: packs.length,
    version: 1,
    ...(local.length ? { local } : {}),
    ...(skippedLocal ? { skippedLocal } : {})
  };
}
