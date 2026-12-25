import { ok } from "node:assert/strict";
import { hash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  readImportRecipeStore,
  writeImportRecipeStore,
  writeRepoImportRecipeStore
} from "../scripts/skill-import-recipes.ts";
import { pruneImportedGuidance, rememberRestoredRecipe } from "../scripts/skill-lock.ts";
import { snapshotSkillGuidance } from "../scripts/skill-review.ts";
import { errorMessage, ThrownValueSchema } from "../src/errors.ts";
import { loadGlobalMonkeConfig, saveGlobalMonkeConfig } from "../src/global-config.ts";
import { runInstallSkillsLocked } from "../src/guidance-installation.ts";
import { runCliAsync } from "../src/index.ts";
import { loadToolInstall, ReleaseInstallManifestSchema } from "../src/install-manifest.ts";
import { writeCollisionRecovery } from "../src/install-recovery.ts";
import { followBundledImports } from "../src/skill-registry-publication.ts";
import { createRepo, git, makeTempDir, write } from "./helpers.ts";
import {
  activateLocal,
  activateRelease,
  prepareReleaseBundle,
  prepareStagedInstall,
  prepareSource
} from "./installation-fixtures.ts";
import { createTestRuntime } from "./runtime-fixture.ts";
import { release as catalogRelease } from "./update-fixtures.ts";

describe("versioned installation lifecycle", () => {
  it("preserves the hashed lock when installing a legacy Release and detects later edits", async () => {
    const sandbox = makeTempDir("legacy-release-registry-seeding");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const candidate = prepareReleaseBundle(sandbox);
    const importedSkill = "---\nname: legacy\ndescription: Legacy bundled skill.\n---\nAccepted.\n";

    const legacyLock = `${JSON.stringify({
      recipes: [
        {
          lock: {
            commit: "f".repeat(40),
            digest: "0".repeat(64),
            importerVersion: "1.7.0",
            materializerVersion: 1,
            repository: "https://example.invalid/legacy.git",
            subpath: "",
            updateRef: "HEAD"
          },
          skills: [{ kind: "skill", selector: "legacy", slug: "legacy" }],
          source: "https://example.invalid/legacy.git"
        }
      ],
      version: 3
    })}\n`;

    write(candidate.bundleRoot, "skills.lock.json", legacyLock);
    write(candidate.bundleRoot, "skills/imported/legacy/SKILL.md", importedSkill);
    write(
      candidate.bundleRoot,
      "install-manifest.json",
      `${JSON.stringify({
        ...candidate.manifest,
        guidanceHashes: {
          ...candidate.manifest.guidanceHashes,
          "skills.lock.json": hash("sha256", legacyLock, "hex"),
          "skills/imported/legacy/SKILL.md": hash("sha256", importedSkill, "hex")
        }
      })}\n`
    );

    await activateRelease({
      args: ["--targets", "codex"],
      bundleRoot: candidate.bundleRoot,
      home,
      monkeHome,
      sandbox
    });
    const installRoot = path.join(monkeHome, "installs", "release-1.2.3-linux-x64");
    let stdout = "";
    await runCliAsync(
      ["skills", "list"],
      createTestRuntime({
        cwd: sandbox,
        env: { HOME: home, MONKE_HOME: monkeHome },
        onStderr() {},
        onStdout(message) {
          stdout += message;
        },
        toolInstallRoot: installRoot
      })
    );

    expect(stdout).toContain("https://example.invalid/legacy.git\tgit\t1 selected");
    expect(readFileSync(path.join(candidate.bundleRoot, "skills.lock.json"), "utf-8")).toBe(
      legacyLock
    );
    expect(readFileSync(path.join(installRoot, "skills.lock.json"), "utf-8")).toBe(legacyLock);
    expect(
      JSON.parse(readFileSync(path.join(monkeHome, "skill-registry", "skills.lock.json"), "utf-8"))
    ).toMatchObject({ version: 4 });
    expect(
      readFileSync(path.join(home, ".codex/skills/monke-tools/imported/legacy/SKILL.md"), "utf-8")
    ).toBe(importedSkill);

    let stderr = "";

    const runtime = createTestRuntime({
      architecture: "x64",
      cwd: sandbox,
      env: { HOME: home, MONKE_HOME: monkeHome },
      onStderr(text) {
        stderr += text;
      },
      onStdout() {},
      platform: "linux",
      releaseDistribution: {
        async downloadReleaseAsset() {
          throw new Error("Update check must not download assets");
        },
        async listReleases(page) {
          return page === 1 ? [catalogRelease("1.2.3")] : [];
        }
      },
      toolBuildIdentity: "1.2.4",
      toolInstallRoot: installRoot
    });

    await runCliAsync(["update", "--check"], runtime);
    expect(stderr).toContain(
      "monke-tools 1.2.3 is installed. No newer stable release is available."
    );
    expect(readFileSync(path.join(installRoot, "skills.lock.json"), "utf-8")).toBe(legacyLock);

    write(installRoot, "skills.lock.json", "Edited legacy recipe.\n");
    await expect(runCliAsync(["update", "--check"], runtime)).rejects.toThrow(
      "Changed guidance paths:\n- skills.lock.json"
    );
  });

  it("restores accepted pins and honors removed repo declarations during Local tool install", async () => {
    const sandbox = makeTempDir("local-install-locked-imports");
    const sourceCheckout = path.join(sandbox, "source");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    prepareSource(sourceCheckout);
    createRepo(sourceCheckout, { "monke.yml": "skills: []\n" });

    const runtime = createTestRuntime({
      cwd: sourceCheckout,
      env: { HOME: home, MONKE_HOME: monkeHome },
      onStderr() {},
      onStdout() {}
    });

    const upstream = createRepo(path.join(sandbox, "upstream"), {
      "alpha/SKILL.md": "---\nname: alpha\ndescription: Lifecycle fixture\n---\n\nAccepted one.\n"
    });

    const originalCwd = process.cwd();

    try {
      process.chdir(sourceCheckout);
      vi.stubEnv("MONKE_HOME", monkeHome);
      await runCliAsync(["skills", "add", upstream, "--repo", "--skill", "alpha"], runtime);
      const acceptedLock = readFileSync(path.join(sourceCheckout, "monke.yml"), "utf-8");
      rmSync(path.join(sourceCheckout, "skills/imported"), { recursive: true });
      await activateLocal({ home, installId: "locked-one", monkeHome, sourceCheckout });
      const projectedEntry = path.join(home, ".codex/skills/monke-tools/imported/alpha/SKILL.md");
      expect(readFileSync(projectedEntry, "utf-8")).toContain("Accepted one.");
      rmSync(path.join(sourceCheckout, "skills/imported"), { recursive: true });
      await runCliAsync(
        ["skills", "configure"],
        createTestRuntime({
          cwd: sourceCheckout,
          env: { HOME: home, MONKE_HOME: monkeHome },
          multiSelectValues: [["codex"]],
          onStderr() {},
          onStdout() {}
        })
      );
      expect(readFileSync(projectedEntry, "utf-8")).toContain("Accepted one.");

      write(
        upstream,
        "alpha/SKILL.md",
        "---\nname: alpha\ndescription: Lifecycle fixture\n---\n\nAccepted two.\n"
      );
      write(
        upstream,
        "bravo/SKILL.md",
        "---\nname: bravo\ndescription: Added lifecycle fixture\n---\n\nNew selection.\n"
      );
      git(upstream, ["add", "."]);
      git(upstream, ["commit", "-m", "Next pin"]);
      await runCliAsync(
        ["skills", "add", upstream, "--repo", "--skill", "alpha", "bravo"],
        runtime
      );
      expect(readFileSync(projectedEntry, "utf-8")).toContain("Accepted two.");
      expect(existsSync(path.join(sourceCheckout, "skills/imported/bravo/SKILL.md"))).toBe(true);
      write(sourceCheckout, "monke.yml", acceptedLock);
      await activateLocal({ home, installId: "locked-reverted", monkeHome, sourceCheckout });
      expect(readFileSync(projectedEntry, "utf-8")).toContain("Accepted one.");
      expect(existsSync(path.join(sourceCheckout, "skills/imported/bravo"))).toBe(false);
      expect(existsSync(path.join(home, ".codex/skills/monke-tools/imported/bravo"))).toBe(false);
      expect(readFileSync(path.join(sourceCheckout, "monke.yml"), "utf-8")).toBe(acceptedLock);

      const invalid = readImportRecipeStore(sourceCheckout);
      const [invalidPin] = invalid.recipes;
      ok(invalidPin);
      delete invalidPin.commit;
      writeRepoImportRecipeStore(sourceCheckout, invalid);
      await expect(
        activateLocal({ home, installId: "locked-invalid", monkeHome, sourceCheckout })
      ).rejects.toThrow("mt skills update --repo");
      expect(readlinkSync(path.join(monkeHome, "current"))).toBe("installs/locked-reverted");
      expect(readFileSync(projectedEntry, "utf-8")).toContain("Accepted one.");

      write(sourceCheckout, "monke.yml", acceptedLock);
      writeImportRecipeStore(sourceCheckout, readImportRecipeStore(sourceCheckout));
      write(sourceCheckout, "monke.yml", "apps: {}\n");
      await activateLocal({ home, installId: "locked-removed", monkeHome, sourceCheckout });
      expect(existsSync(path.join(sourceCheckout, "skills/imported/alpha"))).toBe(false);
      expect(existsSync(projectedEntry)).toBe(false);
      await runCliAsync(["skills", "list"], runtime);
      expect(
        JSON.parse(
          readFileSync(path.join(monkeHome, "skill-registry", "skills.lock.json"), "utf-8")
        )
      ).toMatchObject({ recipes: [], version: 4 });

      rmSync(path.join(sourceCheckout, "monke.yml"));
      write(sourceCheckout, "skills/imported/alpha/SKILL.md", "Leftover imported bytes.\n");
      await runCliAsync(
        ["skills", "configure"],
        createTestRuntime({
          cwd: sourceCheckout,
          env: { HOME: home, MONKE_HOME: monkeHome },
          multiSelectValues: [["codex"]],
          onStderr() {},
          onStdout() {}
        })
      );
      expect(existsSync(path.join(sourceCheckout, "skills/imported/alpha"))).toBe(false);
      expect(
        JSON.parse(
          readFileSync(path.join(monkeHome, "skill-registry", "skills.lock.json"), "utf-8")
        )
      ).toMatchObject({ recipes: [], version: 4 });

      write(sourceCheckout, "skills/imported/alpha/SKILL.md", "Leftover imported bytes.\n");
      await runCliAsync(["skills", "local-install", sourceCheckout], runtime);
      expect(existsSync(path.join(sourceCheckout, "skills/imported/alpha"))).toBe(false);
      expect(existsSync(projectedEntry)).toBe(false);
      expect(
        JSON.parse(
          readFileSync(path.join(monkeHome, "skill-registry", "skills.lock.json"), "utf-8")
        )
      ).toMatchObject({ recipes: [], version: 4 });
    } finally {
      process.chdir(originalCwd);
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it("activates one complete Release install with writable projected guidance from a verified bundle", async () => {
    const sandbox = makeTempDir("release-install-activation");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const release = prepareReleaseBundle(sandbox);

    await activateRelease({
      args: ["--targets", "codex"],
      bundleRoot: release.bundleRoot,
      home,
      monkeHome,
      runtime: {
        env: {
          MONKE_TOOLS_EXPECTED_ARTIFACT_NAME: release.manifest.artifactName,
          MONKE_TOOLS_EXPECTED_RELEASE_TAG: release.manifest.releaseTag,
          MONKE_TOOLS_EXPECTED_RELEASE_VERSION: release.manifest.releaseVersion,
          MONKE_TOOLS_EXPECTED_SOURCE_COMMIT: release.manifest.sourceCommit
        }
      },
      sandbox
    });

    const installRoot = path.join(monkeHome, "installs", "release-1.2.3-linux-x64");

    const projectedSkill = path.join(
      home,
      ".codex",
      "skills",
      "monke-tools",
      "internal",
      "example",
      "SKILL.md"
    );

    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "release-1.2.3-linux-x64")
    );
    expect(realpathSync(path.join(home, ".local", "bin", "mt"))).toBe(path.join(installRoot, "mt"));
    expect(
      JSON.parse(readFileSync(path.join(installRoot, "install-manifest.json"), "utf-8"))
    ).toStrictEqual(release.manifest);
    expect(realpathSync(projectedSkill)).toBe(
      path.join(installRoot, "skills", "internal", "example", "SKILL.md")
    );
    expect(lstatSync(realpathSync(projectedSkill)).isFile()).toBe(true);
    writeFileSync(projectedSkill, "Locally customized.\n", "utf-8");
    expect(readFileSync(path.join(installRoot, "skills/internal/example/SKILL.md"), "utf-8")).toBe(
      "Locally customized.\n"
    );
    expect(
      ReleaseInstallManifestSchema.parse(
        JSON.parse(readFileSync(path.join(installRoot, "install-manifest.json"), "utf-8"))
      ).guidanceHashes
    ).toStrictEqual(release.manifest.guidanceHashes);
    expect(readFileSync(path.join(home, ".codex", "AGENTS.md"), "utf-8")).toContain(
      "Release baseline."
    );
  });

  it("activates core and recommends repair for a noninteractive Release install without targets", async () => {
    const sandbox = makeTempDir("release-install-noninteractive");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const release = prepareReleaseBundle(sandbox);
    let stderr = "";

    await activateRelease({
      bundleRoot: release.bundleRoot,
      home,
      monkeHome,
      runtime: {
        onMultiSelect() {
          throw new Error("Noninteractive Release install must not prompt");
        },
        onStderr(text) {
          stderr += text;
        }
      },
      sandbox
    });

    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "release-1.2.3-linux-x64")
    );
    expect(loadGlobalMonkeConfig(monkeHome).skillInstallPreference).toBeUndefined();
    expect(existsSync(path.join(home, ".codex", "skills", "monke-tools"))).toBe(false);
    expect(stderr).toContain("mt skills configure");

    const installRoot = path.join(monkeHome, "installs", "release-1.2.3-linux-x64");
    const backupRoot = path.join(monkeHome, "install-backups", path.basename(installRoot));
    cpSync(installRoot, backupRoot, { recursive: true });
    writeCollisionRecovery(backupRoot, null);
    await runCliAsync(
      ["skills", "configure"],
      createTestRuntime({
        cwd: sandbox,
        env: { HOME: home, MONKE_HOME: monkeHome },
        multiSelectValues: [["codex"]],
        onStderr() {},
        onStdout() {},
        toolInstallRoot: installRoot
      })
    );
    expect(readlinkSync(path.join(home, ".codex", "skills", "monke-tools", "internal"))).toBe(
      path.join(installRoot, "skills", "internal")
    );
    expect(existsSync(path.join(monkeHome, "install-backups"))).toBe(false);
  });

  it("lets automation install Release guidance into an explicit Custom Skill target", async () => {
    const sandbox = makeTempDir("release-install-custom-target");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const customTarget = path.join(sandbox, "agent", "skills");
    const release = prepareReleaseBundle(sandbox);

    await activateRelease({
      args: ["--custom-target", customTarget],
      bundleRoot: release.bundleRoot,
      home,
      monkeHome,
      sandbox
    });

    expect(loadGlobalMonkeConfig(monkeHome)).toStrictEqual({
      skillInstallPreference: { targets: [{ kind: "custom", path: customTarget }] },
      version: 1
    });
    expect(readlinkSync(path.join(customTarget, "monke-tools", "internal"))).toBe(
      path.join(monkeHome, "installs", "release-1.2.3-linux-x64", "skills", "internal")
    );
  });

  it("rejects known Global instruction and Skill conflicts across selected and deselected targets before activation", async () => {
    const sandbox = makeTempDir("release-install-preflight");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const release = prepareReleaseBundle(sandbox);
    saveGlobalMonkeConfig(monkeHome, {
      skillInstallPreference: { targets: [{ kind: "claude" }] },
      version: 1
    });
    const claude = path.join(home, ".claude", "CLAUDE.md");
    const codex = path.join(home, ".codex", "AGENTS.md");
    const collision = path.join(home, ".cursor", "skills", "monke-tools", "internal");
    mkdirSync(claude, { recursive: true });
    mkdirSync(codex, { recursive: true });
    mkdirSync(collision, { recursive: true });

    const activation = activateRelease({
      args: ["--targets", "codex", "cursor"],
      bundleRoot: release.bundleRoot,
      home,
      monkeHome,
      runtime: { env: { CLAUDE_CONFIG_DIR: path.dirname(claude) } },
      sandbox
    });

    await expect(activation).rejects.toThrow(`Global agent instructions at ${claude}`);
    await expect(activation).rejects.toThrow(`Global agent instructions at ${codex}`);
    await expect(activation).rejects.toThrow(
      `Refusing to overwrite non-managed Skill folder at ${collision}`
    );
    expect(existsSync(path.join(monkeHome, "current"))).toBe(false);
    expect(existsSync(path.join(monkeHome, "installs"))).toBe(false);
  });

  it("rejects read-only and unsearchable Skill destinations before Release activation", async () => {
    const sandbox = makeTempDir("release-install-read-only-skills");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const release = prepareReleaseBundle(sandbox);
    const readOnly = path.join(home, ".codex", "skills");
    const unsearchable = path.join(home, ".cursor", "skills");
    mkdirSync(readOnly, { recursive: true });
    mkdirSync(unsearchable, { recursive: true });

    try {
      chmodSync(readOnly, 0o555);
      chmodSync(unsearchable, 0o666);

      const activation = activateRelease({
        args: ["--targets", "codex", "cursor"],
        bundleRoot: release.bundleRoot,
        home,
        monkeHome,
        sandbox
      });

      await expect(activation).rejects.toThrow(`not writable and searchable: ${readOnly}`);
      await expect(activation).rejects.toThrow(`not writable and searchable: ${unsearchable}`);
    } finally {
      chmodSync(readOnly, 0o755);
      chmodSync(unsearchable, 0o755);
    }

    expect(existsSync(path.join(monkeHome, "current"))).toBe(false);
    expect(existsSync(path.join(monkeHome, "installs"))).toBe(false);
  });

  it("leaves installation state unchanged for invalid Release guidance", async () => {
    const sandbox = makeTempDir("release-install-invalid-guidance");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const release = prepareReleaseBundle(sandbox);
    writeFileSync(path.join(release.bundleRoot, "skills/internal/example/SKILL.md"), "changed\n");

    await expect(
      activateRelease({
        args: ["--targets", "codex"],
        bundleRoot: release.bundleRoot,
        home,
        monkeHome,
        sandbox
      })
    ).rejects.toThrow(/original hashes/u);

    expect(existsSync(monkeHome)).toBe(false);
  });

  it("rejects unwritable Global instruction files and parents before Release activation", async () => {
    const sandbox = makeTempDir("release-install-unwritable-instructions");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const release = prepareReleaseBundle(sandbox);
    const file = path.join(home, ".codex", "AGENTS.md");
    // Keep the instruction parent separate so the Skill destination itself is writable.
    const parent = path.join(sandbox, "claude-config");
    write(home, ".codex/AGENTS.md", "User instructions.\n");
    mkdirSync(parent);

    try {
      chmodSync(file, 0o444);
      chmodSync(parent, 0o555);

      const activation = activateRelease({
        args: ["--targets", "codex", "claude"],
        bundleRoot: release.bundleRoot,
        home,
        monkeHome,
        runtime: { env: { CLAUDE_CONFIG_DIR: parent } },
        sandbox
      });

      await expect(activation).rejects.toThrow(
        `Global agent instructions are not writable: ${file}`
      );
      await expect(activation).rejects.toThrow(
        `Global agent instructions parent is not writable and searchable: ${parent}`
      );
    } finally {
      chmodSync(file, 0o644);
      chmodSync(parent, 0o755);
    }

    expect(existsSync(path.join(monkeHome, "current"))).toBe(false);
    expect(existsSync(path.join(monkeHome, "installs"))).toBe(false);
  });

  it("treats saved deselected absent and unmanaged Global instructions as a no-op during preflight", async () => {
    const sandbox = makeTempDir("release-install-noop-removal-preflight");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const release = prepareReleaseBundle(sandbox);
    const claudeDirectory = path.join(home, ".claude");
    const instructionsPath = path.join(home, ".codex", "AGENTS.md");
    saveGlobalMonkeConfig(monkeHome, {
      skillInstallPreference: { targets: [{ kind: "claude" }, { kind: "codex" }] },
      version: 1
    });

    mkdirSync(claudeDirectory, { recursive: true });
    write(home, ".codex/AGENTS.md", "User instructions.\n");

    try {
      chmodSync(claudeDirectory, 0o555);
      chmodSync(instructionsPath, 0o444);
      const originalFileMode = lstatSync(instructionsPath).mode;
      const originalDirectoryMode = lstatSync(claudeDirectory).mode;
      await activateRelease({
        args: ["--targets", "cursor"],
        bundleRoot: release.bundleRoot,
        home,
        monkeHome,
        runtime: { env: { CLAUDE_CONFIG_DIR: claudeDirectory } },
        sandbox
      });
      expect(existsSync(path.join(claudeDirectory, "CLAUDE.md"))).toBe(false);
      expect(readFileSync(instructionsPath, "utf-8")).toBe("User instructions.\n");
      expect(lstatSync(instructionsPath).mode).toBe(originalFileMode);
      expect(lstatSync(claudeDirectory).mode).toBe(originalDirectoryMode);
    } finally {
      chmodSync(instructionsPath, 0o644);
      chmodSync(claudeDirectory, 0o755);
    }

    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "release-1.2.3-linux-x64")
    );
  });

  it("leaves the new Release install active on Codiff failure after activation", async () => {
    const sandbox = makeTempDir("release-install-codiff-failure");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const release = prepareReleaseBundle(sandbox, { platform: "macos-arm64" });

    await expect(
      activateRelease({
        bundleRoot: release.bundleRoot,
        home,
        monkeHome,
        runtime: {
          architecture: "arm64",
          env: {
            PATH: path.join(sandbox, "empty-bin")
          },
          platform: "darwin"
        },
        sandbox
      })
    ).rejects.toThrow(/Release install is active[\s\S]*Retry with: mt install-dependencies/u);

    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "release-1.2.3-macos-arm64")
    );
  });

  it("rejects a manifest whose Codiff minimum cannot be consumed", () => {
    const installRoot = makeTempDir("invalid-install-manifest");
    writeFileSync(
      path.join(installRoot, "install-manifest.json"),
      JSON.stringify({
        createdAt: "2026-08-20T12:34:56.000Z",
        createdBy: "bun run install:local",
        installId: "local-invalid",
        installKind: "local",
        minimumCodiffVersion: "newest",
        platform: "darwin-arm64",
        schemaVersion: 1,
        sourceCheckout: installRoot,
        sourceCommit: "0123456789abcdef0123456789abcdef01234567",
        sourceDirty: false,
        toolBuildIdentity: "local+0123456"
      })
    );

    expect(() => loadToolInstall(installRoot)).toThrow(/minimumCodiffVersion/u);
  });

  it("atomically activates a self-describing install behind the stable command during Local install refresh", async () => {
    const sandbox = makeTempDir("local-install-activation");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const sourceCheckout = path.join(sandbox, "source");
    prepareSource(sourceCheckout);
    let lockObserved = false;

    await activateLocal({
      dirty: true,
      home,
      installId: "local-first",
      monkeHome,
      onMutationOutput() {
        lockObserved ||= existsSync(path.join(monkeHome, "locks", "installation.lock"));
      },
      sourceCheckout
    });

    const installRoot = path.join(monkeHome, "installs", "local-first");
    const activePointer = path.join(monkeHome, "current");
    const stableCommand = path.join(home, ".local", "bin", "mt");
    expect(readlinkSync(activePointer)).toBe(path.join("installs", "local-first"));
    expect(readlinkSync(stableCommand)).toBe(path.join(monkeHome, "current", "mt"));
    expect(realpathSync(stableCommand)).toBe(path.join(installRoot, "mt"));

    expect(
      JSON.parse(readFileSync(path.join(installRoot, "install-manifest.json"), "utf-8"))
    ).toStrictEqual({
      createdAt: "2026-08-20T12:34:56.000Z",
      createdBy: "bun run install:local",
      installId: "local-first",
      installKind: "local",
      minimumCodiffVersion: "1.14.0",
      platform: "darwin-arm64",
      schemaVersion: 1,
      sourceCheckout,
      sourceCommit: "0123456789abcdef0123456789abcdef01234567",
      sourceDirty: true,
      toolBuildIdentity: "local+0123456-dirty"
    });
    expect(loadGlobalMonkeConfig(monkeHome)).toStrictEqual({
      skillInstallPreference: { targets: [{ kind: "codex" }] },
      version: 1
    });
    expect(readlinkSync(path.join(home, ".codex", "skills", "monke-tools", "internal"))).toBe(
      path.join(sourceCheckout, "skills", "internal")
    );
    expect(readlinkSync(path.join(home, ".codex", "skills", "monke-tools", "references"))).toBe(
      path.join(sourceCheckout, "skills", "references")
    );
    expect(existsSync(path.join(home, ".zshrc"))).toBe(true);
    expect(existsSync(path.join(home, ".bashrc"))).toBe(false);
    expect(lockObserved).toBe(true);
    expect(existsSync(path.join(monkeHome, "locks", "installation.lock"))).toBe(false);
  });

  it("rejects a staged mt without execute permission during Local install refresh", async () => {
    const sandbox = makeTempDir("local-install-not-executable");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const sourceCheckout = path.join(sandbox, "source");
    prepareSource(sourceCheckout);

    await expect(
      activateLocal({
        executableMode: 0o644,
        home,
        installId: "local-not-executable",
        monkeHome,
        sourceCheckout
      })
    ).rejects.toThrow("Staged mt executable is not executable");
    expect(existsSync(path.join(monkeHome, "current"))).toBe(false);
  });

  it("identifies a missing installer during Release install activation", async () => {
    const sandbox = makeTempDir("release-install-missing-installer");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const release = prepareReleaseBundle(sandbox);
    rmSync(path.join(release.bundleRoot, "install.sh"));

    await expect(
      activateRelease({
        bundleRoot: release.bundleRoot,
        home,
        monkeHome,
        sandbox
      })
    ).rejects.toThrow("Release installer is missing");
    expect(existsSync(path.join(monkeHome, "current"))).toBe(false);
  });

  it("leaves no staged copy when the Release install is already active", async () => {
    const sandbox = makeTempDir("release-install-already-active");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const { bundleRoot } = prepareReleaseBundle(sandbox);

    const activate = () =>
      activateRelease({ args: ["--targets", "codex"], bundleRoot, home, monkeHome, sandbox });

    await activate();
    const stagingRoot = path.join(monkeHome, "install-staging");
    mkdirSync(stagingRoot, { recursive: true });

    await expect(activate()).rejects.toThrow("release-1.2.3-linux-x64 is already active");

    expect(readdirSync(stagingRoot)).toStrictEqual([]);
    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "release-1.2.3-linux-x64")
    );
  });

  it("rejects a manifest outside the selected catalog identity during Release install activation", async () => {
    const sandbox = makeTempDir("release-install-catalog-mismatch");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const release = prepareReleaseBundle(sandbox);

    await expect(
      activateRelease({
        bundleRoot: release.bundleRoot,
        home,
        monkeHome,
        runtime: {
          env: {
            MONKE_TOOLS_EXPECTED_ARTIFACT_NAME: release.manifest.artifactName,
            MONKE_TOOLS_EXPECTED_RELEASE_TAG: release.manifest.releaseTag,
            MONKE_TOOLS_EXPECTED_RELEASE_VERSION: release.manifest.releaseVersion,
            MONKE_TOOLS_EXPECTED_SOURCE_COMMIT: "f".repeat(40)
          }
        },
        sandbox
      })
    ).rejects.toThrow("does not match the selected GitHub Release");
    expect(existsSync(monkeHome)).toBe(false);
  });

  it.each(["mt", "monke"])(
    "keeps the user's own ~/.local/bin/%s file and refuses activation",
    async (command) => {
      const sandbox = makeTempDir("local-install-own-command");
      const home = path.join(sandbox, "home");
      const monkeHome = path.join(sandbox, "monke-home");
      const sourceCheckout = path.join(sandbox, "source");
      const ownScript = path.join(home, ".local", "bin", command);
      prepareSource(sourceCheckout);
      write(path.dirname(ownScript), command, "my own script\n");

      await expect(
        activateLocal({ home, installId: "local-first", monkeHome, sourceCheckout })
      ).rejects.toThrow(`Refusing to replace ${ownScript}`);

      expect(readFileSync(ownScript, "utf-8")).toBe("my own script\n");
      expect(existsSync(path.join(monkeHome, "current"))).toBe(false);
    }
  );

  it("rejects an unwritable stable command destination during Local install refresh before activation", async () => {
    const sandbox = makeTempDir("local-install-stable-command-preflight");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const sourceCheckout = path.join(sandbox, "source");
    prepareSource(sourceCheckout);
    mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    chmodSync(path.join(home, ".local", "bin"), 0o555);

    await expect(
      activateLocal({ home, installId: "local-no-command", monkeHome, sourceCheckout })
    ).rejects.toThrow("Stable command destination is not writable and searchable");
    expect(existsSync(path.join(monkeHome, "current"))).toBe(false);
    expect(existsSync(path.join(monkeHome, "installs", "local-no-command"))).toBe(false);
    chmodSync(path.join(home, ".local", "bin"), 0o755);
  });

  it("replaces a Release install and keeps its post-activation target selection during Local refresh", async () => {
    const sandbox = makeTempDir("release-to-local-refresh");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const sourceCheckout = path.join(sandbox, "source");
    const release = prepareReleaseBundle(sandbox);
    prepareSource(sourceCheckout);
    const releaseInstall = path.join(monkeHome, "installs", "release-1.2.3-linux-x64");
    const projection = path.join(home, ".cursor", "skills", "monke-tools", "internal");
    let activeWhenPrompted = false;

    await activateRelease({
      args: ["--interactive"],
      bundleRoot: release.bundleRoot,
      home,
      monkeHome,
      runtime: {
        multiSelectValues: [["cursor"]],
        onMultiSelect() {
          activeWhenPrompted = existsSync(path.join(monkeHome, "current"));
        }
      },
      sandbox
    });
    expect(activeWhenPrompted).toBe(true);
    expect(readlinkSync(projection)).toBe(path.join(releaseInstall, "skills", "internal"));

    await activateLocal({
      home,
      installId: "local-after-release",
      monkeHome,
      sourceCheckout,
      targetKinds: []
    });

    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "local-after-release")
    );
    expect(existsSync(releaseInstall)).toBe(true);
    expect(loadGlobalMonkeConfig(monkeHome)).toStrictEqual({
      skillInstallPreference: { targets: [{ kind: "cursor" }] },
      version: 1
    });
    expect(readlinkSync(projection)).toBe(path.join(sourceCheckout, "skills", "internal"));
  });

  it("prints Monke home with mt home while the Installation mutation lock is held", async () => {
    const sandbox = makeTempDir("ordinary-command-installation-lock");
    const monkeHome = path.join(sandbox, "monke-home");
    const lockPath = path.join(monkeHome, "locks", "installation.lock");
    mkdirSync(path.dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ acquiredAt: Date.now(), pid: process.pid }), "utf-8");
    let stdout = "";

    await runCliAsync(
      ["home"],
      createTestRuntime({
        cwd: sandbox,
        env: { HOME: path.join(sandbox, "home"), MONKE_HOME: monkeHome },
        onStderr() {},
        onStdout(text) {
          stdout += text;
        }
      })
    );

    expect(stdout).toBe(`${monkeHome}\n`);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("keeps the stable command link and a single predecessor across failed and successful Local refreshes", async () => {
    const sandbox = makeTempDir("local-install-retention");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const sourceCheckout = path.join(sandbox, "source");
    prepareSource(sourceCheckout);

    await activateLocal({ home, installId: "local-first", monkeHome, sourceCheckout });
    const stableCommand = path.join(home, ".local", "bin", "mt");
    const originalStableLink = lstatSync(stableCommand);
    const unvalidatedInstall = path.join(monkeHome, "installs", "manual-install");
    const externalDirectory = path.join(sandbox, "external");
    mkdirSync(unvalidatedInstall);
    mkdirSync(externalDirectory);
    symlinkSync(externalDirectory, path.join(monkeHome, "installs", "release-external"), "dir");
    cpSync(
      path.join(monkeHome, "installs", "local-first"),
      path.join(monkeHome, "install-backups", "local-first"),
      { recursive: true }
    );
    writeCollisionRecovery(path.join(monkeHome, "install-backups", "local-first"), null);
    await activateLocal({ home, installId: "local-second", monkeHome, sourceCheckout });

    const missingStage = path.join(monkeHome, "install-staging", "local-missing");

    await expect(
      runCliAsync(
        [
          "activate-local-install",
          missingStage,
          sourceCheckout,
          "--install-id",
          "local-missing",
          "--source-commit",
          "0123456789abcdef0123456789abcdef01234567",
          "--created-at",
          "2026-08-20T12:34:56.000Z",
          "--platform",
          "darwin-arm64",
          "--targets",
          "codex"
        ],
        createTestRuntime({
          architecture: "x64",
          cwd: sourceCheckout,
          env: {
            HOME: home,
            MONKE_HOME: monkeHome,
            PATH: "/usr/bin:/bin",
            SHELL: "/bin/zsh"
          },
          onStderr() {},
          onStdout() {},
          platform: "linux",
          toolBuildIdentity: "local+0123456"
        })
      )
    ).rejects.toThrow(/Staged Local tool install is not a real directory/u);

    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "local-second")
    );
    expect(existsSync(path.join(monkeHome, "installs", "local-first"))).toBe(true);
    expect(existsSync(path.join(monkeHome, "installs", "local-second"))).toBe(true);

    await activateLocal({ home, installId: "local-third", monkeHome, sourceCheckout });

    expect(readlinkSync(stableCommand)).toBe(path.join(monkeHome, "current", "mt"));
    expect(lstatSync(stableCommand).ino).toBe(originalStableLink.ino);
    expect(existsSync(path.join(monkeHome, "installs", "local-first"))).toBe(false);
    expect(existsSync(path.join(monkeHome, "installs", "local-second"))).toBe(true);
    expect(existsSync(path.join(monkeHome, "installs", "local-third"))).toBe(true);
    expect(existsSync(path.join(monkeHome, "install-backups"))).toBe(false);
    expect(existsSync(unvalidatedInstall)).toBe(true);
    expect(lstatSync(path.join(monkeHome, "installs", "release-external")).isSymbolicLink()).toBe(
      true
    );
  });

  it("preflights predictable Skill collisions during Local install refresh before activation", async () => {
    const sandbox = makeTempDir("local-install-projection-preflight");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const sourceCheckout = path.join(sandbox, "source");
    prepareSource(sourceCheckout);
    await activateLocal({ home, installId: "local-first", monkeHome, sourceCheckout });
    mkdirSync(path.join(home, ".cursor", "skills", "monke-tools", "internal"), {
      recursive: true
    });

    await expect(
      activateLocal({
        home,
        installId: "local-collision",
        monkeHome,
        sourceCheckout,
        targetKinds: ["cursor"]
      })
    ).rejects.toThrow(/destination preflight failed[\s\S]*non-managed Skill folder/u);

    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "local-first")
    );
    expect(existsSync(path.join(monkeHome, "installs", "local-collision"))).toBe(false);
  });

  it.each(["personal target", "owned duplicate", "removed bundled import"] as const)(
    "preflights the retained registry for a %s during Local install refresh",
    async (scenario) => {
      const sandbox = makeTempDir("local-install-registry-preflight");
      const home = path.join(sandbox, "home");
      const monkeHome = path.join(sandbox, "monke-home");
      const sourceCheckout = path.join(sandbox, "source");
      prepareSource(sourceCheckout);
      await activateLocal({
        home,
        installId: "local-first",
        monkeHome,
        sourceCheckout,
        targetKinds: ["claude"]
      });
      const personal = path.join(sandbox, "personal");
      write(
        personal,
        "personal/SKILL.md",
        "---\nname: personal\ndescription: Personal skill\n---\nPersonal instructions.\n"
      );

      const runtime = createTestRuntime({
        cwd: sandbox,
        env: { HOME: home, MONKE_HOME: monkeHome },
        onStderr() {},
        onStdout() {}
      });

      await runCliAsync(["skills", "add", personal], runtime);
      const registryLink = path.join(monkeHome, "skill-registry/skills/internal");
      const previousLink = readlinkSync(registryLink);
      const candidate = path.join(sandbox, "candidate");
      prepareSource(candidate);

      if (scenario === "removed bundled import") {
        // The registry's selection is authoritative, even when the candidate still bundles this slug.
        write(
          candidate,
          "skills/imported/obsolete/SKILL.md",
          "---\nname: obsolete\n---\nBundled skill.\n"
        );
        write(home, ".claude/skills/obsolete/SKILL.md", "User-owned obsolete skill.\n");
      }

      if (scenario === "personal target") {
        rmSync(path.join(home, ".claude/skills/personal"));
        write(home, ".claude/skills/personal/SKILL.md", "User-owned personal skill.\n");
      } else if (scenario === "owned duplicate") {
        write(
          candidate,
          "skills/internal/personal/SKILL.md",
          "---\nname: personal\n---\nNew owned skill.\n"
        );
      }

      const protectedEntry = path.join(
        home,
        ".claude/skills",
        scenario === "removed bundled import" ? "obsolete" : "personal",
        "SKILL.md"
      );

      const protectedBytes = readFileSync(protectedEntry, "utf-8");
      let outcome = "activated";

      try {
        await activateLocal({
          home,
          installId: "local-collision",
          monkeHome,
          sourceCheckout: candidate,
          targetKinds: ["claude"]
        });
      } catch (cause) {
        outcome = errorMessage(ThrownValueSchema.parse(cause));
      }

      const succeeds = scenario === "removed bundled import";
      expect(outcome).toMatch(succeeds ? /^activated$/u : /preflight failed/u);
      expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
        path.join("installs", succeeds ? "local-collision" : "local-first")
      );
      expect(readlinkSync(registryLink)).toBe(
        succeeds ? path.join(candidate, "skills/internal") : previousLink
      );
      expect(existsSync(path.join(monkeHome, "installs/local-collision"))).toBe(succeeds);
      expect(readFileSync(protectedEntry, "utf-8")).toBe(protectedBytes);
    }
  );

  it.each(["retained imports", "provider collision", "registry collision"] as const)(
    "reconciles a newly bundled source with %s during Local install refresh",
    async (scenario) => {
      const sandbox = makeTempDir("local-install-new-bundle");
      const home = path.join(sandbox, "home");
      const monkeHome = path.join(sandbox, "monke-home");
      const sourceCheckout = path.join(sandbox, "source");
      prepareSource(sourceCheckout);
      await activateLocal({ home, installId: "local-first", monkeHome, sourceCheckout });
      const personal = path.join(sandbox, "personal-source");
      write(personal, "personal/SKILL.md", "---\nname: personal\n---\nPersonal instructions.\n");

      const runtime = createTestRuntime({
        cwd: sandbox,
        env: { HOME: home, MONKE_HOME: monkeHome },
        onStderr() {},
        onStdout() {}
      });

      await runCliAsync(["skills", "add", personal, "--link", "--command", "exit 42"], runtime);
      await runCliAsync(
        ["skills", "policy", "personal-source", "--model-invocation", "deny"],
        runtime
      );
      const registry = path.join(monkeHome, "skill-registry");
      const accepted = readImportRecipeStore(registry);
      const slug = scenario === "registry collision" ? "personal" : "bundled";
      const skills = [{ kind: "skill" as const, selector: slug, slug }];
      write(
        sourceCheckout,
        `skills/imported/${slug}/SKILL.md`,
        `---\nname: ${slug}\n---\nBundled instructions.\n`
      );
      writeRepoImportRecipeStore(sourceCheckout, {
        recipes: [
          {
            commit: "0".repeat(40),
            skills,
            source: "https://example.com/bundled"
          }
        ],
        version: 4
      });

      for (const recipe of readImportRecipeStore(sourceCheckout).recipes) {
        rememberRestoredRecipe(sourceCheckout, recipe);
      }

      if (scenario === "provider collision") {
        write(home, ".claude/skills/bundled/SKILL.md", "User-owned skill.\n");
      }

      let outcome = "activated";

      try {
        await activateLocal({
          home,
          installId: "local-second",
          monkeHome,
          sourceCheckout,
          targetKinds: ["claude", "codex", "cursor"]
        });
      } catch (cause) {
        outcome = errorMessage(ThrownValueSchema.parse(cause));
      }

      const succeeds = scenario === "retained imports";
      expect(outcome).toMatch(
        succeeds
          ? /^activated$/u
          : scenario === "provider collision"
            ? /preflight failed/u
            : /owned by both/u
      );
      const { recipes } = readImportRecipeStore(registry);
      expect(
        recipes.filter((recipe) => recipe.source !== "https://example.com/bundled")
      ).toStrictEqual(accepted.recipes);
      expect(
        recipes.filter((recipe) => recipe.source === "https://example.com/bundled")
      ).toStrictEqual(
        succeeds ? [{ commit: "0".repeat(40), skills, source: "https://example.com/bundled" }] : []
      );
      expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
        succeeds ? "installs/local-second" : "installs/local-first"
      );
      expect(realpathSync(path.join(home, ".codex/skills/monke-tools/imported/personal"))).toBe(
        path.join(personal, "personal")
      );
      expect(readFileSync(path.join(personal, "personal/SKILL.md"), "utf-8")).toContain(
        "disable-model-invocation: true"
      );

      for (const relative of [
        ".claude/skills",
        ".codex/skills/monke-tools/imported",
        ".cursor/skills/monke-tools/imported"
      ]) {
        const entry = path.join(home, relative, "bundled/SKILL.md");
        const contents = existsSync(entry) ? readFileSync(entry, "utf-8") : "";
        expect(contents).toBe(
          succeeds
            ? "---\nname: bundled\n---\nBundled instructions.\n"
            : scenario === "provider collision" && relative === ".claude/skills"
              ? "User-owned skill.\n"
              : ""
        );
      }
    }
  );

  it.each(["managed", "linked", "owned", "retained-owned", "rewritten"] as const)(
    "checks the proposed %s consumer during bundled reference replacement",
    async (consumer) => {
      const sandbox = makeTempDir("bundled-reference-consumer");
      const home = path.join(sandbox, "home");
      const monkeHome = path.join(sandbox, "monke-home");
      const sourceCheckout = path.join(sandbox, "source");
      const candidate = path.join(sandbox, "candidate");
      const source = "https://example.com/bundled";
      const reference = { kind: "reference" as const, selector: "base", slug: "base" };
      const dependent = "---\nname: retained\n---\nLoad ../../references/imported/base/MAIN.md.\n";
      const ownedFolder = consumer === "retained-owned" ? "skills/codex" : "skills/internal";
      prepareSource(sourceCheckout);

      if (consumer === "owned" || consumer === "retained-owned" || consumer === "rewritten") {
        write(sourceCheckout, `${ownedFolder}/retained/SKILL.md`, dependent);
      }

      write(sourceCheckout, "skills/references/imported/base/MAIN.md", "Accepted base.\n");
      write(sourceCheckout, "skills/references/imported/base/guide.txt", "Supporting guidance.\n");
      writeRepoImportRecipeStore(sourceCheckout, {
        recipes: [{ commit: "0".repeat(40), skills: [reference], source }],
        version: 4
      });

      for (const recipe of readImportRecipeStore(sourceCheckout).recipes) {
        rememberRestoredRecipe(sourceCheckout, recipe);
      }

      await activateLocal({ home, installId: "local-first", monkeHome, sourceCheckout });

      const runtime = createTestRuntime({
        cwd: sandbox,
        env: { HOME: home, MONKE_HOME: monkeHome },
        onStderr() {},
        onStdout() {}
      });

      await runCliAsync(["skills", "list"], runtime);
      const registry = path.join(monkeHome, "skill-registry");

      const privateRecipe = {
        commit: "1".repeat(40),
        skills: [{ kind: "skill" as const, selector: "retained", slug: "retained" }],
        source: "https://example.com/private"
      };

      const linked = path.join(sandbox, "private");

      if (consumer === "managed") {
        write(registry, "skills/imported/retained/SKILL.md", dependent);
        writeImportRecipeStore(registry, {
          ...readImportRecipeStore(registry),
          recipes: [...readImportRecipeStore(registry).recipes, privateRecipe]
        });
        rememberRestoredRecipe(registry, privateRecipe);
      } else if (consumer === "linked") {
        write(linked, "retained/SKILL.md", dependent);
        await runCliAsync(["skills", "add", linked, "--link"], runtime);
      }

      await runInstallSkillsLocked(runtime, sourceCheckout);
      const lock = readFileSync(path.join(registry, "skills.lock.json"), "utf-8");
      const marker = readFileSync(path.join(registry, "skills/.monke-restored.json"), "utf-8");

      prepareSource(candidate);

      if (consumer === "owned" || consumer === "rewritten") {
        write(
          candidate,
          "skills/internal/retained/SKILL.md",
          consumer === "owned" ? dependent : "---\nname: retained\n---\nSelf-contained guidance.\n"
        );
      }

      write(candidate, "skills/imported/base/SKILL.md", "---\nname: base\n---\nNew skill.\n");
      writeRepoImportRecipeStore(candidate, {
        recipes: [{ commit: "0".repeat(40), skills: [{ ...reference, kind: "skill" }], source }],
        version: 4
      });

      for (const recipe of readImportRecipeStore(candidate).recipes) {
        rememberRestoredRecipe(candidate, recipe);
      }

      const succeeds = consumer === "rewritten";

      const expected = succeeds
        ? /^accepted$/u
        : /Cannot replace Imported reference base; it is used by .*retained\/SKILL.md/u;

      const outcome = await activateLocal({
        home,
        installId: "local-second",
        monkeHome,
        sourceCheckout: candidate
      })
        .then(() => "accepted")
        .catch((cause: unknown) => errorMessage(ThrownValueSchema.parse(cause)));

      expect(outcome).toMatch(expected);

      const refreshed = await runInstallSkillsLocked(runtime, candidate)
        .then(() => "accepted")
        .catch((cause: unknown) => errorMessage(ThrownValueSchema.parse(cause)));

      expect(refreshed).toMatch(expected);
      let followed = "accepted";

      try {
        followBundledImports(runtime, registry, candidate);
      } catch (cause) {
        followed = errorMessage(ThrownValueSchema.parse(cause));
      }

      expect(followed).toMatch(expected);
      expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
        succeeds ? "installs/local-second" : "installs/local-first"
      );
      expect(readFileSync(path.join(registry, "skills.lock.json"), "utf-8") === lock).toBe(
        !succeeds
      );
      expect(
        readFileSync(path.join(registry, "skills/.monke-restored.json"), "utf-8") === marker
      ).toBe(!succeeds);
      const entry = succeeds ? "imported/base/SKILL.md" : "references/imported/base/MAIN.md";
      const contents = succeeds ? "---\nname: base\n---\nNew skill.\n" : "Accepted base.\n";
      expect(readFileSync(path.join(registry, "skills", entry), "utf-8")).toBe(contents);
      expect(readFileSync(path.join(home, ".codex/skills/monke-tools", entry), "utf-8")).toBe(
        contents
      );
      const support = path.join(registry, "skills/references/imported/base/guide.txt");
      expect(existsSync(support) ? readFileSync(support, "utf-8") : undefined).toBe(
        succeeds ? undefined : "Supporting guidance.\n"
      );
      expect(existsSync(path.join(registry, "skills/imported/base"))).toBe(succeeds);
      expect(
        readdirSync(registry).filter((name) => name.startsWith(".monke-guidance-backup-"))
      ).toStrictEqual([]);

      const retainedSource =
        consumer === "linked"
          ? path.join(linked, "retained/SKILL.md")
          : consumer === "managed"
            ? path.join(registry, "skills/imported/retained/SKILL.md")
            : path.join(sourceCheckout, ownedFolder, "retained/SKILL.md");

      expect(readFileSync(retainedSource, "utf-8")).toBe(dependent);
    }
  );

  it.each(["unnarrowed", "narrowed", "repinned", "interrupted"] as const)(
    "follows publisher changes to a %s retained bundled source during Local install refresh",
    async (retained) => {
      const sandbox = makeTempDir("local-install-bundled-changes");
      const home = path.join(sandbox, "home");
      const monkeHome = path.join(sandbox, "monke-home");
      const sourceCheckout = path.join(sandbox, "source");
      const source = "https://example.com/bundled";
      const skill = (slug: string) => ({ kind: "skill" as const, selector: slug, slug });

      const reference = {
        kind: "reference" as const,
        selector: "engineering/diagnose",
        slug: "diagnose"
      };

      const repinned = retained === "repinned" || retained === "interrupted";
      prepareSource(sourceCheckout);

      const publish = (
        skills: { kind: "reference" | "skill"; selector: string; slug: string }[],
        commit = "0".repeat(40)
      ) => {
        writeRepoImportRecipeStore(sourceCheckout, {
          recipes: [{ commit, skills, source }],
          version: 4
        });

        for (const recipe of readImportRecipeStore(sourceCheckout).recipes) {
          rememberRestoredRecipe(sourceCheckout, recipe);
        }
      };

      write(
        sourceCheckout,
        "skills/imported/diagnose/SKILL.md",
        "---\nname: diagnose\n---\nUpstream.\n"
      );
      write(sourceCheckout, "skills/imported/tidy/SKILL.md", "---\nname: tidy\n---\nTidy.\n");
      publish([skill("diagnose"), skill("tidy")]);
      await activateLocal({
        home,
        installId: "local-first",
        monkeHome,
        sourceCheckout,
        targetKinds: ["claude"]
      });
      // Seed the global registry with the original recipes before changing the publisher.
      await runCliAsync(
        ["skills", "list"],
        createTestRuntime({
          cwd: sandbox,
          env: { HOME: home, MONKE_HOME: monkeHome },
          onStderr() {},
          onStdout() {}
        })
      );
      const registry = path.join(monkeHome, "skill-registry");

      if (retained === "narrowed") {
        const store = readImportRecipeStore(registry);
        writeImportRecipeStore(registry, {
          ...store,
          recipes: store.recipes.map((recipe) => ({ ...recipe, selection: ["diagnose", "tidy"] }))
        });
      }

      rmSync(path.join(sourceCheckout, "skills/imported/diagnose"), { recursive: true });
      write(sourceCheckout, "skills/references/imported/diagnose/MAIN.md", "Bundled.\n");
      write(sourceCheckout, "skills/imported/teach/SKILL.md", "---\nname: teach\n---\nTeach.\n");
      write(
        sourceCheckout,
        "skills/internal/diagnose/SKILL.md",
        "---\nname: diagnose\n---\nWrap.\n"
      );
      publish([reference, skill("teach"), skill("tidy")], (repinned ? "1" : "0").repeat(40));

      if (retained === "interrupted") {
        // A failed installation converted the skill before recording the reference.
        rmSync(path.join(registry, "skills/imported/diagnose"), { recursive: true });
        write(registry, "skills/references/imported/diagnose/MAIN.md", "Upstream.\n");
      }

      await activateLocal({
        home,
        installId: "local-second",
        monkeHome,
        sourceCheckout,
        targetKinds: ["claude"]
      });

      const [recipe] = readImportRecipeStore(registry).recipes;
      expect(recipe?.commit).toBe("0".repeat(40));
      expect(recipe?.skills).toStrictEqual(
        retained === "unnarrowed"
          ? readImportRecipeStore(sourceCheckout).recipes[0]?.skills
          : [repinned ? { ...reference, selector: "diagnose" } : reference, skill("tidy")]
      );
      expect(existsSync(path.join(registry, "skills/imported/diagnose"))).toBe(false);
      expect(readFileSync(path.join(home, ".claude/skills/diagnose/SKILL.md"), "utf-8")).toContain(
        "Wrap."
      );
      // Another pin's bundled bytes would misstate the retained recipe.
      expect(
        readFileSync(path.join(home, ".claude/references/imported/diagnose/MAIN.md"), "utf-8")
      ).toBe(repinned ? "Upstream.\n" : "Bundled.\n");
      expect(existsSync(path.join(home, ".claude/skills/teach"))).toBe(retained === "unnarrowed");
    }
  );

  it.each(["narrowed", "repinned"] as const)(
    "links bundled references that a %s retained source lacks during Local install refresh",
    async (retained) => {
      const sandbox = makeTempDir("local-install-bundled-reference-fallback");
      const home = path.join(sandbox, "home");
      const monkeHome = path.join(sandbox, "monke-home");
      const sourceCheckout = path.join(sandbox, "source");
      const source = "https://example.com/bundled";
      const tidy = { kind: "skill" as const, selector: "tidy", slug: "tidy" };
      const reference = (slug: string) => ({ kind: "reference" as const, selector: slug, slug });
      prepareSource(sourceCheckout);

      const publish = (
        skills: { kind: "reference" | "skill"; selector: string; slug: string }[]
      ) => {
        writeRepoImportRecipeStore(sourceCheckout, {
          recipes: [{ commit: (retained === "repinned" ? "1" : "0").repeat(40), skills, source }],
          version: 4
        });

        for (const recipe of readImportRecipeStore(sourceCheckout).recipes) {
          rememberRestoredRecipe(sourceCheckout, recipe);
        }
      };

      write(sourceCheckout, "skills/imported/tidy/SKILL.md", "---\nname: tidy\n---\nTidy.\n");
      write(sourceCheckout, "skills/references/imported/retained/MAIN.md", "Retained.\n");
      publish([tidy, reference("retained")]);
      await activateLocal({
        home,
        installId: "local-first",
        monkeHome,
        sourceCheckout,
        targetKinds: ["claude"]
      });
      await runCliAsync(
        ["skills", "list"],
        createTestRuntime({
          cwd: sandbox,
          env: { HOME: home, MONKE_HOME: monkeHome },
          onStderr() {},
          onStdout() {}
        })
      );
      const registry = path.join(monkeHome, "skill-registry");
      const store = readImportRecipeStore(registry);

      writeImportRecipeStore(registry, {
        ...store,
        recipes: store.recipes.map((recipe) =>
          retained === "narrowed"
            ? { ...recipe, selection: ["tidy", "retained"] }
            : { ...recipe, commit: "0".repeat(40) }
        )
      });
      const retainedRecipes = readImportRecipeStore(registry).recipes;

      write(sourceCheckout, "skills/references/imported/checklist/MAIN.md", "Checklist.\n");
      write(sourceCheckout, "skills/references/imported/retained/MAIN.md", "Publisher.\n");
      write(
        sourceCheckout,
        "skills/internal/review/SKILL.md",
        "---\nname: review\n---\nUse [the checklist](../../references/imported/checklist/MAIN.md).\n"
      );
      publish([tidy, reference("retained"), reference("checklist")]);
      await activateLocal({
        home,
        installId: "local-second",
        monkeHome,
        sourceCheckout,
        targetKinds: ["claude"]
      });

      const linked = path.join(
        home,
        ".claude/skills/review",
        "../../references/imported/checklist"
      );

      expect(readFileSync(path.join(linked, "MAIN.md"), "utf-8")).toBe("Checklist.\n");
      expect(
        readFileSync(path.join(home, ".claude/references/imported/retained/MAIN.md"), "utf-8")
      ).toBe("Retained.\n");
      expect(readImportRecipeStore(registry).recipes).toStrictEqual(retainedRecipes);
      pruneImportedGuidance(
        registry,
        retainedRecipes.flatMap((recipe) => recipe.skills)
      );
      expect(readFileSync(path.join(linked, "MAIN.md"), "utf-8")).toBe("Checklist.\n");
      const snapshot = path.join(sandbox, "snapshot");
      snapshotSkillGuidance(registry, snapshot);
      expect(readdirSync(path.join(snapshot, "skills/references/imported"))).toStrictEqual([
        "retained"
      ]);

      rmSync(path.join(sourceCheckout, "skills/references/imported/checklist"), {
        recursive: true
      });
      rmSync(path.join(sourceCheckout, "skills/internal/review"), { recursive: true });
      publish([tidy, reference("retained")]);
      await activateLocal({
        home,
        installId: "local-third",
        monkeHome,
        sourceCheckout,
        targetKinds: ["claude"]
      });

      expect(
        lstatSync(path.join(registry, "skills/references/imported/checklist"), {
          throwIfNoEntry: false
        })
      ).toBeUndefined();
    }
  );

  it("completes guidance during Local install activation and reports both shell and Codiff failures", async () => {
    const sandbox = makeTempDir("local-install-codiff-failure");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const sourceCheckout = path.join(sandbox, "source");
    const installId = "local-codiff-failure";
    const stagedInstall = prepareStagedInstall(monkeHome, installId);
    prepareSource(sourceCheckout);
    mkdirSync(path.join(home, ".zshrc"), { recursive: true });

    await expect(
      runCliAsync(
        [
          "activate-local-install",
          stagedInstall,
          sourceCheckout,
          "--install-id",
          installId,
          "--source-commit",
          "0123456789abcdef0123456789abcdef01234567",
          "--created-at",
          "2026-08-20T12:34:56.000Z",
          "--platform",
          "darwin-arm64",
          "--targets",
          "codex"
        ],
        createTestRuntime({
          architecture: "arm64",
          cwd: sourceCheckout,
          env: {
            HOME: home,
            MONKE_HOME: monkeHome,
            PATH: path.join(sandbox, "empty-bin"),
            SHELL: "/bin/zsh"
          },
          onStderr() {},
          onStdout() {},
          platform: "darwin",
          toolBuildIdentity: "local+0123456"
        })
      )
    ).rejects.toThrow(
      /Local tool install is active[\s\S]*Retry with: '[^']+\/\.local\/bin\/mt' shell install --binary '[^']+\/\.local\/bin\/mt'[\s\S]*Retry with: mt install-dependencies/u
    );

    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(path.join("installs", installId));
    expect(existsSync(path.join(monkeHome, "installs", installId, "mt"))).toBe(true);
    expect(
      existsSync(
        path.join(
          home,
          ".codex",
          "skills",
          "monke-tools",
          "internal",
          "monke-tools-core",
          "SKILL.md"
        )
      )
    ).toBe(true);
    expect(realpathSync(path.join(home, ".local", "bin", "mt"))).toBe(
      path.join(monkeHome, "installs", installId, "mt")
    );
  });

  it("reports the Active core and repair command on unexpected Local projection failure", async () => {
    const sandbox = makeTempDir("local-install-projection-failure");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const sourceCheckout = path.join(sandbox, "source");
    const installId = "local-projection-failure";
    prepareSource(sourceCheckout);
    let collisionInjected = false;

    const activation = activateLocal({
      home,
      installId,
      monkeHome,
      onMutationOutput() {
        if (collisionInjected || !existsSync(path.join(monkeHome, "current"))) {
          return;
        }

        if (readlinkSync(path.join(monkeHome, "current")) !== path.join("installs", installId)) {
          return;
        }

        mkdirSync(path.join(home, ".cursor", "skills", "monke-tools", "internal"), {
          recursive: true
        });
        collisionInjected = true;
      },
      sourceCheckout,
      targetKinds: ["cursor"]
    });

    await expect(activation).rejects.toThrow(
      /Local tool install is active[\s\S]*Retry with: mt skills configure/u
    );
    expect(collisionInjected).toBe(true);
    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(path.join("installs", installId));
  });

  it("fails a first Local install that has no terminal and no targets", async () => {
    const sandbox = makeTempDir("local-install-no-terminal");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const sourceCheckout = path.join(sandbox, "source");
    prepareSource(sourceCheckout);

    await expect(
      activateLocal({
        home,
        installId: "local-first",
        monkeHome,
        sourceCheckout,
        stdinIsTTY: false,
        targetKinds: []
      })
    ).rejects.toThrow(
      /Local tool install is active[\s\S]*No Skill install targets are saved[\s\S]*mt skills configure/u
    );

    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "local-first")
    );
  });

  it("refreshes saved targets when mt skills configure runs without a terminal", async () => {
    const sandbox = makeTempDir("skills-configure-no-terminal");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const sourceCheckout = path.join(sandbox, "source");
    prepareSource(sourceCheckout);
    await activateLocal({
      home,
      installId: "local-first",
      monkeHome,
      sourceCheckout,
      targetKinds: ["claude"]
    });
    write(sourceCheckout, "skills/internal/added/SKILL.md", "---\nname: added\n---\n");

    const runtime = createTestRuntime({
      cwd: sandbox,
      env: { HOME: home, MONKE_HOME: monkeHome },
      onMultiSelect() {
        throw new Error("mt skills configure must not prompt without a terminal");
      },
      onStderr() {},
      onStdout() {},
      stdinIsTTY: false
    });

    await runCliAsync(["skills", "configure"], runtime);

    expect(existsSync(path.join(home, ".claude", "skills", "added", "SKILL.md"))).toBe(true);
    expect(loadGlobalMonkeConfig(monkeHome).skillInstallPreference).toStrictEqual({
      targets: [{ kind: "claude" }]
    });

    saveGlobalMonkeConfig(monkeHome, { version: 1 });
    await expect(runCliAsync(["skills", "configure"], runtime)).rejects.toThrow(
      "No Skill install targets are saved"
    );
  });

  it("rejects a fixed install root in Skills Configure after it stops being Active", async () => {
    const sandbox = makeTempDir("local-install-configure");
    const home = path.join(sandbox, "home");
    const physicalRoot = path.join(sandbox, "physical-root");
    const aliasedRoot = path.join(sandbox, "aliased-root");
    mkdirSync(physicalRoot);
    symlinkSync(physicalRoot, aliasedRoot, "dir");
    const monkeHome = path.join(aliasedRoot, "monke-home");
    const firstSourceCheckout = path.join(sandbox, "first-source");
    const secondSourceCheckout = path.join(sandbox, "second-source");
    prepareSource(firstSourceCheckout);
    prepareSource(secondSourceCheckout);
    await activateLocal({
      home,
      installId: "local-first",
      monkeHome,
      sourceCheckout: firstSourceCheckout
    });
    const fixedToolAlias = path.join(sandbox, "fixed-tool-root");
    symlinkSync(
      path.join(physicalRoot, "monke-home", "installs", "local-first"),
      fixedToolAlias,
      "dir"
    );

    const runningCommand = createTestRuntime({
      cwd: sandbox,
      env: {
        HOME: home,
        MONKE_HOME: monkeHome
      },
      multiSelectValues: [["cursor"]],
      onStderr() {},
      onStdout() {},
      toolInstallRoot: fixedToolAlias
    });

    await activateLocal({
      home,
      installId: "local-second",
      monkeHome,
      sourceCheckout: secondSourceCheckout
    });

    await expect(runCliAsync(["skills", "configure"], runningCommand)).rejects.toThrow(
      /Active tool install changed[\s\S]*rerun the command/u
    );

    expect(loadGlobalMonkeConfig(monkeHome)).toStrictEqual({
      skillInstallPreference: { targets: [{ kind: "codex" }] },
      version: 1
    });
    expect(existsSync(path.join(home, ".cursor", "skills", "monke-tools"))).toBe(false);
  });
});
