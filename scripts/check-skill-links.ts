#!/usr/bin/env bun

import path from "node:path";

import { fromMarkdown } from "mdast-util-from-markdown";
import { visit } from "unist-util-visit";

import { hashReleaseGuidance } from "../src/release-guidance.ts";
import { readSkillInvocationFlags } from "../src/skill-metadata.ts";

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/iu;
const IMPORTED_REFERENCE_PREFIX = "skills/references/imported/";
const INTERNAL_SKILL_PREFIX = "skills/internal/";

/** Extract relative link destinations and source offsets for inventory checks and link rewrites. */
export function relativeMarkdownLinks(source: string) {
  const links: { destination: string; end: number; line: number; raw: string; start: number }[] =
    [];

  visit(fromMarkdown(source), (node) => {
    if (node.type !== "link" && node.type !== "image" && node.type !== "definition") {
      return;
    }

    const raw = node.url;

    if (raw.startsWith("/") || raw.startsWith("#") || URL_SCHEME.test(raw)) {
      return;
    }

    let destination = raw.split("#")[0] ?? "";

    if (!destination) {
      return;
    }

    try {
      destination = decodeURIComponent(destination);
    } catch {
      // Keep the raw destination for filenames with a literal percent sign.
    }

    links.push({
      destination,
      end: node.position?.end.offset ?? source.length,
      line: node.position?.start.line ?? 1,
      raw,
      start: node.position?.start.offset ?? 0
    });
  });

  return links;
}

function addWithAncestors(targets: Set<string>, entry: string) {
  targets.add(entry);
  let directory = path.posix.dirname(entry);

  while (directory !== ".") {
    targets.add(directory);
    directory = path.posix.dirname(directory);
  }
}

function flatProjectionFilePaths(file: string, flatSkillDirectories: ReadonlySet<string>) {
  for (const category of ["internal", "imported"] as const) {
    const prefix = `skills/${category}/`;

    if (!file.startsWith(prefix)) {
      continue;
    }

    const rest = file.slice(prefix.length);
    const [slug] = rest.split("/");
    const hasSkillEntry = slug ? flatSkillDirectories.has(`${category}/${slug}`) : false;

    return {
      primary: hasSkillEntry ? `skills/${rest}` : null,
      supporting: `${category}/${rest}`
    };
  }

  if (file.startsWith("skills/references/")) {
    const rest = file.slice("skills/references/".length);

    return { primary: `references/${rest}`, supporting: null };
  }

  return null;
}

function collectFlatSkillDirectories(files: readonly string[]) {
  const directories = new Set<string>();

  for (const file of files) {
    for (const category of ["internal", "imported"] as const) {
      const prefix = `skills/${category}/`;

      if (!file.startsWith(prefix)) {
        continue;
      }

      const parts = file.slice(prefix.length).split("/");

      if (parts.length === 2 && parts[0] && parts[1] === "SKILL.md") {
        directories.add(`${category}/${parts[0]}`);
      }
    }
  }

  return directories;
}

function importedReferenceSlug(file: string) {
  if (!file.startsWith(IMPORTED_REFERENCE_PREFIX)) {
    return null;
  }

  const [slug] = file.slice(IMPORTED_REFERENCE_PREFIX.length).split("/");

  return slug || null;
}

function internalSkillEntrySlug(file: string) {
  if (!file.startsWith(INTERNAL_SKILL_PREFIX)) {
    return null;
  }

  const parts = file.slice(INTERNAL_SKILL_PREFIX.length).split("/");

  return parts.length === 2 && parts[0] && parts[1] === "SKILL.md" ? parts[0] : null;
}

function buildGuidanceIndex(files: readonly string[]) {
  const flatSkillDirectories = collectFlatSkillDirectories(files);
  const targets = new Set<string>();
  const flatTargets = new Set<string>();
  const importedReferenceSlugs = new Set<string>();
  const internalSkillSlugs = new Set<string>();

  for (const file of files) {
    addWithAncestors(targets, file);

    const flatPaths = flatProjectionFilePaths(file, flatSkillDirectories);

    if (flatPaths) {
      if (flatPaths.primary) {
        addWithAncestors(flatTargets, flatPaths.primary);
      }

      if (flatPaths.supporting) {
        addWithAncestors(flatTargets, flatPaths.supporting);
      }
    }

    const referenceSlug = importedReferenceSlug(file);

    if (referenceSlug) {
      importedReferenceSlugs.add(referenceSlug);
    }

    const skillSlug = internalSkillEntrySlug(file);

    if (skillSlug) {
      internalSkillSlugs.add(skillSlug);
    }
  }

  return {
    flatSkillDirectories,
    flatTargets,
    importedReferenceSlugs,
    internalSkillSlugs,
    targets
  };
}

function checkInvocationPolicyParity(root: string, internalSkillSlugs: ReadonlySet<string>) {
  const failures: string[] = [];

  for (const slug of [...internalSkillSlugs].toSorted((left, right) => left.localeCompare(right))) {
    const skillDirectory = path.join(root, INTERNAL_SKILL_PREFIX, slug);

    const { disableModelInvocation, disallowCodexImplicitInvocation } =
      readSkillInvocationFlags(skillDirectory);

    if (disableModelInvocation && !disallowCodexImplicitInvocation) {
      failures.push(
        `${INTERNAL_SKILL_PREFIX}${slug}: invocation policy mismatch (SKILL.md sets disable-model-invocation: true without agents/openai.yaml policy.allow_implicit_invocation: false)`
      );
    } else if (!disableModelInvocation && disallowCodexImplicitInvocation) {
      failures.push(
        `${INTERNAL_SKILL_PREFIX}${slug}: invocation policy mismatch (agents/openai.yaml sets policy.allow_implicit_invocation: false without SKILL.md disable-model-invocation: true)`
      );
    }
  }

  return failures;
}

async function checkSkillLinks(root: string) {
  const files = Object.keys(hashReleaseGuidance(root));

  const { flatSkillDirectories, flatTargets, importedReferenceSlugs, internalSkillSlugs, targets } =
    buildGuidanceIndex(files);

  const documents = await Promise.all(
    files
      .filter((file) => file.endsWith(".md"))
      .map(async (file) => ({
        file,
        source: await Bun.file(path.join(root, file)).text()
      }))
  );

  const failures: string[] = [];
  const referencedImportedSlugs = new Set<string>();

  for (const { file, source } of documents) {
    const flatFile = flatProjectionFilePaths(file, flatSkillDirectories)?.primary ?? null;

    for (const { destination, line, raw } of relativeMarkdownLinks(source)) {
      const target = path.relative(root, path.resolve(root, path.dirname(file), destination));

      if (!targets.has(target)) {
        failures.push(`${file}:${String(line)}: missing packaged link target: ${raw}`);
        continue;
      }

      if (flatFile !== null) {
        const flatTarget = path.posix
          .normalize(path.posix.join(path.posix.dirname(flatFile), destination))
          .replace(/\/+$/u, "");

        if (flatTarget.startsWith("..") || !flatTargets.has(flatTarget)) {
          failures.push(`${file}:${String(line)}: missing flat-projection link target: ${raw}`);
        }
      }

      const targetSlug = importedReferenceSlug(target);

      if (targetSlug && !file.startsWith(`${IMPORTED_REFERENCE_PREFIX}${targetSlug}/`)) {
        referencedImportedSlugs.add(targetSlug);
      }
    }
  }

  for (const slug of [...importedReferenceSlugs].toSorted((left, right) =>
    left.localeCompare(right)
  )) {
    if (!referencedImportedSlugs.has(slug)) {
      failures.push(
        `${IMPORTED_REFERENCE_PREFIX}${slug}: orphaned imported reference (no incoming link from packaged guidance)`
      );
    }
  }

  failures.push(...checkInvocationPolicyParity(root, internalSkillSlugs));

  return failures;
}

async function main() {
  const failures = await checkSkillLinks(path.resolve(import.meta.dirname, ".."));

  if (failures.length > 0) {
    process.stderr.write(`${failures.join("\n")}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(
      "Checks passed for packaged relative paths, imported reference usage, and internal skill invocation policies.\n"
    );
  }
}

if (import.meta.main) {
  void main();
}
