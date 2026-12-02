import { globSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { tegami } from "tegami";
import { NpmPackage } from "tegami/providers/npm";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";
import * as z from "zod";

const repositoryRoot = path.resolve(import.meta.dirname, "..");

const workspacePatterns = z.array(z.string());

const RootManifestSchema = z.object({
  workspaces: z.union([workspacePatterns, z.object({ packages: workspacePatterns })])
});

const FrontmatterSchema = z.object({
  packages: z
    .record(z.string(), z.unknown())
    .refine((packages) => Object.keys(packages).length > 0, "an entry must name a package")
});

describe("Tegami release entries", () => {
  const discovered = new Set<string>();
  const published = new Set<string>();

  beforeAll(async () => {
    await tegami({
      cwd: repositoryRoot,
      npm: { client: "bun" },
      packages(pkg) {
        if (pkg instanceof NpmPackage) {
          discovered.add(pkg.path);

          if (pkg.version !== undefined && pkg.manifest.private !== true) {
            published.add(pkg.name);
          }
        }

        return {};
      }
    }).draft();
  });

  const entries = readdirSync(path.join(repositoryRoot, ".tegami")).filter((name) =>
    name.endsWith(".md")
  );

  it("validates the root and workspace manifests used for release discovery", () => {
    const { workspaces } = RootManifestSchema.parse(
      JSON.parse(readFileSync(path.join(repositoryRoot, "package.json"), "utf-8"))
    );

    const patterns = Array.isArray(workspaces) ? workspaces : workspaces.packages;

    const manifests = globSync(
      patterns
        .filter((pattern) => !pattern.startsWith("!"))
        .map((pattern) => `${pattern}/package.json`),
      {
        cwd: repositoryRoot,
        exclude: patterns
          .filter((pattern) => pattern.startsWith("!"))
          .map((pattern) => `${pattern.slice(1)}/package.json`)
      }
    );

    expect(discovered).toContain(repositoryRoot);

    for (const manifest of manifests) {
      expect(discovered).toContain(path.dirname(path.join(repositoryRoot, manifest)));
    }
  });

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
