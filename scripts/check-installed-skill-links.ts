import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import * as z from "zod";

import { loadActiveToolInstall } from "../src/install-manifest.ts";
import { parseOwnedJsonFile } from "../src/validation.ts";
import { relativeMarkdownLinks } from "./check-skill-links.ts";

const [mtHome] = process.argv.slice(2);

if (!mtHome) {
  throw new Error("Pass the path from mt home.");
}

const install = loadActiveToolInstall(mtHome);

if (!install) {
  throw new Error(`No active install in ${mtHome}`);
}

const managed = [mtHome];

if (install.manifest.installKind === "local") {
  managed.push(install.manifest.sourceCheckout);
}

const prefixes = managed.map((root) => realpathSync(root) + path.sep);
const home = homedir();

const roots = [".claude", ".codex", ".cursor", ".gemini/config"].flatMap((agent) =>
  ["skills", "references"].map((folder) => path.join(home, agent, folder))
);

const config = path.join(home, ".gemini/config/skills.json");

if (existsSync(config)) {
  const entry = z.object({ managedBy: z.unknown().optional(), path: z.string() });
  const schema = z.object({ entries: z.array(entry).optional() });
  const { entries } = parseOwnedJsonFile(config, "Antigravity skill configuration", schema);

  for (const folder of entries ?? []) {
    if (folder.managedBy === "monke-tools") {
      roots.push(folder.path);
    }
  }
}

for (const root of new Set(roots)) {
  if (!existsSync(root)) {
    continue;
  }

  for (const file of new Bun.Glob("**/*.md").scanSync({ cwd: root, followSymlinks: true })) {
    const installed = path.join(root, file);
    const source = realpathSync(installed);

    if (!prefixes.some((prefix) => source.startsWith(prefix))) {
      continue;
    }

    for (const { destination, line } of relativeMarkdownLinks(readFileSync(installed, "utf-8"))) {
      if (
        existsSync(path.join(path.dirname(source), destination)) &&
        !existsSync(path.join(path.dirname(installed), destination))
      ) {
        process.exitCode = 1;
        process.stderr.write(`${installed}:${line}: ${destination}\n`);
      }
    }
  }
}
