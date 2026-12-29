import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { resolveCollections } from "./collections.ts";
import { EvalError, secureDir } from "./sources.ts";

export function exportCollections(root: string, output: string) {
  if (readdirSync(secureDir(output)).length) {
    throw new EvalError("Use an empty export directory.");
  }

  const packs = resolveCollections(root);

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

  return { collections: packs.length, version: 1 };
}
