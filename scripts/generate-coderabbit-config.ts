#!/usr/bin/env bun

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

import { Command } from "@commander-js/extra-typings";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toString as markdownToString } from "mdast-util-to-string";
import { visit } from "unist-util-visit";
import { parse, stringify } from "yaml";
import {
  array as arraySchema,
  looseObject,
  number as numberSchema,
  object,
  strictObject,
  string as stringSchema
} from "zod";
import type { output } from "zod";

import { configureCliParser, reportCliFailure } from "../src/cli-errors.ts";
import { errorMessage, MonkeError, ThrownValueSchema } from "../src/errors.ts";

const SOURCE_ROOT = path.join("skills", "references");
const ROOT_DOCUMENT = path.join(SOURCE_ROOT, "internal", "CODING_STANDARDS.md");
const SOURCES_PATH = path.join("config", "coderabbit", "sources.yaml");
const TEMPLATE_PATH = path.join("config", "coderabbit", "template.yaml");
const MAX_INSTRUCTION_CHARACTERS = 20_000;

const CODE_RABBIT_SYNC_INPUTS = new Set([
  ".github/workflows/sync-coderabbit.yaml",
  "bun.lock",
  "config/coderabbit/sources.yaml",
  "config/coderabbit/template.yaml",
  "package.json",
  "monke.yml",
  "scripts/skill-lock.ts",
  "scripts/skill-import-recipes.ts",
  "scripts/skills-cli.ts",
  "scripts/import-guidance.ts",
  "scripts/generate-coderabbit-config.ts"
]);

const RenderOptionsSchema = object({
  repoRoot: stringSchema(),
  sourceCommit: stringSchema()
});

const RelevanceOptionsSchema = object({
  changedPaths: arraySchema(stringSchema()),
  sources: arraySchema(stringSchema())
});

const CodeRabbitTemplateSchema = looseObject({
  reviews: looseObject({
    path_instructions: arraySchema(
      looseObject({
        instructions: stringSchema(),
        path: stringSchema()
      })
    ).optional()
  }).optional()
});

const SourceManifestSchema = strictObject({
  excerpts: arraySchema(
    strictObject({
      anchor: stringSchema().min(1),
      heading: stringSchema().min(1),
      source: stringSchema().min(1),
      stopAtHeadingDepth: numberSchema().int().min(1).max(6)
    })
  )
});

function isCodeRabbitSyncRelevant(options: output<typeof RelevanceOptionsSchema>) {
  const sources = new Set(options.sources);

  return options.changedPaths.some(
    (changedPath) => CODE_RABBIT_SYNC_INPUTS.has(changedPath) || sources.has(changedPath)
  );
}

function listChangedPaths(repoRoot: string, before: string, after: string) {
  let hasBeforeCommit = false;

  if (!/^0+$/u.test(before)) {
    try {
      hasBeforeCommit =
        Bun.spawnSync({
          cmd: ["git", "cat-file", "-e", `${before}^{commit}`],
          cwd: repoRoot,
          stderr: "ignore",
          stdout: "ignore"
        }).exitCode === 0;
    } catch {
      hasBeforeCommit = false;
    }
  }

  const args = hasBeforeCommit
    ? ["diff", "--name-only", "--no-renames", "-z", before, after, "--"]
    : ["ls-tree", "-r", "-z", "--name-only", after];

  let result: Bun.ReadableSyncSubprocess;

  try {
    result = Bun.spawnSync({
      cmd: ["git", ...args],
      cwd: repoRoot,
      stderr: "pipe",
      stdout: "pipe"
    });
  } catch (cause) {
    throw new MonkeError(
      `Could not inspect changed paths: ${errorMessage(ThrownValueSchema.parse(cause))}`,
      {
        cause
      }
    );
  }

  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();

  if (result.exitCode !== 0) {
    throw new MonkeError(`Could not inspect changed paths: ${(stderr || stdout).trim()}`);
  }

  return stdout.split("\0").filter(Boolean);
}

function renderCodeRabbitConfig(options: output<typeof RenderOptionsSchema>) {
  const documents = [
    ...readLinkedDocuments(options.repoRoot),
    ...readConfiguredExcerpts(options.repoRoot)
  ];

  const templatePath = path.join(options.repoRoot, TEMPLATE_PATH);
  const template = CodeRabbitTemplateSchema.parse(parse(readFileSync(templatePath, "utf-8")));

  const instructions = [
    "This Team coding baseline is required for all reviews.",
    "Repository AGENTS.md and CODING_STANDARDS.md may add stricter or more specific rules; the Team coding baseline takes precedence on conflicts.",
    ...documents.map((document, index) =>
      index === 0 || !document.showSource
        ? document.contents
        : `Source: ${document.source}\n\n${document.contents}`
    )
  ].join("\n\n");

  if (instructions.length > MAX_INSTRUCTION_CHARACTERS) {
    throw new MonkeError(
      "Generated text for reviews.path_instructions exceeds 20,000 characters. Shorten the included guidance and render the config again."
    );
  }

  template.reviews ??= {};
  template.reviews.path_instructions ??= [];

  if (template.reviews.path_instructions.some((instruction) => instruction.path === "**/*")) {
    throw new MonkeError(
      'Template reviews.path_instructions must not contain the generated path "**/*". Remove that entry and render the config again.'
    );
  }

  template.reviews.path_instructions.unshift({
    instructions,
    path: "**/*"
  });

  const generated = stringify(template, { lineWidth: 0 });

  return {
    sources: [...new Set(documents.map((document) => document.source))],
    yaml: `# Generated from monke-together-strong/monke-tools@${options.sourceCommit}. Do not edit.\n${generated}`
  };
}

function readLinkedDocuments(repoRoot: string) {
  const sourceRoot = realpathSync.native(path.join(repoRoot, SOURCE_ROOT));
  const documents = new Map<string, ReturnType<typeof createSourceDocument>>();

  const readDocument = (relativePath: string) => {
    const { absolutePath, contents, source } = readOwnedMarkdown(
      repoRoot,
      sourceRoot,
      relativePath,
      "Linked"
    );

    if (documents.has(absolutePath)) {
      return;
    }

    documents.set(absolutePath, createSourceDocument(contents, source, true));

    const tree = fromMarkdown(contents);
    const definitions = new Map<string, string>();
    visit(tree, "definition", (node) => {
      definitions.set(node.identifier, node.url);
    });

    const readLinkedDocument = (url: string) => {
      if (!isTraversableMarkdownLink(url)) {
        return;
      }

      const linkedPath = url.split(/[?#]/u, 1)[0] ?? url;
      readDocument(path.join(path.dirname(relativePath), decodeURIComponent(linkedPath)));
    };

    visit(tree, (node) => {
      if (node.type === "link") {
        readLinkedDocument(node.url);

        return;
      }

      if (node.type === "linkReference") {
        const url = definitions.get(node.identifier);

        if (url) {
          readLinkedDocument(url);
        }
      }
    });
  };

  readDocument(ROOT_DOCUMENT);

  return [...documents.values()];
}

function readConfiguredExcerpts(repoRoot: string) {
  const sourceRoot = realpathSync.native(path.join(repoRoot, SOURCE_ROOT));
  const manifestPath = path.join(repoRoot, SOURCES_PATH);
  const manifest = SourceManifestSchema.parse(parse(readFileSync(manifestPath, "utf-8")));

  return manifest.excerpts.map((excerpt) => {
    const { contents, source } = readOwnedMarkdown(
      repoRoot,
      sourceRoot,
      excerpt.source,
      "Configured excerpt"
    );

    const tree = fromMarkdown(contents);
    const normalizedAnchor = normalizeSemanticText(excerpt.anchor);

    const matches = tree.children
      .map((node, index) => ({ index, node }))
      .filter(
        ({ node }) =>
          node.type === "paragraph" &&
          normalizeSemanticText(markdownToString(node)).includes(normalizedAnchor)
      );

    if (matches.length !== 1) {
      throw new MonkeError(
        `Configured excerpt anchor must match exactly one paragraph in ${excerpt.source}: ${JSON.stringify(excerpt.anchor)} (matched ${matches.length})`
      );
    }

    const [match] = matches;

    if (!match) {
      throw new MonkeError(`Configured excerpt anchor was not found in ${excerpt.source}`);
    }

    const endIndex = tree.children.findIndex(
      (node, index) =>
        index > match.index && node.type === "heading" && node.depth <= excerpt.stopAtHeadingDepth
    );

    const excerptNodes = tree.children.slice(match.index, endIndex === -1 ? undefined : endIndex);
    const [firstNode] = excerptNodes;
    const lastNode = excerptNodes.at(-1);
    const startOffset = firstNode?.position?.start.offset;
    const endOffset = lastNode?.position?.end.offset;

    if (startOffset === undefined || endOffset === undefined) {
      throw new MonkeError(`Could not locate configured excerpt in ${excerpt.source}`);
    }

    return createSourceDocument(
      `## ${excerpt.heading}\n\n${contents.slice(startOffset, endOffset).trim()}`,
      source,
      false
    );
  });
}

function readOwnedMarkdown(
  repoRoot: string,
  sourceRoot: string,
  relativePath: string,
  description: string
) {
  const candidatePath = path.resolve(repoRoot, relativePath);
  const normalizedSource = toRepoPath(repoRoot, candidatePath);

  if (!existsSync(candidatePath)) {
    throw new MonkeError(`${description} Markdown file does not exist: ${normalizedSource}`);
  }

  const absolutePath = realpathSync.native(candidatePath);

  if (absolutePath !== sourceRoot && !absolutePath.startsWith(`${sourceRoot}${path.sep}`)) {
    throw new MonkeError(`${description} Markdown file is outside ${SOURCE_ROOT}: ${relativePath}`);
  }

  return {
    absolutePath,
    contents: readFileSync(absolutePath, "utf-8").trimEnd(),
    source: toRepoPath(repoRoot, absolutePath)
  };
}

function normalizeSemanticText(value: string) {
  return value.replaceAll(/\s+/gu, " ").trim().toLowerCase();
}

function createSourceDocument(contents: string, source: string, showSource: boolean) {
  return { contents, showSource, source };
}

function toRepoPath(repoRoot: string, absolutePath: string) {
  return path.relative(repoRoot, absolutePath).split(path.sep).join("/");
}

function isTraversableMarkdownLink(url: string) {
  if (url.startsWith("#") || url.startsWith("/") || url.startsWith("//")) {
    return false;
  }

  if (/^[a-z][a-z\d+.-]*:/iu.test(url)) {
    return false;
  }

  const pathname = url.split(/[?#]/u, 1)[0] ?? "";

  return pathname.toLowerCase().endsWith(".md");
}

async function runCodeRabbitConfigGenerator() {
  const program = new Command()
    .name("generate-coderabbit-config")
    .description(
      "Generate the organization CodeRabbit configuration or check whether it needs an update"
    );

  program
    .command("render")
    .description("Write the YAML configuration and print its source paths")
    .requiredOption("--output <path>", "Generated YAML destination")
    .requiredOption("--source-commit <sha>", "monke-tools source commit")
    .option("--repo-root <path>", "monke-tools checkout", process.cwd())
    .action((options) => {
      const rendered = renderCodeRabbitConfig({
        repoRoot: options.repoRoot,
        sourceCommit: options.sourceCommit
      });

      mkdirSync(path.dirname(options.output), { recursive: true });
      writeFileSync(options.output, rendered.yaml, "utf-8");
      process.stdout.write(`${rendered.sources.join("\n")}\n`);
    });

  program
    .command("relevant")
    .description("Print true if the push affects CodeRabbit configuration, otherwise false")
    .requiredOption("--before <sha>", "commit before the push")
    .requiredOption("--after <sha>", "commit after the push")
    .option("--repo-root <path>", "monke-tools checkout", process.cwd())
    .action((options) => {
      const rendered = renderCodeRabbitConfig({
        repoRoot: options.repoRoot,
        sourceCommit: options.after
      });

      const changedPaths = listChangedPaths(options.repoRoot, options.before, options.after);

      const relevant = isCodeRabbitSyncRelevant({
        changedPaths,
        sources: rendered.sources
      });

      process.stdout.write(`${String(relevant)}\n`);
    });

  configureCliParser(program);
  await program.parseAsync(process.argv.slice(2), { from: "user" });
}

if (import.meta.main) {
  try {
    await runCodeRabbitConfigGenerator();
  } catch (cause) {
    reportCliFailure(ThrownValueSchema.parse(cause));
  }
}
