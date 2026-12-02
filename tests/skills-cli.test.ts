import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync
} from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";

import { readImportRecipeStore } from "../scripts/skill-import-recipes.ts";
import { saveGlobalMonkeConfig, loadGlobalMonkeConfig } from "../src/global-config.ts";
import { runCliAsync } from "../src/index.ts";
import type { MultiSelectPrompt } from "../src/types.ts";
import { makeTempDir, write, writeGlobalInstructionsSource } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

function managedInstructions(body: string) {
  return `<!-- monke-rules:start -->

${body}<!-- monke-rules:end -->
`;
}

function writeSkillSource(sourceCheckout: string, body = "Team baseline.\n") {
  write(
    sourceCheckout,
    "skills/internal/monke-tools-core/SKILL.md",
    "---\nname: monke-tools-core\n---\n"
  );
  writeGlobalInstructionsSource(sourceCheckout, body);
}

function skillsEnvironment(osHome: string, monkeHome: string) {
  return {
    CLAUDE_CONFIG_DIR: path.join(osHome, ".claude"),
    CODEX_HOME: path.join(osHome, ".codex"),
    HOME: osHome,
    MONKE_HOME: monkeHome
  };
}

function selectActiveLocalInstall(monkeHome: string, sourceCheckout: string) {
  const installId = "local-fixture";
  write(
    monkeHome,
    `installs/${installId}/install-manifest.json`,
    `${JSON.stringify(
      {
        createdAt: "2026-08-20T12:34:56.000Z",
        createdBy: "bun run install:local",
        installId,
        installKind: "local",
        minimumCodiffVersion: "1.9.0",
        platform: "darwin-arm64",
        schemaVersion: 1,
        sourceCheckout,
        sourceCommit: "0123456789abcdef0123456789abcdef01234567",
        sourceDirty: false,
        toolBuildIdentity: "local+0123456"
      },
      null,
      2
    )}\n`
  );
  symlinkSync(path.join("installs", installId), path.join(monkeHome, "current"), "dir");
}

function selectActiveReleaseInstall(monkeHome: string) {
  const installId = "release-1.2.3-linux-x64";
  write(
    monkeHome,
    `installs/${installId}/install-manifest.json`,
    `${JSON.stringify({
      artifactDigest: "0".repeat(64),
      artifactName: "monke-tools-v1.2.3-linux-x64.tar.gz",
      createdAt: "2026-08-20T12:34:56.000Z",
      guidanceHashes: {},
      installKind: "release",
      minimumCodiffVersion: "1.9.0",
      platform: "linux-x64",
      releaseTag: "monke-tools-v1.2.3",
      releaseVersion: "1.2.3",
      schemaVersion: 1,
      sourceCommit: "0123456789abcdef0123456789abcdef01234567",
      toolBuildIdentity: "1.2.3"
    })}\n`
  );
  symlinkSync(path.join("installs", installId), path.join(monkeHome, "current"), "dir");
}

describe("skills CLI", () => {
  it("carries local sources and invocation policy into the new projection on target reconfiguration", async () => {
    const sandbox = makeTempDir("skills-configure-local-sources");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const source = path.join(sandbox, "private-skills");
    selectActiveReleaseInstall(monkeHome);
    writeSkillSource(path.join(monkeHome, "installs", "release-1.2.3-linux-x64"));
    write(
      source,
      "typography/SKILL.md",
      "---\nname: typography\ndescription: Typography.\n---\nInstructions.\n"
    );
    saveGlobalMonkeConfig(monkeHome, {
      diffAdapter: "ms",
      skillInstallPreference: { targets: [{ kind: "codex" }] },
      version: 1
    });

    const runtime = createTestRuntime({
      cwd: sandbox,
      env: skillsEnvironment(osHome, monkeHome),
      multiSelectValues: [["claude"]],
      onStderr() {},
      onStdout() {}
    });

    await runCliAsync(["skills", "add", source], runtime);
    await runCliAsync(
      ["skills", "policy", "private-skills", "--model-invocation", "deny"],
      runtime
    );
    const codexSkill = path.join(osHome, ".codex", "skills", "monke-tools/imported/typography");
    expect(existsSync(codexSkill)).toBeTruthy();
    await runCliAsync(["skills", "configure"], runtime);

    expect(existsSync(codexSkill)).toBeFalsy();
    const claudeSkill = path.join(osHome, ".claude", "skills", "typography");
    expect(realpathSync(claudeSkill)).toBe(path.join(source, "typography"));
    const installed = readFileSync(path.join(claudeSkill, "SKILL.md"), "utf-8");
    expect(parse(installed.split("---")[1] ?? "")).toMatchObject({
      "disable-model-invocation": true
    });
    expect(loadGlobalMonkeConfig(monkeHome)).toMatchObject({
      diffAdapter: "ms",
      skillInstallPreference: { targets: [{ kind: "claude" }] }
    });
    expect(readImportRecipeStore(path.join(monkeHome, "skill-registry")).recipes).toMatchObject([
      {
        disableModelInvocation: true,
        localSource: { skillSourceFolder: source },
        name: "private-skills"
      }
    ]);
  });

  it("rejects an Active Release install during mt skills local-install", async () => {
    const sandbox = makeTempDir("skills-local-install-release");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout);
    selectActiveReleaseInstall(monkeHome);

    await expect(
      runCliAsync(
        ["skills", "local-install", sourceCheckout, "--targets", "codex"],
        createTestRuntime({
          cwd: sandbox,
          env: skillsEnvironment(osHome, monkeHome),
          onStderr() {},
          onStdout() {}
        })
      )
    ).rejects.toThrow("requires an Active Local tool install");
    expect(existsSync(path.join(osHome, ".codex", "skills", "monke-tools"))).toBeFalsy();
  });

  it("rejects a checkout other than the Active Local checkout during mt skills local-install", async () => {
    const sandbox = makeTempDir("skills-local-install-checkout-mismatch");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const activeCheckout = path.join(sandbox, "active-source");
    const requestedCheckout = path.join(sandbox, "requested-source");
    writeSkillSource(requestedCheckout);
    selectActiveLocalInstall(monkeHome, activeCheckout);

    await expect(
      runCliAsync(
        ["skills", "local-install", requestedCheckout, "--targets", "codex"],
        createTestRuntime({
          cwd: sandbox,
          env: skillsEnvironment(osHome, monkeHome),
          onStderr() {},
          onStdout() {}
        })
      )
    ).rejects.toThrow("does not match the Installed source checkout");
  });

  it("keeps failed deselected-target cleanup repairable with mt skills configure", async () => {
    const sandbox = makeTempDir("skills-local-install-cleanup-repair");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    const flatManifest = path.join(osHome, ".claude", "skills", ".monke-tools-flat-skills.json");
    writeSkillSource(sourceCheckout);
    selectActiveLocalInstall(monkeHome, sourceCheckout);
    saveGlobalMonkeConfig(monkeHome, {
      skillInstallPreference: { targets: [{ kind: "claude" }] },
      version: 1
    });
    write(path.dirname(flatManifest), path.basename(flatManifest), "{}\n");

    await expect(
      runCliAsync(
        ["skills", "local-install", sourceCheckout, "--targets", "codex"],
        createTestRuntime({
          cwd: sandbox,
          env: skillsEnvironment(osHome, monkeHome),
          onStderr() {},
          onStdout() {}
        })
      )
    ).rejects.toThrow("Failed to reconcile 1 Skill install target");
    const namespace = path.join(osHome, ".codex", "skills", "monke-tools");
    expect(lstatSync(namespace).isDirectory()).toBeTruthy();
    expect(readFileSync(path.join(namespace, "internal/monke-tools-core/SKILL.md"), "utf-8")).toBe(
      "---\nname: monke-tools-core\n---\n"
    );
    expect(loadGlobalMonkeConfig(monkeHome).skillInstallPreference).toStrictEqual({
      targets: [{ kind: "claude" }]
    });

    write(
      path.dirname(flatManifest),
      path.basename(flatManifest),
      `${JSON.stringify({
        links: [],
        managedBy: "monke-tools",
        supportingLinks: [],
        version: 1
      })}\n`
    );
    await runCliAsync(
      ["skills", "configure"],
      createTestRuntime({
        cwd: sandbox,
        env: skillsEnvironment(osHome, monkeHome),
        multiSelectValues: [["codex"]],
        onStderr() {},
        onStdout() {}
      })
    );
    expect(loadGlobalMonkeConfig(monkeHome).skillInstallPreference).toStrictEqual({
      targets: [{ kind: "codex" }]
    });
    expect(existsSync(flatManifest)).toBeFalsy();
  });

  it("installs shared Global agent instructions for Codex, Claude, and Antigravity during mt skills local-install", async () => {
    const sandbox = makeTempDir("skills-local-install-instructions");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout);
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    await runCliAsync(
      [
        "skills",
        "local-install",
        sourceCheckout,
        "--targets",
        "codex",
        "claude",
        "antigravity",
        "cursor"
      ],
      createTestRuntime({
        cwd: sandbox,
        env: skillsEnvironment(osHome, monkeHome),
        onStderr() {},
        onStdout() {}
      })
    );

    const expected = managedInstructions("Team baseline.\n");
    expect(readFileSync(path.join(osHome, ".codex", "AGENTS.md"), "utf-8")).toBe(expected);
    expect(readFileSync(path.join(osHome, ".claude", "CLAUDE.md"), "utf-8")).toBe(expected);
    expect(readFileSync(path.join(osHome, ".gemini", "GEMINI.md"), "utf-8")).toBe(expected);
    expect(existsSync(path.join(osHome, ".cursor", "AGENTS.md"))).toBeFalsy();
  });

  it("installs Global agent instructions for a Claude-only selection during mt skills local-install", async () => {
    const sandbox = makeTempDir("skills-local-install-instructions-claude-only");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout);
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    await runCliAsync(
      ["skills", "local-install", sourceCheckout, "--targets", "claude"],
      createTestRuntime({
        cwd: sandbox,
        env: skillsEnvironment(osHome, monkeHome),
        onStderr() {},
        onStdout() {}
      })
    );

    expect(readFileSync(path.join(osHome, ".claude", "CLAUDE.md"), "utf-8")).toContain(
      "Team baseline."
    );
    expect(existsSync(path.join(osHome, ".codex", "AGENTS.md"))).toBeFalsy();
  });

  it("leaves instructions untouched for a Custom-only selection during mt skills configure", async () => {
    const sandbox = makeTempDir("skills-configure-instructions-skills-only");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    write(
      sourceCheckout,
      "skills/internal/monke-tools-core/SKILL.md",
      "---\nname: monke-tools-core\n---\n"
    );
    write(osHome, ".codex/AGENTS.md", "Personal Codex guidance.\n");
    write(osHome, ".claude/CLAUDE.md", "Personal Claude guidance.\n");
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    await runCliAsync(
      ["skills", "configure"],
      createTestRuntime({
        cwd: sandbox,
        env: skillsEnvironment(osHome, monkeHome),
        multiSelectValues: [["custom"]],
        onStderr() {},
        onStdout() {},
        stdinText: "~/custom-skills\n"
      })
    );

    expect(readFileSync(path.join(osHome, ".codex", "AGENTS.md"), "utf-8")).toBe(
      "Personal Codex guidance.\n"
    );
    expect(readFileSync(path.join(osHome, ".claude", "CLAUDE.md"), "utf-8")).toBe(
      "Personal Claude guidance.\n"
    );
  });

  it("leaves instructions untouched for a Cursor-only selection during mt skills local-install", async () => {
    const sandbox = makeTempDir("skills-local-install-instructions-cursor-only");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    write(
      sourceCheckout,
      "skills/internal/monke-tools-core/SKILL.md",
      "---\nname: monke-tools-core\n---\n"
    );
    write(osHome, ".codex/AGENTS.md", "Personal Codex guidance.\n");
    write(osHome, ".claude/CLAUDE.md", "Personal Claude guidance.\n");
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    await runCliAsync(
      ["skills", "local-install", sourceCheckout, "--targets", "cursor"],
      createTestRuntime({
        cwd: sandbox,
        env: skillsEnvironment(osHome, monkeHome),
        onStderr() {},
        onStdout() {}
      })
    );

    expect(readFileSync(path.join(osHome, ".codex", "AGENTS.md"), "utf-8")).toBe(
      "Personal Codex guidance.\n"
    );
    expect(readFileSync(path.join(osHome, ".claude", "CLAUDE.md"), "utf-8")).toBe(
      "Personal Claude guidance.\n"
    );
  });

  it("preserves user guidance while mt skills local-install refreshes its Managed instruction section", async () => {
    const sandbox = makeTempDir("skills-local-install-instructions-refresh");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout, "First team baseline.\n");
    write(osHome, ".codex/AGENTS.md", "Personal Codex guidance.\n");
    write(osHome, ".claude/CLAUDE.md", "Personal Claude guidance.\n");
    write(osHome, ".gemini/GEMINI.md", "Personal Antigravity guidance.\n");
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    const runtime = createTestRuntime({
      cwd: sandbox,
      env: skillsEnvironment(osHome, monkeHome),
      onStderr() {},
      onStdout() {}
    });

    await runCliAsync(
      ["skills", "local-install", sourceCheckout, "--targets", "codex", "claude", "antigravity"],
      runtime
    );
    writeGlobalInstructionsSource(sourceCheckout, "Updated team baseline.\n");

    await runCliAsync(["skills", "local-install", sourceCheckout], runtime);

    const managed = managedInstructions("Updated team baseline.\n");
    expect(readFileSync(path.join(osHome, ".codex", "AGENTS.md"), "utf-8")).toBe(
      `Personal Codex guidance.\n${managed}`
    );
    expect(readFileSync(path.join(osHome, ".claude", "CLAUDE.md"), "utf-8")).toBe(
      `Personal Claude guidance.\n${managed}`
    );
    expect(readFileSync(path.join(osHome, ".gemini", "GEMINI.md"), "utf-8")).toBe(
      `Personal Antigravity guidance.\n${managed}`
    );
  });

  it.each(["refresh", "remove"] as const)(
    "consumes a CRLF boundary after Managed instructions during mt skills local-install %s",
    async (operation) => {
      const sandbox = makeTempDir(`skills-local-install-instructions-crlf-${operation}`);
      const monkeHome = path.join(sandbox, "monke-home");
      const osHome = path.join(sandbox, "home");
      const sourceCheckout = path.join(sandbox, "source");
      writeSkillSource(sourceCheckout, "Updated team baseline.\n");
      write(
        osHome,
        ".codex/AGENTS.md",
        "Personal guidance.\n<!-- monke-rules:start -->\r\n\r\nOld team baseline.\r\n<!-- monke-rules:end -->\r\nFollowing guidance.\n"
      );
      saveGlobalMonkeConfig(monkeHome, {
        skillInstallPreference: { targets: [{ kind: "codex" }] },
        version: 1
      });
      selectActiveLocalInstall(monkeHome, sourceCheckout);

      await runCliAsync(
        [
          "skills",
          "local-install",
          sourceCheckout,
          "--targets",
          operation === "refresh" ? "codex" : "cursor"
        ],
        createTestRuntime({
          cwd: sandbox,
          env: skillsEnvironment(osHome, monkeHome),
          onStderr() {},
          onStdout() {}
        })
      );

      const expected =
        operation === "refresh"
          ? `Personal guidance.\n${managedInstructions("Updated team baseline.\n")}Following guidance.\n`
          : "Personal guidance.\nFollowing guidance.\n";

      expect(readFileSync(path.join(osHome, ".codex", "AGENTS.md"), "utf-8")).toBe(expected);
    }
  );

  it("adopts only a whole-file Codex instructions match during mt skills local-install", async () => {
    const sandbox = makeTempDir("skills-local-install-instructions-adopt");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout);

    const exactHome = path.join(sandbox, "exact-home");
    const exactMonkeHome = path.join(sandbox, "exact-monke-home");
    write(exactHome, ".codex/AGENTS.md", "Team baseline.\n");
    selectActiveLocalInstall(exactMonkeHome, sourceCheckout);
    await runCliAsync(
      ["skills", "local-install", sourceCheckout, "--targets", "codex"],
      createTestRuntime({
        cwd: sandbox,
        env: skillsEnvironment(exactHome, exactMonkeHome),
        onStderr() {},
        onStdout() {}
      })
    );

    const managed = managedInstructions("Team baseline.\n");
    expect(readFileSync(path.join(exactHome, ".codex", "AGENTS.md"), "utf-8")).toBe(managed);

    const partialHome = path.join(sandbox, "partial-home");
    const partialMonkeHome = path.join(sandbox, "partial-monke-home");
    write(partialHome, ".codex/AGENTS.md", "Team baseline.\nPersonal addition.\n");
    selectActiveLocalInstall(partialMonkeHome, sourceCheckout);
    await runCliAsync(
      ["skills", "local-install", sourceCheckout, "--targets", "codex"],
      createTestRuntime({
        cwd: sandbox,
        env: skillsEnvironment(partialHome, partialMonkeHome),
        onStderr() {},
        onStdout() {}
      })
    );
    const partialManaged = managedInstructions("Team baseline.\n");
    expect(readFileSync(path.join(partialHome, ".codex", "AGENTS.md"), "utf-8")).toBe(
      `Team baseline.\nPersonal addition.\n${partialManaged}`
    );
  });

  it("preserves matching Claude instructions after deselection", async () => {
    const sandbox = makeTempDir("skills-local-install-matching-claude");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    const personal = "Team baseline.\n";
    writeSkillSource(sourceCheckout, personal);
    write(osHome, ".claude/CLAUDE.md", personal);
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    const runtime = createTestRuntime({
      cwd: sandbox,
      env: skillsEnvironment(osHome, monkeHome),
      onStderr() {},
      onStdout() {}
    });

    const instructions = path.join(osHome, ".claude", "CLAUDE.md");
    await runCliAsync(["skills", "local-install", sourceCheckout, "--targets", "claude"], runtime);
    expect(readFileSync(instructions, "utf-8")).toBe(personal + managedInstructions(personal));
    await runCliAsync(["skills", "local-install", sourceCheckout, "--targets", "cursor"], runtime);
    expect(readFileSync(instructions, "utf-8")).toBe(personal);
  });

  it("removes only Managed instruction sections when mt skills local-install deselects targets", async () => {
    const sandbox = makeTempDir("skills-local-install-instructions-deselect");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout);
    write(osHome, ".claude/CLAUDE.md", "Personal Claude guidance.\n");
    write(osHome, ".gemini/GEMINI.md", "Personal Antigravity guidance.\n");
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    const runtime = createTestRuntime({
      cwd: sandbox,
      env: skillsEnvironment(osHome, monkeHome),
      onStderr() {},
      onStdout() {}
    });

    await runCliAsync(
      ["skills", "local-install", sourceCheckout, "--targets", "codex", "claude", "antigravity"],
      runtime
    );
    expect(readFileSync(path.join(osHome, ".gemini", "GEMINI.md"), "utf-8")).toBe(
      `Personal Antigravity guidance.\n${managedInstructions("Team baseline.\n")}`
    );
    await runCliAsync(["skills", "local-install", sourceCheckout, "--targets", "cursor"], runtime);

    expect(readFileSync(path.join(osHome, ".codex", "AGENTS.md"), "utf-8")).toBe("");
    expect(readFileSync(path.join(osHome, ".claude", "CLAUDE.md"), "utf-8")).toBe(
      "Personal Claude guidance.\n"
    );
    expect(readFileSync(path.join(osHome, ".gemini", "GEMINI.md"), "utf-8")).toBe(
      "Personal Antigravity guidance.\n"
    );
  });

  it.each([
    "",
    "No trailing newline",
    "One trailing newline\n",
    "Two trailing newlines\n\n",
    "One CRLF trailing newline\r\n",
    "Two CRLF trailing newlines\r\n\r\n"
  ])(
    "preserves user whitespace exactly when mt skills local-install deselects instructions: %j",
    async (userGuidance) => {
      const sandbox = makeTempDir("skills-local-install-instructions-whitespace");
      const monkeHome = path.join(sandbox, "monke-home");
      const osHome = path.join(sandbox, "home");
      const sourceCheckout = path.join(sandbox, "source");
      writeSkillSource(sourceCheckout);
      write(osHome, ".codex/AGENTS.md", userGuidance);
      selectActiveLocalInstall(monkeHome, sourceCheckout);

      const runtime = createTestRuntime({
        cwd: sandbox,
        env: skillsEnvironment(osHome, monkeHome),
        onStderr() {},
        onStdout() {}
      });

      await runCliAsync(["skills", "local-install", sourceCheckout, "--targets", "codex"], runtime);
      const installed = readFileSync(path.join(osHome, ".codex", "AGENTS.md"), "utf-8");
      expect(installed.startsWith(`${userGuidance}<!-- monke-rules:start -->`)).toBeTruthy();
      await runCliAsync(
        ["skills", "local-install", sourceCheckout, "--targets", "cursor"],
        runtime
      );

      expect(readFileSync(path.join(osHome, ".codex", "AGENTS.md"), "utf-8")).toBe(userGuidance);
    }
  );

  it("honors Codex and Claude config dirs, ignores GEMINI_HOME, and preserves instruction symlinks during mt skills local-install", async () => {
    const sandbox = makeTempDir("skills-local-install-instructions-config");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    const codexHome = path.join(osHome, "codex-config");
    const claudeConfig = path.join(osHome, "claude-config");
    const privateGeminiHome = path.join(sandbox, "private-gemini-home");
    const dotfileTarget = path.join(sandbox, "dotfiles", "AGENTS.md");
    writeSkillSource(sourceCheckout);
    write(sandbox, "dotfiles/AGENTS.md", "Personal Codex guidance.\n");
    write(codexHome, ".keep", "\n");
    symlinkSync(dotfileTarget, path.join(codexHome, "AGENTS.md"));
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    await runCliAsync(
      ["skills", "local-install", sourceCheckout, "--targets", "codex", "claude", "antigravity"],
      createTestRuntime({
        cwd: sandbox,
        env: {
          ...skillsEnvironment(osHome, monkeHome),
          CLAUDE_CONFIG_DIR: path.relative(sandbox, claudeConfig),
          CODEX_HOME: path.relative(sandbox, codexHome),
          GEMINI_HOME: privateGeminiHome
        },
        onStderr() {},
        onStdout() {}
      })
    );

    expect(lstatSync(path.join(codexHome, "AGENTS.md")).isSymbolicLink()).toBeTruthy();
    expect(readFileSync(dotfileTarget, "utf-8")).toContain(
      "Personal Codex guidance.\n<!-- monke-rules:start -->"
    );
    expect(readFileSync(path.join(claudeConfig, "CLAUDE.md"), "utf-8")).toContain("Team baseline.");
    expect(readFileSync(path.join(osHome, ".gemini", "GEMINI.md"), "utf-8")).toBe(
      managedInstructions("Team baseline.\n")
    );
    expect(existsSync(path.join(privateGeminiHome, "GEMINI.md"))).toBeFalsy();
    expect(existsSync(path.join(osHome, ".codex", "AGENTS.md"))).toBeFalsy();
    expect(existsSync(path.join(osHome, ".claude", "CLAUDE.md"))).toBeFalsy();
  });

  it.each([
    ["CODEX_HOME", "codex"],
    ["CLAUDE_CONFIG_DIR", "claude"]
  ] as const)(
    "rejects whitespace-only %s during mt skills local-install",
    async (variable, target) => {
      const sandbox = makeTempDir("skills-local-install-instructions-empty-config");
      const monkeHome = path.join(sandbox, "monke-home");
      const osHome = path.join(sandbox, "home");
      const sourceCheckout = path.join(sandbox, "source");
      writeSkillSource(sourceCheckout);
      selectActiveLocalInstall(monkeHome, sourceCheckout);

      await expect(
        runCliAsync(
          ["skills", "local-install", sourceCheckout, "--targets", target],
          createTestRuntime({
            cwd: sandbox,
            env: {
              ...skillsEnvironment(osHome, monkeHome),
              [variable]: " \t "
            },
            onStderr() {},
            onStdout() {}
          })
        )
      ).rejects.toThrow(`Invalid ${variable} environment variable`);
    }
  );

  it("keeps an instruction symlink valid during mt skills local-install when deselection empties its target", async () => {
    const sandbox = makeTempDir("skills-local-install-instructions-symlink-deselect");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    const destinationPath = path.join(osHome, ".codex", "AGENTS.md");
    const dotfileTarget = path.join(sandbox, "dotfiles", "AGENTS.md");
    writeSkillSource(sourceCheckout);
    write(sandbox, "dotfiles/AGENTS.md", "");
    write(osHome, ".codex/.keep", "\n");
    symlinkSync(dotfileTarget, destinationPath);
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    const runtime = createTestRuntime({
      cwd: sandbox,
      env: skillsEnvironment(osHome, monkeHome),
      onStderr() {},
      onStdout() {}
    });

    await runCliAsync(["skills", "local-install", sourceCheckout, "--targets", "codex"], runtime);
    expect(readFileSync(dotfileTarget, "utf-8")).toBe(managedInstructions("Team baseline.\n"));
    await runCliAsync(["skills", "local-install", sourceCheckout, "--targets", "cursor"], runtime);

    expect(lstatSync(destinationPath).isSymbolicLink()).toBeTruthy();
    expect(readFileSync(dotfileTarget, "utf-8")).toBe("");
  });

  it.each(["broken", "cyclic", "non-file"] as const)(
    "refuses a %s instruction symlink during mt skills local-install and continues other targets",
    async (symlinkState) => {
      const sandbox = makeTempDir(`skills-local-install-instructions-${symlinkState}`);
      const monkeHome = path.join(sandbox, "monke-home");
      const osHome = path.join(sandbox, "home");
      const sourceCheckout = path.join(sandbox, "source");
      const codexHome = path.join(osHome, ".codex");
      const destinationPath = path.join(codexHome, "AGENTS.md");
      writeSkillSource(sourceCheckout);
      write(codexHome, ".keep", "\n");

      if (symlinkState === "broken") {
        symlinkSync("missing.md", destinationPath);
      } else if (symlinkState === "cyclic") {
        symlinkSync("cycle.md", destinationPath);
        symlinkSync("AGENTS.md", path.join(codexHome, "cycle.md"));
      } else {
        write(codexHome, "directory-target/.keep", "\n");
        symlinkSync(path.join(codexHome, "directory-target"), destinationPath, "dir");
      }

      selectActiveLocalInstall(monkeHome, sourceCheckout);

      await expect(
        runCliAsync(
          ["skills", "local-install", sourceCheckout, "--targets", "codex", "claude"],
          createTestRuntime({
            cwd: sandbox,
            env: skillsEnvironment(osHome, monkeHome),
            onStderr() {},
            onStdout() {}
          })
        )
      ).rejects.toThrow(
        `Refusing to modify Global agent instructions at ${destinationPath}: destination symlink must resolve to a regular file`
      );
      expect(lstatSync(destinationPath).isSymbolicLink()).toBeTruthy();
      expect(readFileSync(path.join(osHome, ".claude", "CLAUDE.md"), "utf-8")).toContain(
        "Team baseline."
      );
    }
  );

  it.each([
    ["unmatched", "<!-- monke-rules:start -->\nOld body.\n"],
    ["reversed", "<!-- monke-rules:end -->\nOld body.\n<!-- monke-rules:start -->\n"],
    [
      "nested",
      "<!-- monke-rules:start -->\n<!-- monke-rules:start -->\nOld body.\n<!-- monke-rules:end -->\n<!-- monke-rules:end -->\n"
    ],
    [
      "duplicate",
      "<!-- monke-rules:start -->\nOne.\n<!-- monke-rules:end -->\n<!-- monke-rules:start -->\nTwo.\n<!-- monke-rules:end -->\n"
    ]
  ] as const)(
    "refuses %s Managed instruction markers during mt skills local-install without stopping other targets",
    async (_markerState, malformedContent) => {
      const sandbox = makeTempDir("skills-local-install-instructions-markers");
      const monkeHome = path.join(sandbox, "monke-home");
      const osHome = path.join(sandbox, "home");
      const sourceCheckout = path.join(sandbox, "source");
      const codexInstructions = path.join(osHome, ".codex", "AGENTS.md");
      writeSkillSource(sourceCheckout);
      write(osHome, ".codex/AGENTS.md", malformedContent);
      selectActiveLocalInstall(monkeHome, sourceCheckout);

      await expect(
        runCliAsync(
          ["skills", "local-install", sourceCheckout, "--targets", "codex", "claude"],
          createTestRuntime({
            cwd: sandbox,
            env: skillsEnvironment(osHome, monkeHome),
            onStderr() {},
            onStdout() {}
          })
        )
      ).rejects.toThrow("Global agent instructions have invalid management markers");
      expect(readFileSync(codexInstructions, "utf-8")).toBe(malformedContent);
      expect(readFileSync(path.join(osHome, ".claude", "CLAUDE.md"), "utf-8")).toContain(
        "Team baseline."
      );
    }
  );

  it("uses a multi-select during mt skills configure and reconciles selected targets", async () => {
    const sandbox = makeTempDir("skills-configure");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout);
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    let stdout = "";
    let stderr = "";
    let installationLockObserved = false;
    let prompt: MultiSelectPrompt | undefined;

    const runtime = createTestRuntime({
      cwd: sandbox,
      env: skillsEnvironment(osHome, monkeHome),
      multiSelectValues: [["codex", "custom"]],
      onMultiSelect(value) {
        prompt = value;
        installationLockObserved = existsSync(path.join(monkeHome, "locks", "installation.lock"));
      },
      onStderr(text) {
        stderr += text;
      },
      onStdout(text) {
        stdout += text;
      },
      stdinText: "~/team-skills\n"
    });

    await runCliAsync(["skills", "configure"], runtime);

    expect(prompt).toStrictEqual({
      initialValues: [],
      message: "Skill install targets",
      options: [
        { label: "All built-in agents, including future ones", value: "all" },
        { label: "Codex", value: "codex" },
        { label: "Claude", value: "claude" },
        { label: "Cursor", value: "cursor" },
        { label: "Antigravity", value: "antigravity" },
        { label: "Custom", value: "custom" }
      ],
      required: true
    });
    expect(loadGlobalMonkeConfig(monkeHome).skillInstallPreference).toStrictEqual({
      targets: [{ kind: "codex" }, { kind: "custom", path: path.join(osHome, "team-skills") }]
    });
    expect(
      lstatSync(path.join(osHome, ".codex", "skills", "monke-tools")).isDirectory()
    ).toBeTruthy();
    expect(lstatSync(path.join(osHome, "team-skills", "monke-tools")).isDirectory()).toBeTruthy();
    expect(stdout).not.toContain("comma-separated");
    expect(stderr).toContain("Configured monke-tools skills");
    expect(installationLockObserved).toBeTruthy();
    expect(existsSync(path.join(monkeHome, "locks", "installation.lock"))).toBeFalsy();
  });

  it("saves all instead of the built-in targets it covers and publishes to every agent", async () => {
    const sandbox = makeTempDir("skills-configure-all");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout);
    selectActiveLocalInstall(monkeHome, sourceCheckout);
    let prompt: MultiSelectPrompt | undefined;

    const runtimeSelecting = (selection: string[]) =>
      createTestRuntime({
        cwd: sandbox,
        env: skillsEnvironment(osHome, monkeHome),
        multiSelectValues: [selection],
        onMultiSelect(value) {
          prompt = value;
        },
        onStderr() {},
        onStdout() {}
      });

    await runCliAsync(["skills", "configure"], runtimeSelecting(["all", "codex"]));

    expect(loadGlobalMonkeConfig(monkeHome).skillInstallPreference).toStrictEqual({
      targets: [{ kind: "all" }]
    });
    expect(lstatSync(path.join(osHome, ".codex/skills/monke-tools")).isDirectory()).toBeTruthy();
    expect(lstatSync(path.join(osHome, ".cursor/skills/monke-tools")).isDirectory()).toBeTruthy();

    for (const flatRoot of [".claude/skills", ".gemini/config/skills"]) {
      expect(
        lstatSync(path.join(osHome, flatRoot, "monke-tools-core")).isSymbolicLink()
      ).toBeTruthy();
    }

    await runCliAsync(["skills", "configure"], runtimeSelecting(["all"]));

    expect(prompt?.initialValues).toStrictEqual(["all"]);
  });

  it("keeps all saved across refreshes after mt skills local-install --targets all", async () => {
    const sandbox = makeTempDir("skills-local-install-all");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout);
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    const runtime = createTestRuntime({
      cwd: sandbox,
      env: skillsEnvironment(osHome, monkeHome),
      onStderr() {},
      onStdout() {}
    });

    await runCliAsync(["skills", "local-install", sourceCheckout, "--targets", "all"], runtime);
    writeGlobalInstructionsSource(sourceCheckout, "Updated team baseline.\n");
    await runCliAsync(["skills", "local-install", sourceCheckout], runtime);

    expect(loadGlobalMonkeConfig(monkeHome).skillInstallPreference).toStrictEqual({
      targets: [{ kind: "all" }]
    });
    expect(readFileSync(path.join(osHome, ".gemini", "GEMINI.md"), "utf-8")).toBe(
      managedInstructions("Updated team baseline.\n")
    );
  });

  it("preselects existing targets when reconfiguring with mt skills configure", async () => {
    const sandbox = makeTempDir("skills-configure-e2e");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    const customRoot = path.join(osHome, "custom-skills");
    writeSkillSource(sourceCheckout);
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    await runCliAsync(
      ["skills", "configure"],
      createTestRuntime({
        cwd: sandbox,
        env: skillsEnvironment(osHome, monkeHome),
        multiSelectValues: [["codex", "claude", "cursor", "custom"]],
        onStderr() {},
        onStdout() {},
        stdinText: "~/custom-skills\n"
      })
    );
    let prompt: MultiSelectPrompt | undefined;
    await runCliAsync(
      ["skills", "configure"],
      createTestRuntime({
        cwd: sandbox,
        env: skillsEnvironment(osHome, monkeHome),
        multiSelectValues: [["claude", "codex"]],
        onMultiSelect(value) {
          prompt = value;
        },
        onStderr() {},
        onStdout() {}
      })
    );

    expect(prompt?.initialValues).toStrictEqual(["codex", "claude", "cursor", "custom"]);
    expect(loadGlobalMonkeConfig(monkeHome).skillInstallPreference).toStrictEqual({
      targets: [{ kind: "claude" }, { kind: "codex" }]
    });
    expect(
      lstatSync(path.join(osHome, ".claude", "skills", "monke-tools-core")).isSymbolicLink()
    ).toBeTruthy();
    expect(readlinkSync(path.join(osHome, ".claude", "skills", "monke-tools-core"))).toBe(
      path.join(sourceCheckout, "skills", "internal", "monke-tools-core")
    );
    expect(existsSync(path.join(osHome, ".claude", "skills", "monke-tools"))).toBeFalsy();
    expect(
      lstatSync(path.join(osHome, ".codex", "skills", "monke-tools")).isDirectory()
    ).toBeTruthy();
    expect(existsSync(path.join(osHome, ".cursor", "skills", "monke-tools"))).toBeFalsy();
    expect(existsSync(path.join(customRoot, "monke-tools"))).toBeFalsy();
  });

  it("configures skills during mt skills local-install without duplicating Active install identity", async () => {
    const sandbox = makeTempDir("skills-local-install-first");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout);
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    await runCliAsync(
      ["skills", "local-install", sourceCheckout],
      createTestRuntime({
        cwd: sandbox,
        env: skillsEnvironment(osHome, monkeHome),
        multiSelectValues: [["codex"]],
        onStderr() {},
        onStdout() {}
      })
    );

    expect(loadGlobalMonkeConfig(monkeHome)).toStrictEqual({
      skillInstallPreference: {
        targets: [{ kind: "codex" }]
      },
      version: 1
    });
    expect(
      lstatSync(path.join(osHome, ".codex", "skills", "monke-tools")).isDirectory()
    ).toBeTruthy();
  });

  it("accepts built-in targets during mt skills local-install without prompting", async () => {
    const sandbox = makeTempDir("skills-local-install-targets");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout);
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    await runCliAsync(
      ["skills", "local-install", sourceCheckout, "--targets", "claude", "cursor", "codex"],
      createTestRuntime({
        cwd: sandbox,
        env: skillsEnvironment(osHome, monkeHome),
        onMultiSelect() {
          throw new Error("Target arguments must bypass the interactive prompt");
        },
        onStderr() {},
        onStdout() {}
      })
    );

    expect(loadGlobalMonkeConfig(monkeHome)).toStrictEqual({
      skillInstallPreference: {
        targets: [{ kind: "claude" }, { kind: "cursor" }, { kind: "codex" }]
      },
      version: 1
    });
    expect(
      lstatSync(path.join(osHome, ".claude", "skills", "monke-tools-core")).isSymbolicLink()
    ).toBeTruthy();
    expect(
      lstatSync(path.join(osHome, ".cursor", "skills", "monke-tools")).isDirectory()
    ).toBeTruthy();
    expect(
      lstatSync(path.join(osHome, ".codex", "skills", "monke-tools")).isDirectory()
    ).toBeTruthy();
  });

  it("replaces the saved preference during mt skills local-install when targets are explicit", async () => {
    const sandbox = makeTempDir("skills-local-install-reconfigure");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout);
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    const runtime = createTestRuntime({
      cwd: sandbox,
      env: skillsEnvironment(osHome, monkeHome),
      onStderr() {},
      onStdout() {}
    });

    await runCliAsync(["skills", "local-install", sourceCheckout, "--targets", "cursor"], runtime);
    expect(existsSync(path.join(osHome, ".cursor", "skills", "monke-tools"))).toBeTruthy();
    await runCliAsync(
      ["skills", "local-install", sourceCheckout, "--targets", "codex", "claude"],
      runtime
    );

    expect(loadGlobalMonkeConfig(monkeHome).skillInstallPreference).toStrictEqual({
      targets: [{ kind: "codex" }, { kind: "claude" }]
    });
    expect(existsSync(path.join(osHome, ".cursor", "skills", "monke-tools"))).toBeFalsy();
  });

  it("reuses an existing preference during mt skills local-install and relinks after a checkout move", async () => {
    const sandbox = makeTempDir("skills-local-install-refresh");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const oldCheckout = path.join(sandbox, "old-source");
    const newCheckout = path.join(sandbox, "new-source");
    const namespacePath = path.join(osHome, ".codex", "skills", "monke-tools");
    writeSkillSource(oldCheckout);
    writeSkillSource(newCheckout);
    selectActiveLocalInstall(monkeHome, oldCheckout);

    const runtime = createTestRuntime({
      cwd: sandbox,
      env: skillsEnvironment(osHome, monkeHome),
      onStderr() {},
      onStdout() {}
    });

    await runCliAsync(["skills", "local-install", oldCheckout, "--targets", "codex"], runtime);
    expect(readlinkSync(path.join(namespacePath, "internal"))).toBe(
      path.join(oldCheckout, "skills", "internal")
    );

    rmSync(path.join(monkeHome, "current"));
    rmSync(path.join(monkeHome, "installs"), { recursive: true });
    selectActiveLocalInstall(monkeHome, newCheckout);

    await runCliAsync(["skills", "local-install", newCheckout], runtime);

    expect(loadGlobalMonkeConfig(monkeHome)).toStrictEqual({
      skillInstallPreference: { targets: [{ kind: "codex" }] },
      version: 1
    });
    expect(lstatSync(namespacePath).isDirectory()).toBeTruthy();
    expect(readlinkSync(path.join(namespacePath, "internal"))).toBe(
      path.join(newCheckout, "skills", "internal")
    );
  });

  it("rejects overlapping Custom destinations in mt skills configure and mt skills local-install without saving", async () => {
    const sandbox = makeTempDir("skills-cli-overlapping-targets");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout);
    selectActiveLocalInstall(monkeHome, sourceCheckout);

    await expect(
      runCliAsync(
        ["skills", "configure"],
        createTestRuntime({
          cwd: sandbox,
          env: skillsEnvironment(osHome, monkeHome),
          multiSelectValues: [["antigravity", "custom"]],
          onStderr() {},
          onStdout() {},
          stdinText: "~/.gemini/config/skills\n"
        })
      )
    ).rejects.toThrow(/Custom Agent skill root .* overlaps Antigravity/u);
    expect(loadGlobalMonkeConfig(monkeHome).skillInstallPreference).toBeUndefined();
    expect(existsSync(path.join(osHome, ".gemini", "config", "skills"))).toBeFalsy();

    await expect(
      runCliAsync(
        [
          "skills",
          "local-install",
          sourceCheckout,
          "--targets",
          "antigravity",
          "--custom-target",
          "~/.gemini/config/skills/monke-tools-core"
        ],
        createTestRuntime({
          cwd: sandbox,
          env: skillsEnvironment(osHome, monkeHome),
          onStderr() {},
          onStdout() {}
        })
      )
    ).rejects.toThrow(/Custom Agent skill root .* overlaps Antigravity/u);
    expect(loadGlobalMonkeConfig(monkeHome).skillInstallPreference).toBeUndefined();
    expect(existsSync(path.join(osHome, ".gemini", "config", "skills"))).toBeFalsy();
  });

  it("rejects a Custom destination inside the Skill source tree without saving or writing into it", async () => {
    const sandbox = makeTempDir("skills-cli-source-tree-target");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const sourceCheckout = path.join(sandbox, "source");
    writeSkillSource(sourceCheckout);
    selectActiveLocalInstall(monkeHome, sourceCheckout);
    const customRoot = path.join(sourceCheckout, "skills", "internal");

    await expect(
      runCliAsync(
        ["skills", "configure"],
        createTestRuntime({
          cwd: sandbox,
          env: skillsEnvironment(osHome, monkeHome),
          multiSelectValues: [["custom"]],
          onStderr() {},
          onStdout() {},
          stdinText: `${customRoot}\n`
        })
      )
    ).rejects.toThrow(/Custom Agent skill root .* overlaps the Skill source tree/u);
    expect(loadGlobalMonkeConfig(monkeHome).skillInstallPreference).toBeUndefined();
    expect(existsSync(path.join(customRoot, "monke-tools"))).toBeFalsy();
  });

  it("fails clearly during mt skills configure when the guidance source root is missing", async () => {
    const sandbox = makeTempDir("skills-configure-missing-source");
    const monkeHome = path.join(sandbox, "monke-home");
    const osHome = path.join(sandbox, "home");
    const missingCheckout = path.join(sandbox, "missing-source");
    selectActiveLocalInstall(monkeHome, missingCheckout);

    await expect(
      runCliAsync(
        ["skills", "configure"],
        createTestRuntime({
          cwd: sandbox,
          env: skillsEnvironment(osHome, monkeHome),
          onStderr() {},
          onStdout() {}
        })
      )
    ).rejects.toThrow(`Guidance source root is missing: ${missingCheckout}`);
    expect(loadGlobalMonkeConfig(monkeHome).skillInstallPreference).toBeUndefined();
  });
});
