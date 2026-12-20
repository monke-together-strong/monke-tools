import { symlinkSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";
import { array as arraySchema, looseObject, string as stringSchema } from "zod";

import { createRepo, git, makeTempDir, read, write } from "./helpers.ts";

const generator = path.resolve(import.meta.dirname, "../scripts/generate-coderabbit-config.ts");
const preflight = path.resolve(import.meta.dirname, "../scripts/coderabbit-sync-preflight.ts");

function renderConfig(repoRoot: string, sourceCommit = "abc123") {
  const output = "generated/config.yaml";

  const result = Bun.spawnSync(
    [process.execPath, generator, "render", "--source-commit", sourceCommit, "--output", output],
    { cwd: repoRoot }
  );

  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }

  return {
    sources: result.stdout.toString().trimEnd().split("\n"),
    yaml: read(repoRoot, output)
  };
}

const BaselineConfigSchema = looseObject({
  reviews: looseObject({
    path_instructions: arraySchema(
      looseObject({
        instructions: stringSchema(),
        path: stringSchema()
      })
    )
  })
});

const CustomizedConfigSchema = looseObject({
  knowledge_base: looseObject({
    code_guidelines: looseObject({
      filePatterns: arraySchema(
        looseObject({
          applyTo: stringSchema(),
          files: stringSchema()
        })
      )
    })
  }),
  language: stringSchema(),
  reviews: looseObject({
    path_instructions: arraySchema(
      looseObject({
        instructions: stringSchema(),
        path: stringSchema()
      })
    ),
    profile: stringSchema()
  })
});

function makeCodeRabbitRepo(name: string) {
  const repoRoot = makeTempDir(name);
  write(repoRoot, "config/coderabbit/sources.yaml", "excerpts: []\n");
  write(repoRoot, "config/coderabbit/template.yaml", "reviews: {}\n");
  write(repoRoot, "skills/references/internal/CODING_STANDARDS.md", "# Team baseline\n");

  return repoRoot;
}

describe("CodeRabbit central configuration", () => {
  it("renders configured Markdown excerpts without source metadata", () => {
    const repoRoot = makeCodeRabbitRepo("coderabbit-config-excerpt");
    write(
      repoRoot,
      "config/coderabbit/sources.yaml",
      `excerpts:
  - source: skills/references/imported/code-review/MAIN.md
    anchor: the smell baseline below
    heading: Code-smell review baseline
    stopAtHeadingDepth: 3
`
    );
    write(
      repoRoot,
      "skills/references/imported/code-review/MAIN.md",
      `### 3. Identify the standards sources

Anything in the repo that documents how code should be written.

On top of whatever the repo documents, the Standards axis always carries the **smell baseline** below — it applies everywhere. Two rules bind it:

- **The repo overrides.** A documented repo standard always wins.
- **Always a judgement call.** Each smell is a labelled heuristic.

- **Mysterious Name** — rename unclear names.
- **Feature Envy** — move behavior to the data it envies.

### 4. Spawn both sub-agents in parallel

Do not include these sub-agent instructions.
`
    );

    const rendered = renderConfig(repoRoot);
    const [baseline] = BaselineConfigSchema.parse(parse(rendered.yaml)).reviews.path_instructions;

    expect(rendered.sources).toContain("skills/references/imported/code-review/MAIN.md");
    expect(baseline?.instructions).toContain("## Code-smell review baseline");
    expect(baseline?.instructions).toContain("**The repo overrides.**");
    expect(baseline?.instructions).toContain("**Always a judgement call.**");
    expect(baseline?.instructions).toContain("**Mysterious Name**");
    expect(baseline?.instructions).toContain("**Feature Envy**");
    expect(baseline?.instructions).not.toContain(
      "Anything in the repo that documents how code should be written"
    );
    expect(baseline?.instructions).not.toContain("Spawn both sub-agents");
    expect(baseline?.instructions).not.toContain("Source:");
    expect(baseline?.instructions).not.toContain("Excerpt anchor:");
  });

  it.each([
    ["missing", "No matching paragraph.\n", "matched 0"],
    [
      "ambiguous",
      "The **smell baseline** below is first.\n\nThe smell baseline below is second.\n",
      "matched 2"
    ]
  ])("fails clearly when a configured excerpt anchor is %s", (_, source, expected) => {
    const repoRoot = makeCodeRabbitRepo("coderabbit-config-excerpt-anchor");
    write(
      repoRoot,
      "config/coderabbit/sources.yaml",
      `excerpts:
  - source: skills/references/imported/code-review/MAIN.md
    anchor: the smell baseline below
    heading: Code-smell review baseline
    stopAtHeadingDepth: 3
`
    );
    write(repoRoot, "skills/references/imported/code-review/MAIN.md", source);

    expect(() => renderConfig(repoRoot)).toThrow(expected);
  });

  it.each([
    ["manifest", "excerpts: []\nunexpected: true\n"],
    [
      "excerpt",
      `excerpts:
  - source: skills/references/imported/code-review/MAIN.md
    anchor: the smell baseline below
    heading: Code-smell review baseline
    stopAtHeadingDepth: 3
    unexpected: true
`
    ]
  ])("rejects an unexpected %s field", (_, manifest) => {
    const repoRoot = makeCodeRabbitRepo("coderabbit-config-unexpected-manifest-field");
    write(repoRoot, "config/coderabbit/sources.yaml", manifest);

    expect(() => renderConfig(repoRoot)).toThrow("Unrecognized key");
  });

  it("renders recursively linked Team coding baseline documents with provenance", () => {
    const repoRoot = makeCodeRabbitRepo("coderabbit-config-recursive");
    write(
      repoRoot,
      "config/coderabbit/template.yaml",
      `inheritance: true
reviews:
  path_instructions: []
`
    );
    write(
      repoRoot,
      "skills/references/internal/CODING_STANDARDS.md",
      `# Team baseline

Follow the [shared rules][shared].
[External](https://example.com/rules.md)
![Diagram](../imported/missing.md)
[Section](#section)
[Text](../imported/missing.txt)

[shared]: ../imported/shared.md
[unused]: ../imported/missing.md
`
    );
    write(
      repoRoot,
      "skills/references/imported/shared.md",
      `# Shared rules

- Prefer narrow interfaces.
- Read the [naming rules](naming.md).
`
    );

    write(
      repoRoot,
      "skills/references/imported/naming.md",
      "Use names from the domain glossary.\nReturn to the [baseline](../internal/CODING_STANDARDS.md).\n"
    );

    const rendered = renderConfig(repoRoot, "0123456789abcdef0123456789abcdef01234567");

    expect(rendered.sources).toStrictEqual([
      "skills/references/internal/CODING_STANDARDS.md",
      "skills/references/imported/shared.md",
      "skills/references/imported/naming.md"
    ]);
    const parsed = BaselineConfigSchema.parse(parse(rendered.yaml));
    const [baseline] = parsed.reviews.path_instructions;
    expect(
      baseline?.instructions.startsWith(
        "This Team coding baseline is required for all reviews.\n\n" +
          "Repository AGENTS.md and CODING_STANDARDS.md may add stricter or more specific rules; the Team coding baseline takes precedence on conflicts."
      )
    ).toBe(true);
    expect(baseline?.instructions).toContain("# Team baseline");
    expect(baseline?.instructions).toContain(
      "Source: skills/references/imported/shared.md\n\n# Shared rules\n\n- Prefer narrow interfaces."
    );
    expect(baseline?.instructions).toContain(
      "Source: skills/references/imported/naming.md\n\nUse names from the domain glossary."
    );
    expect(baseline?.path).toBe("**/*");
    expect(rendered.yaml).toContain(
      "Generated from monke-together-strong/monke-tools@0123456789abcdef0123456789abcdef01234567"
    );
  });

  it("fails clearly when a linked local Markdown file is missing", () => {
    const repoRoot = makeCodeRabbitRepo("coderabbit-config-missing");
    write(
      repoRoot,
      "skills/references/internal/CODING_STANDARDS.md",
      "Read [missing](../imported/missing.md).\n"
    );

    expect(() => renderConfig(repoRoot)).toThrow(
      "Linked Markdown file does not exist: skills/references/imported/missing.md"
    );
  });

  it("rejects Markdown dependencies outside skills/references", () => {
    const repoRoot = makeCodeRabbitRepo("coderabbit-config-boundary");
    write(repoRoot, "outside.md", "Not an owned reference.\n");
    write(
      repoRoot,
      "skills/references/internal/CODING_STANDARDS.md",
      "Read [outside](../../../outside.md).\n"
    );

    expect(() => renderConfig(repoRoot)).toThrow(
      "Linked Markdown file is outside skills/references: outside.md"
    );
  });

  it("rejects symlinked Markdown dependencies that escape skills/references", () => {
    const repoRoot = makeCodeRabbitRepo("coderabbit-config-symlink-boundary");
    write(repoRoot, "outside.md", "Not an owned reference.\n");
    write(repoRoot, "skills/references/imported/.keep", "");
    write(
      repoRoot,
      "skills/references/internal/CODING_STANDARDS.md",
      "Read [outside](../imported/outside.md).\n"
    );
    symlinkSync(
      path.join(repoRoot, "outside.md"),
      path.join(repoRoot, "skills/references/imported/outside.md")
    );

    expect(() => renderConfig(repoRoot)).toThrow(
      "Linked Markdown file is outside skills/references: skills/references/imported/outside.md"
    );
  });

  it("rejects a hand-authored path instruction that collides with the generated path", () => {
    const repoRoot = makeCodeRabbitRepo("coderabbit-config-template-collision");
    write(
      repoRoot,
      "config/coderabbit/template.yaml",
      `reviews:
  path_instructions:
    - path: "**/*"
      instructions: Do something else.
`
    );

    expect(() => renderConfig(repoRoot)).toThrow(
      'Template reviews.path_instructions must not contain the generated path "**/*"'
    );
  });

  it("preserves hand-authored settings and narrower path instructions", () => {
    const repoRoot = makeCodeRabbitRepo("coderabbit-config-customization");
    write(
      repoRoot,
      "config/coderabbit/template.yaml",
      `language: en-US
knowledge_base:
  code_guidelines:
    filePatterns:
      - files: "**/CODING_STANDARDS.md"
        applyTo: "**/*"
reviews:
  profile: chill
  path_instructions:
    - path: "src/api/**"
      instructions: Keep API handlers thin.
`
    );

    const parsed = CustomizedConfigSchema.parse(parse(renderConfig(repoRoot).yaml));

    expect(parsed.language).toBe("en-US");
    expect(parsed.knowledge_base.code_guidelines.filePatterns).toStrictEqual([
      { applyTo: "**/*", files: "**/CODING_STANDARDS.md" }
    ]);
    expect(parsed.reviews.profile).toBe("chill");
    expect(parsed.reviews.path_instructions[1]).toStrictEqual({
      instructions: "Keep API handlers thin.",
      path: "src/api/**"
    });
  });

  it("accepts a 20,000-character generated instruction and rejects one more character", () => {
    const repoRoot = makeCodeRabbitRepo("coderabbit-config-size-limit");
    const document = "skills/references/internal/CODING_STANDARDS.md";
    const render = () => renderConfig(repoRoot);

    const instructions = () =>
      BaselineConfigSchema.parse(parse(render().yaml)).reviews.path_instructions[0]?.instructions ??
      "";

    write(repoRoot, document, "");
    const padding = "a".repeat(20_000 - instructions().length);
    write(repoRoot, document, padding);
    expect(instructions()).toHaveLength(20_000);
    write(repoRoot, document, `${padding}a`);
    expect(render).toThrow(
      "Generated text for reviews.path_instructions exceeds 20,000 characters"
    );
  });

  it("reports push relevance from the current graph and Git commit range", () => {
    const repoRoot = createRepo(makeTempDir("coderabbit-config-relevance-cli"), {
      "config/coderabbit/sources.yaml": "excerpts: []\n",
      "config/coderabbit/template.yaml": "reviews: {}\n",
      "skills/references/imported/shared.md": "# Shared\n",
      "skills/references/imported/unrelated.md": "# Unrelated\n",
      "skills/references/internal/CODING_STANDARDS.md": "Read [shared](../imported/shared.md).\n"
    });

    const beforeRelevant = git(repoRoot, ["rev-parse", "HEAD"]);
    write(repoRoot, "skills/references/imported/shared.md", "# Shared\n\nChanged.\n");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "change shared rules"]);
    const afterRelevant = git(repoRoot, ["rev-parse", "HEAD"]);

    function relevance(before: string, after: string) {
      const result = Bun.spawnSync(
        [
          process.execPath,
          "run",
          generator,
          "relevant",
          "--repo-root",
          repoRoot,
          "--before",
          before,
          "--after",
          after
        ],
        { cwd: import.meta.dirname }
      );

      expect(result.exitCode).toBe(0);

      return result.stdout.toString();
    }

    function preflightCandidate(before: string, after: string) {
      const result = Bun.spawnSync(
        ["node", preflight, "--repo-root", repoRoot, "--before", before, "--after", after],
        { cwd: import.meta.dirname }
      );

      expect(result.exitCode).toBe(0);

      return result.stdout.toString();
    }

    expect(preflightCandidate(beforeRelevant, afterRelevant)).toBe("true\n");
    expect(relevance(beforeRelevant, afterRelevant)).toBe("true\n");

    write(repoRoot, "skills/references/imported/unrelated.md", "# Unrelated\n\nChanged.\n");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "change unrelated rules"]);
    const afterIrrelevant = git(repoRoot, ["rev-parse", "HEAD"]);
    expect(preflightCandidate(afterRelevant, afterIrrelevant)).toBe("true\n");
    expect(relevance(afterRelevant, afterIrrelevant)).toBe("false\n");
    expect(relevance(beforeRelevant, afterIrrelevant)).toBe("true\n");

    write(repoRoot, "src/unrelated.ts", "export const unrelated = true;\n");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "change unrelated source"]);
    const afterSourceChange = git(repoRoot, ["rev-parse", "HEAD"]);
    expect(preflightCandidate(afterIrrelevant, afterSourceChange)).toBe("false\n");
    expect(relevance(afterIrrelevant, afterSourceChange)).toBe("false\n");

    write(repoRoot, "monke.yml", "skills: []\n");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "change locked guidance"]);
    const afterLock = git(repoRoot, ["rev-parse", "HEAD"]);
    expect(preflightCandidate(afterSourceChange, afterLock)).toBe("true\n");
    expect(relevance(afterSourceChange, afterLock)).toBe("true\n");
    expect(preflightCandidate("0".repeat(beforeRelevant.length), afterSourceChange)).toBe("true\n");
    expect(preflightCandidate("f".repeat(beforeRelevant.length), afterSourceChange)).toBe("true\n");
    expect(relevance("0".repeat(beforeRelevant.length), afterSourceChange)).toBe("true\n");
    expect(relevance("f".repeat(beforeRelevant.length), afterSourceChange)).toBe("true\n");
  });
});
