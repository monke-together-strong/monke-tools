import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { tegami } from "tegami";
import { NpmPackage } from "tegami/providers/npm";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";
import * as z from "zod";

const repositoryRoot = path.resolve(import.meta.dirname, "..");

const FrontmatterSchema = z.object({
  packages: z
    .record(z.string(), z.unknown())
    .refine((packages) => Object.keys(packages).length > 0, "an entry must name a package")
});

describe("Tegami release entries", () => {
  const published = new Set<string>();

  beforeAll(async () => {
    await tegami({
      cwd: repositoryRoot,
      npm: { client: "bun" },
      packages(pkg) {
        if (
          pkg instanceof NpmPackage &&
          pkg.version !== undefined &&
          pkg.manifest.private !== true
        ) {
          published.add(pkg.name);
        }

        return {};
      }
    }).draft();
  });

  const entries = readdirSync(path.join(repositoryRoot, ".tegami")).filter((name) =>
    name.endsWith(".md")
  );

  it("has at least one publishable workspace package", () => {
    expect(published.size).toBeGreaterThan(0);
  });

  it.each(entries)("names only packages Tegami publishes in %s", (entry) => {
    const text = readFileSync(path.join(repositoryRoot, ".tegami", entry), "utf-8");
    const frontmatter = /^---\n(?<yaml>[\s\S]*?)\n---(?:\n|$)/u.exec(text)?.groups?.yaml;
    expect(frontmatter, "missing frontmatter").toBeDefined();
    const { packages } = FrontmatterSchema.parse(parse(frontmatter ?? ""));

    for (const name of Object.keys(packages)) {
      expect(published, `${entry} names ${name}, which Tegami does not publish`).toContain(name);
    }
  });
});
