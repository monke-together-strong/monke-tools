import { cpSync, mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { BUNDLED_GUIDANCE_FOLDERS } from "../src/release-guidance.ts";
import { makeTempDir, write } from "./helpers.ts";

function guidanceFixture() {
  const root = makeTempDir("skill-links");

  for (const folder of BUNDLED_GUIDANCE_FOLDERS) {
    mkdirSync(path.join(root, "skills", folder), { recursive: true });
  }

  write(root, "instructions/GLOBAL.md", "Global instructions.\n");

  cpSync(new URL("../scripts", import.meta.url), path.join(root, "scripts"), { recursive: true });

  for (const directory of ["src", "node_modules"]) {
    symlinkSync(
      path.resolve(import.meta.dirname, "..", directory),
      path.join(root, directory),
      "dir"
    );
  }

  return root;
}

function checkLinks(root: string) {
  const result = Bun.spawnSync([process.execPath, "scripts/check-skill-links.ts"], { cwd: root });

  return {
    diagnostics: result.stderr.toString().trimEnd().split("\n").filter(Boolean),
    exitCode: result.exitCode
  };
}

describe("Packaged skill links", () => {
  it("rejects checkout-only links even when their document and heading exist", () => {
    const root = guidanceFixture();
    write(root, "docs/reference/session-lifecycle.md", "# Ownership and execution\n");
    write(
      root,
      "skills/internal/core/SKILL.md",
      "[Recovery](../../../docs/reference/session-lifecycle.md#ownership-and-execution)\n"
    );

    expect(checkLinks(root)).toStrictEqual({
      diagnostics: [
        "skills/internal/core/SKILL.md:1: missing packaged link target: ../../../docs/reference/session-lifecycle.md#ownership-and-execution"
      ],
      exitCode: 1
    });
  });

  it("checks support documents, imported guidance, images, and reference-style links", () => {
    const root = guidanceFixture();
    write(root, "skills/internal/core/references/details.md", "![Diagram](missing.png)\n");
    write(
      root,
      "skills/references/internal/shared.md",
      "[Further reading][next]\n\n[next]: absent.md\n"
    );
    write(root, "skills/imported/example/SKILL.md", "[Support](missing.md)\n");

    expect(checkLinks(root)).toStrictEqual({
      diagnostics: [
        "skills/imported/example/SKILL.md:1: missing packaged link target: missing.md",
        "skills/internal/core/references/details.md:1: missing packaged link target: missing.png",
        "skills/references/internal/shared.md:3: missing packaged link target: absent.md"
      ],
      exitCode: 1
    });
  });

  it("resolves shared references and encoded paths while ignoring example code and nonrelative links", () => {
    const root = guidanceFixture();
    write(root, "skills/references/internal/Shared reference.md", "# Recovery\n");
    write(root, "skills/internal/core/100%.md", "Percent filename.\n");
    write(
      root,
      "skills/internal/core/SKILL.md",
      [
        '[Shared](../../references/internal/Shared%20reference.md#recovery "Recovery")',
        "[Missing](missing%20guide.md)",
        "[Directory](../../references/internal/)",
        "[Percent](100%.md)",
        "[Heading](#heading)",
        "[Web](https://example.com/missing) [Mail](mailto:example@example.com)",
        "[Local example](/path/to/file.md)",
        "`[Inline example](missing.md)`",
        "```md\n[Fenced example](missing.md)\n```",
        "    [Indented example](missing.md)",
        "<!-- [Comment](missing.md) -->"
      ].join("\n\n")
    );

    expect(checkLinks(root)).toStrictEqual({
      diagnostics: [
        "skills/internal/core/SKILL.md:3: missing packaged link target: missing%20guide.md"
      ],
      exitCode: 1
    });
    write(root, "skills/internal/core/missing guide.md", "Now packaged.\n");
    expect(checkLinks(root)).toStrictEqual({ diagnostics: [], exitCode: 0 });
  });

  it("rejects shared links into Codex-only skills and non-skill sibling directories that break flat projections", () => {
    const root = guidanceFixture();
    write(root, "skills/codex/codex-only/SKILL.md", "Codex only.\n");
    write(root, "skills/internal/shared/guide.md", "Not a skill directory.\n");
    write(
      root,
      "skills/internal/core/SKILL.md",
      [
        "[Codex](../../codex/codex-only/SKILL.md)",
        "[Broken sibling](../shared/guide.md)",
        "[Valid supporting](../../internal/shared/guide.md)"
      ].join("\n")
    );

    expect(checkLinks(root)).toStrictEqual({
      diagnostics: [
        "skills/internal/core/SKILL.md:1: missing flat-projection link target: ../../codex/codex-only/SKILL.md",
        "skills/internal/core/SKILL.md:2: missing flat-projection link target: ../shared/guide.md"
      ],
      exitCode: 1
    });
  });

  it("rejects orphaned imported references while accepting cross-reference links", () => {
    const root = guidanceFixture();
    write(root, "skills/references/imported/unused/MAIN.md", "[Self](details.md)\n");
    write(root, "skills/references/imported/unused/details.md", "Self details.\n");
    write(root, "skills/references/imported/used/MAIN.md", "Used reference.\n");
    write(
      root,
      "skills/references/internal/CODING_STANDARDS.md",
      "[Used](../imported/used/MAIN.md)\n"
    );

    expect(checkLinks(root)).toStrictEqual({
      diagnostics: [
        "skills/references/imported/unused: orphaned imported reference (no incoming link from packaged guidance)"
      ],
      exitCode: 1
    });

    write(
      root,
      "skills/internal/caller/SKILL.md",
      "[Now used](../../references/imported/unused/MAIN.md)\n"
    );
    expect(checkLinks(root)).toStrictEqual({ diagnostics: [], exitCode: 0 });
  });

  it("rejects invocation policy mismatches between SKILL.md and agents/openai.yaml", () => {
    const root = guidanceFixture();
    write(
      root,
      "skills/internal/claude-only-disabled/SKILL.md",
      "---\nname: claude-only-disabled\ndisable-model-invocation: true\n---\nBody.\n"
    );
    write(
      root,
      "skills/internal/claude-only-disabled/agents/openai.yml",
      "policy:\n  allow_implicit_invocation: false\n"
    );
    write(
      root,
      "skills/internal/codex-only-disabled/SKILL.md",
      "---\nname: codex-only-disabled\n---\nBody.\n"
    );
    write(
      root,
      "skills/internal/codex-only-disabled/agents/openai.yaml",
      "policy:\n  allow_implicit_invocation: false\n"
    );
    write(
      root,
      "skills/internal/synced/SKILL.md",
      "---\nname: synced\ndisable-model-invocation: true\n---\nBody.\n"
    );
    write(
      root,
      "skills/internal/synced/agents/openai.yaml",
      "policy:\n  allow_implicit_invocation: false\n"
    );

    expect(checkLinks(root)).toStrictEqual({
      diagnostics: [
        "skills/internal/claude-only-disabled: invocation policy mismatch (SKILL.md sets disable-model-invocation: true without agents/openai.yaml policy.allow_implicit_invocation: false)",
        "skills/internal/codex-only-disabled: invocation policy mismatch (agents/openai.yaml sets policy.allow_implicit_invocation: false without SKILL.md disable-model-invocation: true)"
      ],
      exitCode: 1
    });
  });
});
