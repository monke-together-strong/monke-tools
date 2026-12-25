import { ok } from "node:assert/strict";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";
import * as z from "zod";

import {
  readImportRecipeStore,
  writeRepoImportRecipeStore
} from "../scripts/skill-import-recipes.ts";
import { errorMessage, ThrownValueSchema } from "../src/errors.ts";
import { loadGlobalMonkeConfig, saveGlobalMonkeConfig } from "../src/global-config.ts";
import { runInstallSkillsLocked } from "../src/guidance-installation.ts";
import { runCliAsync } from "../src/index.ts";
import { preflightSkillRegistryInstall } from "../src/skill-registry-publication.ts";
import { createRepo, git, read, write, writeExecutable } from "./helpers.ts";
import { installGitImporter, registryFixture, writeSkill } from "./skill-registry-cli-fixtures.ts";

describe("Skill import registry CLI adoption", () => {
  it.each(["create", "adopt"] as const)(
    "keeps publication coherent for cold %s when recovery cleanup fails",
    async (action) => {
      const fixture = registryFixture();
      const recoveryPaths = new Set<string>();
      let stderr = "";
      fixture.runtime.writeStderr = (message) => {
        stderr += message;

        if (message.startsWith("Linked monke-tools skills")) {
          for (const name of readdirSync(fixture.monkeHome)) {
            if (name.startsWith(".monke-adopt-recovery-")) {
              const recovery = path.join(fixture.monkeHome, name);
              recoveryPaths.add(recovery);
              chmodSync(recovery, 0o500);
            }
          }
        }
      };

      const name = action === "create" ? "new-workflow" : "typography";

      try {
        await expect(
          runCliAsync(
            ["skills", action, action === "create" ? name : path.join(fixture.source, name)],
            fixture.runtime
          )
        ).resolves.toBeUndefined();
      } finally {
        for (const recovery of recoveryPaths) {
          chmodSync(recovery, 0o700);
        }
      }

      expect(stderr).toMatch(/published successfully.*could not remove recovery/u);
      const owner = path.join(fixture.monkeHome, "skill-sources", name, name);
      expect(read(owner, "SKILL.md")).toContain(`name: ${name}`);
      expect(readImportRecipeStore(fixture.registry).recipes[0]?.skills[0]?.slug).toBe(name);
      expect(realpathSync(path.join(fixture.installed.claude, name))).toBe(owner);
      expect(realpathSync(path.join(fixture.installed.codex, name))).toBe(owner);
      expect(realpathSync(path.join(fixture.installed.cursor, name))).toBe(owner);
      expect(existsSync(path.join(fixture.source, "typography"))).toBe(action === "create");
    }
  );

  it.each([
    { error: /use lowercase letters, digits, hyphens, or underscores/u, name: "InvalidName" },
    { error: /non-managed/u, name: "new-workflow" }
  ])("restores the absent registry after a cold create failure ($name)", async (scenario) => {
    const fixture = registryFixture();
    writeSkill(
      path.join(fixture.guidance, "skills/imported"),
      "bundled",
      "Bundled instructions.\n"
    );
    writeRepoImportRecipeStore(fixture.guidance, {
      recipes: [
        {
          skills: [{ kind: "skill", selector: "bundled", slug: "bundled" }],
          source: "example/bundled"
        }
      ],
      version: 4
    });
    const occupied = path.join(fixture.installed.claude, scenario.name);
    write(occupied, "SKILL.md", "User-owned instructions.\n");
    const preference = loadGlobalMonkeConfig(fixture.monkeHome);
    await expect(runCliAsync(["skills", "create", scenario.name], fixture.runtime)).rejects.toThrow(
      scenario.error
    );
    expect(existsSync(fixture.registry)).toBe(false);
    expect(existsSync(path.join(fixture.monkeHome, "skill-sources", scenario.name))).toBe(false);
    expect(loadGlobalMonkeConfig(fixture.monkeHome)).toStrictEqual(preference);
    expect(read(occupied, "SKILL.md")).toBe("User-owned instructions.\n");
  });

  it.each(["create", "adopt"] as const)(
    "rolls back %s on a required baseline failure before reporting success",
    async (action) => {
      const fixture = registryFixture();
      await runCliAsync(["skills", "list"], fixture.runtime);
      const previous = readImportRecipeStore(fixture.registry);
      const baseline = path.join(fixture.registry, ".monke-skill-baseline");
      rmSync(baseline, { recursive: true });
      writeFileSync(baseline, "Existing baseline obstruction.\n");
      const slug = action === "create" ? "new-workflow" : "typography";

      const request =
        action === "create"
          ? ["skills", "create", slug]
          : ["skills", "adopt", path.join(fixture.source, slug)];

      await expect(runCliAsync(request, fixture.runtime)).rejects.toThrow(/ENOTDIR/u);
      expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
      expect(read(fixture.source, "typography/SKILL.md")).toContain("Course instructions.");
      expect(readFileSync(baseline, "utf-8")).toBe("Existing baseline obstruction.\n");
      expect(existsSync(`${baseline}.tmp`)).toBe(false);
      const managed = path.join(fixture.monkeHome, "skill-sources", slug);
      expect(existsSync(managed)).toBe(false);
      expect(fixture.stdout()).not.toContain(managed);

      for (const target of Object.values(fixture.installed)) {
        expect(existsSync(path.join(target, slug))).toBe(false);
      }
    }
  );

  it("restores the only copy when adoption from a home path with a trailing slash fails", async () => {
    const fixture = registryFixture();
    await runCliAsync(["skills", "list"], fixture.runtime);
    const baseline = path.join(fixture.registry, ".monke-skill-baseline");
    rmSync(baseline, { recursive: true });
    writeFileSync(baseline, "Existing baseline obstruction.\n");
    writeSkill(fixture.installed.claude, "mine", "Only copy.\n");

    await expect(
      runCliAsync(["skills", "adopt", "~/.claude/skills/mine/"], fixture.runtime)
    ).rejects.toThrow(/ENOTDIR/u);
    expect(read(fixture.installed.claude, "mine/SKILL.md")).toContain("Only copy.");
  });

  it("does not report the registered slug unchanged for an independent protected copy in active guidance", async () => {
    const fixture = registryFixture("local");
    await runCliAsync(["skills", "create", "registered"], fixture.runtime);
    const owner = path.join(fixture.monkeHome, "skill-sources/registered/registered");

    const copy = path.join(fixture.guidance, "skills/personal/registered");
    cpSync(owner, copy, { recursive: true });
    const previous = readImportRecipeStore(fixture.registry);
    await expect(runCliAsync(["skills", "adopt", copy], fixture.runtime)).rejects.toThrow(
      /independent Skill copy inside managed storage/u
    );
    expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
    expect(read(copy, "SKILL.md")).toBe(read(owner, "SKILL.md"));
    expect(fixture.stdout()).not.toContain("Unchanged: registered");
    await runCliAsync(["skills", "adopt", owner], fixture.runtime);
    expect(fixture.stdout()).toContain("Unchanged: registered");
  });

  it("reports adopted projections for an interactive Git slug change before confirmation or publication", async () => {
    const fixture = registryFixture();
    const config = loadGlobalMonkeConfig(fixture.monkeHome);
    saveGlobalMonkeConfig(fixture.monkeHome, {
      ...config,
      skillInstallPreference: { targets: [{ kind: "codex" }] }
    });

    const upstream = createRepo(path.join(fixture.sandbox, "git-source"), {
      "README.md": "Git source.\n"
    });

    writeSkill(path.join(upstream, "skills"), "typography", "Git instructions.\n");
    git(upstream, ["add", "."]);
    git(upstream, ["commit", "-m", "Original skill"]);
    installGitImporter(fixture);
    await runCliAsync(["skills", "add", `${upstream}#HEAD`, "--name", "original"], fixture.runtime);
    cpSync(
      path.join(fixture.registry, "skills/imported/typography"),
      path.join(fixture.installed.claude, "typography"),
      { recursive: true }
    );
    await runCliAsync(
      ["skills", "adopt", path.join(fixture.installed.claude, "typography")],
      fixture.runtime
    );
    const previous = readImportRecipeStore(fixture.registry);
    git(upstream, ["mv", "skills/typography", "skills/renamed-typography"]);
    git(upstream, ["commit", "-m", "Rename skill folder"]);
    writeExecutable(
      path.join(fixture.bin, "npx"),
      `#!/bin/sh\nset -eu\nsource="$4"\nmkdir -p .agents/skills\ncp -R "$source/skills/renamed-typography" .agents/skills/\n`
    );
    await expect(
      runCliAsync(["skills", "update", "--interactive"], fixture.runtime)
    ).rejects.toThrow(/typography.*renamed-typography.*adopted projections/u);
    expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
    expect(read(fixture.installed.claude, "typography/SKILL.md")).toContain("Git instructions.");
    expect(read(fixture.installed.codex, "typography/SKILL.md")).toContain("Git instructions.");
    expect(existsSync(path.join(fixture.registry, "skills/imported/renamed-typography"))).toBe(
      false
    );
  });

  it("reports a protected-source error for an unregistered skill inside Monke home", async () => {
    const fixture = registryFixture();
    const root = path.join(fixture.monkeHome, "unregistered");

    writeSkill(root, "orphan", "Unregistered instructions.\n");
    await expect(
      runCliAsync(["skills", "adopt", path.join(root, "orphan")], fixture.runtime)
    ).rejects.toThrow(/unregistered Skill inside managed storage/u);
    expect(read(root, "orphan/SKILL.md")).toContain("Unregistered instructions.");
    expect(readImportRecipeStore(fixture.registry).recipes).toStrictEqual([]);
    expect(fixture.stdout()).not.toContain("Unchanged: orphan");
    expect(existsSync(path.join(fixture.installed.codex, "orphan"))).toBe(false);
  });

  it("reports a missing selected registered owner during adoption before publication", async () => {
    const fixture = registryFixture();
    await runCliAsync(["skills", "add", fixture.source, "--link"], fixture.runtime);
    const previous = readImportRecipeStore(fixture.registry);
    const owner = path.join(fixture.registry, "skills/imported/typography");
    rmSync(owner);
    await expect(
      runCliAsync(["skills", "adopt", path.join(fixture.source, "typography")], fixture.runtime)
    ).rejects.toThrow(`typography: registered owner ${owner} is missing`);
    expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
    expect(read(fixture.source, "typography/SKILL.md")).toContain("Course instructions.");
    expect(existsSync(path.join(fixture.monkeHome, "skill-sources/typography"))).toBe(false);
  });

  it.each([
    { error: /registered owner.*duplicate discovery/u, harness: "codex", preservesLeftover: true },
    { error: /registered owner occupies.*projection/u, harness: "claude", preservesLeftover: true },
    { error: /registered owner occupies.*projection/u, harness: "cursor", preservesLeftover: true },
    { error: /registered owner.*duplicate discovery/u, harness: "custom", preservesLeftover: true }
  ] as const)(
    "preserves a registered physical owner in a raw $harness harness path during adoption",
    async (scenario) => {
      const fixture = registryFixture();
      const config = loadGlobalMonkeConfig(fixture.monkeHome);
      saveGlobalMonkeConfig(fixture.monkeHome, {
        ...config,
        skillInstallPreference: {
          targets: [
            { kind: "codex" },
            ...(scenario.harness === "custom"
              ? [
                  {
                    kind: "custom" as const,
                    path: path.join(fixture.sandbox, "custom-skills")
                  }
                ]
              : [])
          ]
        }
      });

      const rawRoot = {
        claude: fixture.installed.claude,
        codex: path.resolve(fixture.installed.codex, "../.."),
        cursor: path.resolve(fixture.installed.cursor, "../.."),
        custom: path.join(fixture.sandbox, "custom-skills")
      }[scenario.harness];

      writeSkill(rawRoot, "typography", "Course instructions.\n");
      const owner = path.join(rawRoot, "typography");
      await runCliAsync(["skills", "add", owner, "--name", "original", "--link"], fixture.runtime);
      const previous = readImportRecipeStore(fixture.registry);
      let report = "";

      try {
        await runCliAsync(
          ["skills", "adopt", path.join(fixture.source, "typography")],
          fixture.runtime
        );
      } catch (cause) {
        report = errorMessage(ThrownValueSchema.parse(cause));
      }

      expect(report).toMatch(scenario.error);
      expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
      expect(read(owner, "SKILL.md")).toContain("Course instructions.");
      expect(realpathSync(path.join(fixture.registry, "skills/imported/typography"))).toBe(owner);
      expect(existsSync(path.join(fixture.source, "typography"))).toBe(scenario.preservesLeftover);
    }
  );

  it.each([
    { alias: "root", claudeFirst: true, registered: true },
    { alias: "missing-parent", claudeFirst: false, registered: false }
  ])(
    "rejects overlapping Claude and Custom Agent skill roots during adoption before mutation ($registered, $claudeFirst, $alias)",
    async ({ alias, claudeFirst, registered }) => {
      const fixture = registryFixture();
      const config = loadGlobalMonkeConfig(fixture.monkeHome);
      const aliasPath = path.join(fixture.sandbox, "claude-alias");
      const parentAlias = alias === "missing-parent";

      const destination = parentAlias
        ? path.dirname(fixture.installed.claude)
        : fixture.installed.claude;

      mkdirSync(destination, { recursive: true });
      symlinkSync(destination, aliasPath, "dir");
      const customRoot = parentAlias ? path.join(aliasPath, "skills") : aliasPath;

      const custom = { kind: "custom" as const, path: customRoot };
      saveGlobalMonkeConfig(fixture.monkeHome, {
        ...config,
        skillInstallPreference: { targets: [{ kind: "codex" }] }
      });

      if (registered) {
        writeSkill(fixture.installed.claude, "typography", "Course instructions.\n");
        await runCliAsync(
          ["skills", "add", path.join(fixture.installed.claude, "typography"), "--link"],
          fixture.runtime
        );
      }

      const targets = claudeFirst
        ? [{ kind: "claude" as const }, custom]
        : [custom, { kind: "claude" as const }];

      const preference = { targets: [{ kind: "codex" as const }, ...targets] };
      saveGlobalMonkeConfig(fixture.monkeHome, { ...config, skillInstallPreference: preference });

      const previous = existsSync(fixture.registry)
        ? readImportRecipeStore(fixture.registry)
        : undefined;

      const installed = existsSync(fixture.installed.claude)
        ? readdirSync(fixture.installed.claude, { encoding: "utf-8", recursive: true }).toSorted(
            (a, b) => a.localeCompare(b)
          )
        : undefined;

      const ownerBytes = registered
        ? read(fixture.installed.claude, "typography/SKILL.md")
        : undefined;

      await expect(
        runCliAsync(["skills", "adopt", path.join(fixture.source, "typography")], fixture.runtime)
      ).rejects.toThrow(
        /Skill adoption preflight failed: Custom Agent skill root .* overlaps Claude at .*mt skills configure/u
      );
      expect(loadGlobalMonkeConfig(fixture.monkeHome).skillInstallPreference).toStrictEqual(
        preference
      );
      expect(read(fixture.source, "typography/SKILL.md")).toContain("Course instructions.");
      expect(existsSync(path.join(fixture.monkeHome, "skill-sources/typography"))).toBe(false);
      expect(
        existsSync(fixture.installed.claude)
          ? readdirSync(fixture.installed.claude, { encoding: "utf-8", recursive: true }).toSorted(
              (a, b) => a.localeCompare(b)
            )
          : undefined
      ).toStrictEqual(installed);
      expect(
        existsSync(fixture.registry) ? readImportRecipeStore(fixture.registry) : undefined
      ).toStrictEqual(previous);
      expect(
        existsSync(path.join(fixture.installed.claude, "typography/SKILL.md"))
          ? read(fixture.installed.claude, "typography/SKILL.md")
          : undefined
      ).toBe(ownerBytes);
    }
  );

  it("retires an adopted link when Antigravity starts reading the registry directly", async () => {
    const fixture = registryFixture();
    const config = path.join(fixture.sandbox, "home/.gemini/config");
    const root = path.join(config, "skills");
    writeSkill(root, "typography", "Course instructions.\n");
    await runCliAsync(
      ["skills", "adopt", path.join(fixture.source, "typography")],
      fixture.runtime
    );
    const link = path.join(root, "typography");
    const imported = path.join(fixture.registry, "skills/imported");
    expect(readlinkSync(link)).toBe(path.join(imported, "typography"));

    await runInstallSkillsLocked(fixture.runtime, fixture.guidance, {
      builtInTargetKinds: ["antigravity"]
    });
    expect(existsSync(link)).toBe(false);
    expect(JSON.parse(read(config, "skills.json"))).toMatchObject({
      entries: [
        { path: path.join(fixture.registry, "skills/internal") },
        { managedBy: "monke-tools", path: imported }
      ]
    });
    expect(read(imported, "typography/SKILL.md")).toContain("Course instructions.");
  });

  it("preserves an incidental projection replaced by a user-owned entry during policy publication", async () => {
    const fixture = registryFixture();
    const config = loadGlobalMonkeConfig(fixture.monkeHome);
    saveGlobalMonkeConfig(fixture.monkeHome, {
      ...config,
      skillInstallPreference: { targets: [{ kind: "codex" }] }
    });
    writeSkill(fixture.installed.claude, "typography", "Course instructions.\n");
    await runCliAsync(
      ["skills", "adopt", path.join(fixture.source, "typography")],
      fixture.runtime
    );
    const previous = readImportRecipeStore(fixture.registry);
    const owner = path.join(fixture.monkeHome, "skill-sources/typography/typography");
    const previousBytes = read(owner, "SKILL.md");
    rmSync(path.join(fixture.installed.claude, "typography"));
    writeSkill(fixture.installed.claude, "typography", "User-owned replacement.\n");
    expect(() => {
      preflightSkillRegistryInstall(fixture.runtime, fixture.guidance, {
        builtInTargetKinds: ["claude"]
      });
    }).toThrow(/adopted Skill projection/u);
    await expect(
      runCliAsync(["skills", "policy", "typography", "--model-invocation", "deny"], fixture.runtime)
    ).rejects.toThrow(/adopted Skill projection/u);
    expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
    expect(read(owner, "SKILL.md")).toBe(previousBytes);
    await runCliAsync(["skills", "remove", "typography"], fixture.runtime);
    expect(read(fixture.installed.claude, "typography/SKILL.md")).toContain(
      "User-owned replacement."
    );
  });

  it.each(["Markdown", "symlink"] as const)(
    "stops the complete batch with actionable paths on a detected external %s dependency",
    async (dependency) => {
      const fixture = registryFixture();
      const original = path.join(fixture.source, "typography");
      write(fixture.source, "shared.md", "Shared content.\n");
      writeSkill(fixture.source, "healthy", "Healthy instructions.\n");

      if (dependency === "Markdown") {
        write(original, "SKILL.md", `${read(original, "SKILL.md")}\n[Shared](../shared.md)\n`);
      } else {
        symlinkSync("../shared.md", path.join(original, "shared.md"));
      }

      await expect(
        runCliAsync(["skills", "adopt", fixture.checkout], fixture.runtime)
      ).rejects.toThrow(/typography:.*shared\.md/u);
      expect(read(fixture.source, "healthy/SKILL.md")).toContain("Healthy instructions.");
      expect(read(original, "SKILL.md")).toContain("Course instructions.");
      expect(readImportRecipeStore(fixture.registry).recipes).toStrictEqual([]);
      expect(existsSync(path.join(fixture.monkeHome, "skill-sources/private-course"))).toBe(false);
    }
  );

  it.each(["Markdown", "symlink"] as const)(
    "refuses to adopt an internal %s reference tied to its original parent",
    async (reference) => {
      const fixture = registryFixture();
      const collection = path.join(fixture.sandbox, "original-collection");
      const original = path.join(collection, "alpha");
      writeSkill(
        collection,
        "alpha",
        reference === "Markdown"
          ? "[Guide](../../original-collection/alpha/guide.md)\n"
          : "Alpha instructions.\n"
      );
      write(original, "guide.md", "Original guide.\n");

      if (reference === "symlink") {
        symlinkSync("../../original-collection/alpha/guide.md", path.join(original, "resource.md"));
      }

      await expect(runCliAsync(["skills", "adopt", original], fixture.runtime)).rejects.toThrow(
        /relocation.*cannot preserve|symlink would not remain/u
      );
      expect(read(original, "guide.md")).toBe("Original guide.\n");
      expect(existsSync(fixture.registry)).toBe(false);
      expect(existsSync(path.join(fixture.monkeHome, "skill-sources/alpha"))).toBe(false);
    }
  );

  it.each(["absolute", "physical-name"] as const)(
    "protects a logical alias with a %s source-bound symlink during adoption",
    async (kind) => {
      const fixture = registryFixture();
      const owner = path.join(fixture.sandbox, "external/physical-owner");
      writeSkill(path.dirname(owner), "physical-owner", "Physical instructions.\n");
      write(owner, "guide.md", "Physical guide.\n");

      const target =
        kind === "absolute" ? path.join(owner, "guide.md") : "../physical-owner/guide.md";

      symlinkSync(target, path.join(owner, "resource.md"));
      const alias = path.join(fixture.source, "logical-alias");
      symlinkSync(owner, alias, "dir");
      expect(read(alias, "resource.md")).toBe("Physical guide.\n");
      await expect(runCliAsync(["skills", "adopt", alias], fixture.runtime)).rejects.toThrow(
        /symlink would not remain/u
      );
      expect(read(alias, "resource.md")).toBe("Physical guide.\n");
      expect(readlinkSync(alias)).toBe(owner);
      expect(existsSync(fixture.registry)).toBe(false);
      expect(existsSync(path.join(fixture.monkeHome, "skill-sources/logical-alias"))).toBe(false);
      await runCliAsync(["skills", "add", owner, "--name", "retained", "--link"], fixture.runtime);
      const previous = readImportRecipeStore(fixture.registry);
      await runCliAsync(
        ["skills", "adopt", path.join(fixture.installed.claude, "physical-owner")],
        fixture.runtime
      );
      expect(fixture.stdout()).toContain("Unchanged: physical-owner");
      expect(read(owner, "resource.md")).toBe("Physical guide.\n");
      expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
    }
  );

  it("protects managed storage through ordinary ancestor aliases during adoption", async () => {
    const fixture = registryFixture();
    const protectedCollection = path.join(fixture.monkeHome, "orphans");
    writeSkill(protectedCollection, "foo", "Protected instructions.\n");
    const alias = path.join(fixture.sandbox, "ordinary-ancestor");
    symlinkSync(protectedCollection, alias, "dir");
    await expect(
      runCliAsync(["skills", "adopt", path.join(alias, "foo")], fixture.runtime)
    ).rejects.toThrow(/unregistered Skill.*inside managed storage/u);
    expect(read(protectedCollection, "foo/SKILL.md")).toContain("Protected instructions.");
    expect(readlinkSync(alias)).toBe(protectedCollection);
    expect(existsSync(fixture.registry)).toBe(false);
    expect(existsSync(path.join(fixture.monkeHome, "skill-sources/foo"))).toBe(false);
  });

  it("protects terminal aliases into active guidance during adoption", async () => {
    const fixture = registryFixture("local");
    const protectedCollection = path.join(fixture.guidance, "skills/personal");

    writeSkill(protectedCollection, "foo", "Protected instructions.\n");
    const owner = path.join(protectedCollection, "foo");
    const alias = path.join(fixture.sandbox, "foo");
    symlinkSync(owner, alias, "dir");
    await expect(runCliAsync(["skills", "adopt", alias], fixture.runtime)).rejects.toThrow(
      /unregistered Skill.*inside managed storage/u
    );
    expect(read(owner, "SKILL.md")).toContain("Protected instructions.");
    expect(readlinkSync(alias)).toBe(owner);
    expect(existsSync(fixture.registry)).toBe(false);
    expect(existsSync(path.join(fixture.monkeHome, "skill-sources/foo"))).toBe(false);
  });

  it.each([false, true])(
    "preserves undiscovered registered owner roots during adoption (materialized link absent=%s)",
    async (missingLink) => {
      const fixture = registryFixture();
      const external = path.join(fixture.sandbox, "external/alpha");
      writeSkill(path.dirname(external), "alpha", "Shared self-contained instructions.\n");
      const independent = path.join(fixture.sandbox, "independent/alpha");
      cpSync(external, independent, { recursive: true });
      const collection = path.join(fixture.sandbox, "beta-collection");
      mkdirSync(collection);
      symlinkSync(external, path.join(collection, "beta"), "dir");
      await runCliAsync(
        ["skills", "add", collection, "--name", "existing-beta", "--link", "--skill", "beta"],
        fixture.runtime
      );
      await runCliAsync(
        ["skills", "add", independent, "--name", "existing-alpha", "--link"],
        fixture.runtime
      );
      const previous = readImportRecipeStore(fixture.registry);
      expect(
        previous.recipes
          .find((recipe) => recipe.name === "existing-beta")
          ?.skills.map((skill) => skill.slug)
      ).toStrictEqual(["beta"]);
      expect(realpathSync(path.join(fixture.registry, "skills/imported/beta"))).toBe(external);

      if (missingLink) {
        rmSync(path.join(fixture.installed.codex, "beta"));
      }

      rmSync(path.join(fixture.installed.claude, "beta"));
      rmSync(path.resolve(fixture.installed.codex, ".."), { recursive: true });
      rmSync(path.resolve(fixture.installed.cursor, ".."), { force: true, recursive: true });
      expect(existsSync(path.join(fixture.registry, "skills/imported/beta"))).toBe(!missingLink);
      await expect(runCliAsync(["skills", "adopt", external], fixture.runtime)).rejects.toThrow(
        /beta: registered owner .*would break after removing/u
      );
      expect(read(external, "SKILL.md")).toContain("Shared self-contained instructions.");
      expect(realpathSync(path.join(collection, "beta"))).toBe(external);
      expect(existsSync(path.join(fixture.registry, "skills/imported/beta"))).toBe(!missingLink);
      expect(realpathSync(path.join(fixture.registry, "skills/imported/alpha"))).toBe(independent);
      expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
      expect(existsSync(path.join(fixture.installed.claude, "beta"))).toBe(false);
    }
  );

  it.each([false, true])(
    "protects unprojected registered owner dependencies during adoption (materialized link absent=%s)",
    async (missingLink) => {
      const fixture = registryFixture();
      const collection = path.join(fixture.sandbox, "external-collection");
      const owner = path.join(collection, "alpha");
      writeSkill(collection, "alpha", "[Guide](../beta/guide.md)\n");
      writeSkill(collection, "beta", "Supporting skill.\n");
      write(collection, "beta/guide.md", "Supporting guide.\n");
      await runCliAsync(["skills", "add", owner, "--name", "existing", "--link"], fixture.runtime);
      const previous = readImportRecipeStore(fixture.registry);

      if (missingLink) {
        rmSync(path.join(fixture.installed.codex, "alpha"));
      }

      rmSync(path.join(fixture.installed.claude, "alpha"));
      rmSync(path.resolve(fixture.installed.codex, ".."), { recursive: true });
      rmSync(path.resolve(fixture.installed.cursor, ".."), { recursive: true });
      await expect(
        runCliAsync(["skills", "adopt", path.join(collection, "beta")], fixture.runtime)
      ).rejects.toThrow(/alpha: .*would break after removing .*beta/u);
      expect(read(collection, "beta/guide.md")).toBe("Supporting guide.\n");
      expect(existsSync(path.join(fixture.registry, "skills/imported/alpha"))).toBe(!missingLink);
      expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
      expect(existsSync(path.join(fixture.installed.claude, "alpha"))).toBe(false);
      expect(existsSync(path.join(fixture.monkeHome, "skill-sources/beta"))).toBe(false);
    }
  );

  it.each([false, true])(
    "restores the whole batch after publication failure or retains recovery when restoration is obstructed (%s)",
    async (obstructRecovery) => {
      const fixture = registryFixture();
      await runCliAsync(["skills", "create", "existing"], fixture.runtime);
      const previous = readImportRecipeStore(fixture.registry);
      const previousManifest = read(fixture.installed.claude, ".monke-tools-flat-skills.json");
      const previousInstructions = read(path.dirname(fixture.installed.claude), "CLAUDE.md");
      writeSkill(fixture.source, "second", "Second instructions.\n");
      writeSkill(fixture.installed.claude, "typography", "Course instructions.\n");
      let failed = false;
      fixture.runtime.writeStderr = (message) => {
        if (!failed && message.startsWith("Linked monke-tools skills")) {
          failed = true;

          if (obstructRecovery) {
            rmSync(fixture.source, { recursive: true });
            writeFileSync(fixture.source, "A concurrent writer obstructed the source parent.\n");
          }

          throw new Error("Controlled target publication failure");
        }
      };

      const failure = await runCliAsync(
        ["skills", "adopt", fixture.checkout],
        fixture.runtime
      ).then(() => "", String);

      expect(failure).toContain("Controlled target publication failure");
      expect(failed).toBe(true);
      expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
      expect(read(fixture.installed.claude, ".monke-tools-flat-skills.json")).toBe(
        previousManifest
      );
      expect(read(path.dirname(fixture.installed.claude), "CLAUDE.md")).toBe(previousInstructions);
      expect(read(fixture.installed.claude, "typography/SKILL.md")).toContain(
        "Course instructions."
      );
      expect(existsSync(path.join(fixture.installed.codex, "second"))).toBe(false);
      expect(existsSync(path.join(fixture.installed.cursor, "typography"))).toBe(false);
      expect(existsSync(path.join(fixture.monkeHome, "skill-sources/private-course"))).toBe(false);

      const recoveryNames = readdirSync(fixture.monkeHome).filter((name) =>
        name.startsWith(".monke-adopt-recovery-")
      );

      expect(recoveryNames).toHaveLength(obstructRecovery ? 1 : 0);
      const recovery = path.join(fixture.monkeHome, recoveryNames[0] ?? "missing");
      expect(failure.includes(`Recovery copies retained at ${recovery} (see recovery.json)`)).toBe(
        obstructRecovery
      );

      const snapshots = obstructRecovery
        ? z
            .array(
              z.object({
                backup: z.string().optional(),
                original: z.string(),
                present: z.boolean()
              })
            )
            .parse(JSON.parse(read(recovery, "recovery.json")))
        : [];

      const obstruction = statSync(fixture.source).isFile()
        ? readFileSync(fixture.source, "utf-8")
        : undefined;

      expect(obstruction).toBe(
        obstructRecovery ? "A concurrent writer obstructed the source parent.\n" : undefined
      );

      for (const [slug, body] of [
        ["typography", "Course instructions."],
        ["second", "Second instructions."]
      ] as const) {
        const original = path.join(fixture.source, slug);

        const directory = obstructRecovery
          ? snapshots.find((entry) => entry.original === original && entry.present)?.backup
          : original;

        ok(directory, `Missing recovery copy for ${original}`);
        expect(read(directory, "SKILL.md")).toContain(body);
      }
    }
  );

  it.each(["bytes", "metadata", "executable", "symlink", "directory"] as const)(
    "preserves the complete selected adoption batch on a %s difference",
    async (difference) => {
      const fixture = registryFixture();
      writeSkill(fixture.source, "healthy", "Healthy instructions.\n");
      const original = path.join(fixture.source, "typography");
      write(original, "scripts/report.sh", "echo report\n");
      write(original, "references/first.md", "First reference.\n");
      write(original, "references/second.md", "Second reference.\n");
      symlinkSync("references/first.md", path.join(original, "alias.md"));
      const copy = path.join(fixture.installed.claude, "typography");
      cpSync(original, copy, { recursive: true, verbatimSymlinks: true });

      if (difference === "bytes") {
        write(copy, "SKILL.md", `${read(copy, "SKILL.md")}\n`);
      }

      if (difference === "metadata") {
        write(copy, "agents/openai.yaml", "policy:\n  allow_implicit_invocation: false\n");
      }

      if (difference === "executable") {
        chmodSync(path.join(copy, "scripts/report.sh"), 0o755);
      }

      if (difference === "symlink") {
        rmSync(path.join(copy, "alias.md"));
        symlinkSync("references/second.md", path.join(copy, "alias.md"));
      }

      if (difference === "directory") {
        mkdirSync(path.join(copy, "empty"));
      }

      const previous = loadGlobalMonkeConfig(fixture.monkeHome);
      const copyBytes = read(copy, "SKILL.md");
      await expect(
        runCliAsync(
          ["skills", "adopt", fixture.checkout, "--skill", "typography", "healthy"],
          fixture.runtime
        )
      ).rejects.toThrow(/differing copies/u);
      expect(read(fixture.source, "healthy/SKILL.md")).toContain("Healthy instructions.");
      expect(read(original, "SKILL.md")).toContain("Course instructions.");
      expect(read(copy, "SKILL.md")).toBe(copyBytes);
      expect(readlinkSync(path.join(original, "alias.md"))).toBe("references/first.md");
      expect(loadGlobalMonkeConfig(fixture.monkeHome)).toStrictEqual(previous);
      expect(readImportRecipeStore(fixture.registry).recipes).toStrictEqual([]);
      expect(existsSync(path.join(fixture.monkeHome, "skill-sources/private-course"))).toBe(false);
      expect(existsSync(path.join(fixture.installed.codex, "healthy"))).toBe(false);
    }
  );

  it("restores the absent registry including bundled registrations after a cold adoption conflict", async () => {
    const fixture = registryFixture();
    writeSkill(
      path.join(fixture.guidance, "skills/imported"),
      "bundled",
      "Bundled instructions.\n"
    );
    writeRepoImportRecipeStore(fixture.guidance, {
      recipes: [
        {
          skills: [{ kind: "skill", selector: "bundled", slug: "bundled" }],
          source: "example/bundled"
        }
      ],
      version: 4
    });
    writeSkill(fixture.source, "healthy", "Healthy instructions.\n");
    writeSkill(fixture.installed.claude, "typography", "Divergent instructions.\n");
    const preference = loadGlobalMonkeConfig(fixture.monkeHome);
    expect(existsSync(fixture.registry)).toBe(false);
    await expect(
      runCliAsync(
        ["skills", "adopt", fixture.checkout, "--skill", "typography", "healthy"],
        fixture.runtime
      )
    ).rejects.toThrow(/differing copies/u);
    expect(existsSync(fixture.registry)).toBe(false);
    expect(read(fixture.source, "typography/SKILL.md")).toContain("Course instructions.");
    expect(read(fixture.source, "healthy/SKILL.md")).toContain("Healthy instructions.");
    expect(read(fixture.installed.claude, "typography/SKILL.md")).toContain(
      "Divergent instructions."
    );
    expect(loadGlobalMonkeConfig(fixture.monkeHome)).toStrictEqual(preference);
    expect(existsSync(path.join(fixture.monkeHome, "skill-sources/private-course"))).toBe(false);
  });

  it("preserves scripts and internal aliases during adoption and keeps differently named skills separate", async () => {
    const fixture = registryFixture();
    const custom = path.join(fixture.sandbox, "custom-skills");
    const config = loadGlobalMonkeConfig(fixture.monkeHome);
    saveGlobalMonkeConfig(fixture.monkeHome, {
      ...config,
      skillInstallPreference: {
        targets: [
          ...(config.skillInstallPreference?.targets ?? []),
          { kind: "custom", path: custom }
        ]
      }
    });
    const original = path.join(fixture.source, "typography");
    write(
      original,
      "SKILL.md",
      `${read(original, "SKILL.md")}\n[Guide](references/guide%20one.md#details)\n`
    );
    write(original, "references/guide one.md", "# Details\n");
    writeExecutable(path.join(original, "scripts/report.sh"), "#!/bin/sh\necho report\n");
    symlinkSync("references/guide one.md", path.join(original, "guide.md"));
    cpSync(original, path.join(custom, "typography"), { recursive: true, verbatimSymlinks: true });
    write(
      fixture.source,
      "different/SKILL.md",
      read(original, "SKILL.md").split("\n[Guide]")[0] ?? ""
    );
    await runCliAsync(["skills", "adopt", fixture.checkout], fixture.runtime);
    const managed = path.join(fixture.monkeHome, "skill-sources/private-course");
    expect(readlinkSync(path.join(managed, "typography/guide.md"))).toBe("references/guide one.md");
    expect(statSync(path.join(managed, "typography/scripts/report.sh")).mode % 512).toBe(0o755);
    expect(realpathSync(path.join(custom, "monke-tools/imported/typography"))).toBe(
      path.join(managed, "typography")
    );
    expect(existsSync(path.join(custom, "typography"))).toBe(false);
    expect(realpathSync(path.join(fixture.installed.claude, "different"))).toBe(
      path.join(managed, "different")
    );
  });

  it("preserves native symlink traversal before parent components during adoption", async () => {
    const fixture = registryFixture();
    const original = path.join(fixture.source, "typography");
    write(original, "references/guide.md", "Native internal guide.\n");
    mkdirSync(path.join(original, "references/nested"));
    symlinkSync("references/nested", path.join(original, "jump"), "dir");
    symlinkSync("jump/../guide.md", path.join(original, "resource.md"));
    write(original, "SKILL.md", `${read(original, "SKILL.md")}\n[Guide](jump/../guide.md)\n`);
    expect(read(original, "resource.md")).toBe("Native internal guide.\n");
    expect(existsSync(path.join(original, "guide.md"))).toBe(false);
    await runCliAsync(["skills", "adopt", original], fixture.runtime);
    const owner = path.join(fixture.monkeHome, "skill-sources/typography/typography");
    expect(read(owner, "resource.md")).toBe("Native internal guide.\n");
    expect(realpathSync(path.join(owner, "resource.md"))).toBe(
      path.join(owner, "references/guide.md")
    );
    expect(readlinkSync(path.join(owner, "resource.md"))).toBe("jump/../guide.md");
  });

  it.each([false, true])(
    "preserves same-owner replacement projections during adoption (Claude configured=%s)",
    async (configured) => {
      const fixture = registryFixture();
      saveGlobalMonkeConfig(fixture.monkeHome, {
        ...loadGlobalMonkeConfig(fixture.monkeHome),
        skillInstallPreference: {
          targets: [{ kind: "codex" }, ...(configured ? [{ kind: "claude" as const }] : [])]
        }
      });
      const owner = path.join(fixture.sandbox, "external/beta");
      writeSkill(path.dirname(owner), "beta", "Beta instructions.\n");
      write(owner, "guide.md", "Retained external guide.\n");
      await runCliAsync(["skills", "add", owner, "--name", "existing", "--link"], fixture.runtime);
      const bridge = path.join(fixture.sandbox, "beta-bridge");
      symlinkSync(owner, bridge, "dir");
      const projection = path.join(fixture.installed.claude, "beta");
      mkdirSync(fixture.installed.claude, { recursive: true });
      rmSync(projection, { force: true });
      symlinkSync(bridge, projection, "dir");
      writeSkill(fixture.installed.claude, "alpha", "[Guide](../beta/guide.md)\n");
      symlinkSync("../beta/guide.md", path.join(fixture.installed.claude, "alpha/resource.md"));
      symlinkSync("beta", path.join(fixture.installed.claude, "alpha-alias"), "dir");
      await runCliAsync(["skills", "adopt", projection], fixture.runtime);
      expect(realpathSync(projection)).toBe(owner);
      expect(readlinkSync(projection)).toBe(path.join(fixture.registry, "skills/imported/beta"));
      expect(read(fixture.installed.claude, "alpha/resource.md")).toBe(
        "Retained external guide.\n"
      );
      expect(realpathSync(path.join(fixture.installed.claude, "alpha-alias"))).toBe(owner);
      expect(readlinkSync(bridge)).toBe(owner);
    }
  );

  it("still protects removed supporting entries under native symlink parent traversal", async () => {
    const fixture = registryFixture();
    const owner = path.join(fixture.sandbox, "external/alpha");
    writeSkill(path.dirname(owner), "alpha", "Retained owner.\n");
    const collection = path.join(owner, "references");
    writeSkill(collection, "beta", "Supporting skill.\n");
    write(collection, "beta/guide.md", "Supporting guide.\n");
    mkdirSync(path.join(collection, "nested"));
    symlinkSync("references/nested", path.join(owner, "jump"), "dir");
    symlinkSync("jump/../beta/guide.md", path.join(owner, "resource.md"));
    await runCliAsync(["skills", "add", owner, "--name", "existing", "--link"], fixture.runtime);
    const previous = readImportRecipeStore(fixture.registry);
    await expect(
      runCliAsync(["skills", "adopt", collection, "--skill", "beta"], fixture.runtime)
    ).rejects.toThrow(/alpha: .*would break after removing .*beta/u);
    expect(read(owner, "resource.md")).toBe("Supporting guide.\n");
    expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
    expect(existsSync(path.join(fixture.monkeHome, "skill-sources/references"))).toBe(false);
  });

  it("reuses a registered owner for identical copies and reports unchanged on repeat adoption", async () => {
    const fixture = registryFixture();
    await runCliAsync(["skills", "add", fixture.checkout, "--link"], fixture.runtime);
    const previous = readImportRecipeStore(fixture.registry);
    const raw = path.resolve(fixture.installed.codex, "../../typography");
    cpSync(path.join(fixture.source, "typography"), raw, { recursive: true });
    await runCliAsync(["skills", "adopt", raw], fixture.runtime);
    expect(existsSync(raw)).toBe(false);
    expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
    expect(realpathSync(path.join(fixture.installed.claude, "typography"))).toBe(
      path.join(fixture.source, "typography")
    );
    await runCliAsync(
      ["skills", "adopt", path.join(fixture.installed.claude, "typography")],
      fixture.runtime
    );
    expect(fixture.stdout()).toContain("Unchanged: typography");
    writeSkill(path.dirname(raw), "typography", "Divergent leftover.\n");
    await expect(runCliAsync(["skills", "adopt", raw], fixture.runtime)).rejects.toThrow(
      /registered owner/u
    );
    expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
    expect(read(fixture.source, "typography/SKILL.md")).toContain("Course instructions.");
    expect(read(path.dirname(raw), "typography/SKILL.md")).toContain("Divergent leftover.");
  });

  it.each([
    { error: /^$/u, preservesLeftover: false, sameResource: true },
    {
      error: /relocation.*cannot preserve|symlink would not remain/u,
      preservesLeftover: true,
      sameResource: false
    }
  ])(
    "compares external reference resolution for an existing owner during adoption (same resource=$sameResource)",
    async ({ error: pattern, preservesLeftover, sameResource }) => {
      const fixture = registryFixture();
      const shared = path.join(fixture.sandbox, "shared-dependencies");
      const other = path.join(fixture.sandbox, "different-dependencies");
      write(shared, "shared.md", "Shared resource.\n");
      write(other, "shared.md", "Different resource.\n");
      const owner = path.join(shared, "a/typography");
      writeSkill(path.dirname(owner), "typography", "[Shared](../../shared.md)\n");
      symlinkSync("../../shared.md", path.join(owner, "resource.md"));
      await runCliAsync(["skills", "add", owner, "--name", "existing", "--link"], fixture.runtime);
      const previous = readImportRecipeStore(fixture.registry);
      const leftover = path.join(sameResource ? shared : other, "b/typography");
      cpSync(owner, leftover, { recursive: true, verbatimSymlinks: true });
      let report = "";

      try {
        await runCliAsync(["skills", "adopt", leftover], fixture.runtime);
      } catch (cause) {
        report = errorMessage(ThrownValueSchema.parse(cause));
      }

      expect(report).toMatch(pattern);
      expect(existsSync(leftover)).toBe(preservesLeftover);
      expect(read(owner, "resource.md")).toBe("Shared resource.\n");
      expect(read(shared, "shared.md")).toBe("Shared resource.\n");
      expect(read(other, "shared.md")).toBe("Different resource.\n");
      expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
      expect(realpathSync(path.join(fixture.installed.claude, "typography"))).toBe(owner);
    }
  );

  it.each([
    { alias: false, reference: "Markdown", selectedOwner: true },
    { alias: false, reference: "symlink", selectedOwner: false },
    { alias: true, reference: "symlink", selectedOwner: true },
    { alias: true, reference: "Markdown", selectedOwner: false }
  ] as const)(
    "preserves a retained owner's $reference dependency during batch removal (alias=$alias, selected owner=$selectedOwner)",
    async ({ alias, reference, selectedOwner }) => {
      const fixture = registryFixture();
      const collection = path.join(fixture.sandbox, "dependent-batch");
      const owner = path.join(collection, "alpha");
      const resource = path.join(collection, "beta");
      writeSkill(
        collection,
        "alpha",
        reference === "Markdown" ? "[Guide](../beta/guide.md)\n" : "Owner instructions.\n"
      );
      writeSkill(collection, "beta", "Supporting skill.\n");
      write(resource, "guide.md", "Supporting guide.\n");

      if (reference === "symlink") {
        symlinkSync("../beta/guide.md", path.join(owner, "resource.md"));
      }

      const external = path.join(fixture.sandbox, "external/beta");

      if (alias) {
        cpSync(resource, external, { recursive: true });
        rmSync(resource, { recursive: true });
        symlinkSync(external, resource, "dir");
      }

      await runCliAsync(["skills", "add", owner, "--name", "existing", "--link"], fixture.runtime);
      const previous = readImportRecipeStore(fixture.registry);
      const preference = loadGlobalMonkeConfig(fixture.monkeHome);
      await expect(
        runCliAsync(
          [
            "skills",
            "adopt",
            collection,
            "--skill",
            ...(selectedOwner ? ["alpha", "beta"] : ["beta"])
          ],
          fixture.runtime
        )
      ).rejects.toThrow(/alpha: .*would break after removing .*beta/u);
      expect(read(resource, "guide.md")).toBe("Supporting guide.\n");
      expect(realpathSync(resource)).toBe(alias ? external : resource);
      expect(read(owner, "SKILL.md")).toContain(
        reference === "Markdown" ? "../beta/guide.md" : "Owner instructions."
      );
      expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
      expect(loadGlobalMonkeConfig(fixture.monkeHome)).toStrictEqual(preference);
      expect(realpathSync(path.join(fixture.installed.codex, "alpha"))).toBe(owner);
      expect(existsSync(path.join(fixture.monkeHome, "skill-sources/dependent-batch"))).toBe(false);
    }
  );

  it("consolidates identical global copies during adoption without enabling an unconfigured harness", async () => {
    const fixture = registryFixture();
    const config = loadGlobalMonkeConfig(fixture.monkeHome);
    saveGlobalMonkeConfig(fixture.monkeHome, {
      ...config,
      skillInstallPreference: { targets: [{ kind: "codex" }] }
    });
    const rawCodex = path.resolve(fixture.installed.codex, "../../typography");
    writeSkill(path.dirname(rawCodex), "typography", "Course instructions.\n");
    writeSkill(fixture.installed.claude, "typography", "Course instructions.\n");
    await runCliAsync(["skills", "adopt", rawCodex], fixture.runtime);
    const owner = path.join(fixture.monkeHome, "skill-sources/typography/typography");
    expect(existsSync(rawCodex)).toBe(false);
    expect(realpathSync(path.join(fixture.installed.claude, "typography"))).toBe(owner);
    expect(realpathSync(path.join(fixture.installed.codex, "typography"))).toBe(owner);
    expect(existsSync(path.join(fixture.installed.claude, "monke-tools-core"))).toBe(false);
    expect(loadGlobalMonkeConfig(fixture.monkeHome)).toStrictEqual({
      ...config,
      skillInstallPreference: { targets: [{ kind: "codex" }] }
    });
    await runInstallSkillsLocked(fixture.runtime, fixture.guidance);
    expect(() => {
      preflightSkillRegistryInstall(fixture.runtime, fixture.guidance, {
        builtInTargetKinds: ["claude"]
      });
    }).not.toThrow();
    await runInstallSkillsLocked(fixture.runtime, fixture.guidance, {
      builtInTargetKinds: ["claude"]
    });
    expect(realpathSync(path.join(fixture.installed.claude, "typography"))).toBe(owner);
    await runInstallSkillsLocked(fixture.runtime, fixture.guidance, {
      builtInTargetKinds: ["codex"]
    });
    expect(realpathSync(path.join(fixture.installed.claude, "typography"))).toBe(owner);
    expect(existsSync(path.join(fixture.installed.claude, "monke-tools-core"))).toBe(false);
    await runCliAsync(["skills", "remove", "typography"], fixture.runtime);
    expect(existsSync(path.join(fixture.installed.claude, "typography"))).toBe(false);
    expect(existsSync(path.join(owner, "SKILL.md"))).toBe(true);
  });

  it("shares editable files across targets on creation and retains them through installation and removal", async () => {
    const fixture = registryFixture();
    await runCliAsync(
      [
        "skills",
        "create",
        "weekly-report",
        "--description",
        "Use for weekly reports: progress and risks."
      ],
      fixture.runtime
    );
    const skill = path.join(fixture.monkeHome, "skill-sources/weekly-report/weekly-report");
    expect(fixture.stdout()).toContain(path.join(skill, "SKILL.md"));
    expect(
      parse(readFileSync(path.join(skill, "SKILL.md"), "utf-8").split("---")[1] ?? "")
    ).toMatchObject({
      description: "Use for weekly reports: progress and risks.",
      name: "weekly-report"
    });

    for (const root of Object.values(fixture.installed)) {
      expect(realpathSync(path.join(root, "weekly-report"))).toBe(skill);
    }

    writeSkill(path.dirname(skill), "weekly-report", "My weekly report workflow.\n");
    await runCliAsync(
      ["skills", "policy", "weekly-report", "--model-invocation", "deny"],
      fixture.runtime
    );
    await runInstallSkillsLocked(fixture.runtime, fixture.guidance);
    expect(read(fixture.installed.codex, "weekly-report/SKILL.md")).toContain(
      "My weekly report workflow."
    );
    expect(read(fixture.installed.claude, "weekly-report/SKILL.md")).toContain(
      "disable-model-invocation: true"
    );
    await expect(
      runCliAsync(["skills", "create", "weekly-report"], fixture.runtime)
    ).rejects.toThrow(/already registered/u);
    await runCliAsync(["skills", "remove", "weekly-report"], fixture.runtime);
    expect(readFileSync(path.join(skill, "SKILL.md"), "utf-8")).toContain(
      "My weekly report workflow."
    );
    expect(existsSync(path.join(fixture.installed.codex, "weekly-report"))).toBe(false);
  });

  it("replaces an unmanaged Claude skill with shared links during adoption and preserves supporting files", async () => {
    const fixture = registryFixture();
    const original = path.join(fixture.installed.claude, "personal");
    writeSkill(fixture.installed.claude, "personal", "My instructions.\n");
    write(original, "scripts/report.sh", "echo report\n");
    write(original, "references/report.md", "Report reference.\n");
    await runCliAsync(["skills", "adopt", original], fixture.runtime);
    const skill = path.join(fixture.monkeHome, "skill-sources/personal/personal");

    for (const root of Object.values(fixture.installed)) {
      expect(realpathSync(path.join(root, "personal"))).toBe(skill);
      expect(read(root, "personal/references/report.md")).toBe("Report reference.\n");
    }

    expect(readFileSync(path.join(skill, "scripts/report.sh"), "utf-8")).toBe("echo report\n");
    writeFileSync(
      path.join(fixture.installed.codex, "personal/SKILL.md"),
      "Edited through Codex.\n"
    );
    expect(readFileSync(path.join(original, "SKILL.md"), "utf-8")).toBe("Edited through Codex.\n");
    expect(readImportRecipeStore(fixture.registry).recipes).toMatchObject([
      {
        localSource: { kind: "link", skillSourceFolder: path.dirname(skill) },
        name: "personal"
      }
    ]);
  });

  it("selects collection skills for adoption, removes old entries, and leaves alias targets intact", async () => {
    const fixture = registryFixture();
    const original = path.join(fixture.source, "typography");
    const external = path.join(fixture.sandbox, "external", "linked");
    writeSkill(fixture.source, "unselected", "Unselected.\n");
    writeSkill(path.dirname(external), "linked", "External instructions.\n");
    symlinkSync(external, path.join(fixture.source, "linked"), "dir");
    await runCliAsync(
      [
        "skills",
        "adopt",
        fixture.checkout,
        "--name",
        "personal",
        "--skill",
        "typography",
        "linked"
      ],
      fixture.runtime
    );
    const managed = path.join(fixture.monkeHome, "skill-sources/personal");
    expect(existsSync(original)).toBe(false);
    expect(existsSync(path.join(fixture.source, "linked"))).toBe(false);
    expect(realpathSync(path.join(fixture.installed.codex, "linked"))).toBe(
      path.join(managed, "linked")
    );
    expect(readFileSync(path.join(external, "SKILL.md"), "utf-8")).toContain(
      "External instructions."
    );
    expect(read(fixture.source, "unselected/SKILL.md")).toContain("Unselected.");
    expect(existsSync(path.join(fixture.installed.codex, "unselected"))).toBe(false);
    await runCliAsync(["skills", "update"], fixture.runtime);
    await runInstallSkillsLocked(fixture.runtime, fixture.guidance);
    expect(realpathSync(path.join(fixture.installed.codex, "typography"))).toBe(
      path.join(managed, "typography")
    );
  });

  it.each(["physical", "chain"] as const)(
    "reports an unselected alias during adoption before removing its selected %s or another selected skill",
    async (kind) => {
      const fixture = registryFixture();
      writeSkill(fixture.source, "healthy", "Healthy instructions.\n");
      const external = path.join(fixture.sandbox, "external");

      if (kind === "chain") {
        cpSync(path.join(fixture.source, "typography"), external, { recursive: true });
        rmSync(path.join(fixture.source, "typography"), { recursive: true });
        symlinkSync(external, path.join(fixture.source, "typography"), "dir");
        symlinkSync("typography", path.join(fixture.source, "middle-alias"), "dir");
      }

      const target = kind === "chain" ? "middle-alias" : "typography";
      symlinkSync(target, path.join(fixture.source, "unselected-alias"), "dir");
      await expect(
        runCliAsync(
          ["skills", "adopt", fixture.checkout, "--skill", "typography", "healthy"],
          fixture.runtime
        )
      ).rejects.toThrow(
        /typography: removing .* would break unselected Skill alias .*unselected-alias/u
      );
      expect(read(fixture.source, "unselected-alias/SKILL.md")).toContain("Course instructions.");
      expect(readlinkSync(path.join(fixture.source, "unselected-alias"))).toBe(target);
      expect(read(fixture.source, "healthy/SKILL.md")).toContain("Healthy instructions.");
      expect(readImportRecipeStore(fixture.registry).recipes).toStrictEqual([]);
      expect(existsSync(path.join(fixture.installed.codex, "healthy"))).toBe(false);
    }
  );

  it("preserves an independent unselected alias to the same external source during adoption", async () => {
    const fixture = registryFixture();
    const external = path.join(fixture.sandbox, "external");
    cpSync(path.join(fixture.source, "typography"), external, { recursive: true });
    rmSync(path.join(fixture.source, "typography"), { recursive: true });
    symlinkSync(external, path.join(fixture.source, "typography"), "dir");
    symlinkSync(external, path.join(fixture.source, "independent-alias"), "dir");
    await runCliAsync(
      ["skills", "adopt", fixture.checkout, "--skill", "typography"],
      fixture.runtime
    );
    expect(read(fixture.source, "independent-alias/SKILL.md")).toContain("Course instructions.");
    expect(readlinkSync(path.join(fixture.source, "independent-alias"))).toBe(external);
    expect(read(external, "SKILL.md")).toContain("Course instructions.");
    expect(existsSync(path.join(fixture.source, "typography"))).toBe(false);
  });

  it("lets an unselected known-harness alias stop deletion of the selected alias chain", async () => {
    const fixture = registryFixture();
    const codexRoot = path.resolve(fixture.installed.codex, "../..");
    const cursorRoot = path.resolve(fixture.installed.cursor, "../..");
    mkdirSync(codexRoot, { recursive: true });
    mkdirSync(cursorRoot, { recursive: true });
    const selected = path.join(codexRoot, "typography");
    symlinkSync(path.join(fixture.source, "typography"), selected, "dir");
    symlinkSync(selected, path.join(cursorRoot, "unselected-alias"), "dir");
    await expect(runCliAsync(["skills", "adopt", selected], fixture.runtime)).rejects.toThrow(
      /would break unselected Skill alias .*unselected-alias/u
    );
    expect(read(cursorRoot, "unselected-alias/SKILL.md")).toContain("Course instructions.");
    expect(readlinkSync(selected)).toBe(path.join(fixture.source, "typography"));
    expect(readImportRecipeStore(fixture.registry).recipes).toStrictEqual([]);
  });

  it.each([
    { configured: false, harness: "cursor" },
    { configured: true, harness: "claude" }
  ] as const)(
    "reports a nested $harness owner layout (configured=$configured) during adoption before changing the batch",
    async ({ configured, harness }) => {
      const fixture = registryFixture();
      const config = loadGlobalMonkeConfig(fixture.monkeHome);
      saveGlobalMonkeConfig(fixture.monkeHome, {
        ...config,
        skillInstallPreference: {
          targets: [{ kind: "codex" }, ...(configured ? [{ kind: harness }] : [])]
        }
      });

      const root =
        harness === "claude"
          ? fixture.installed.claude
          : path.resolve(fixture.installed.cursor, "../..");

      writeSkill(path.join(root, "category"), "typography", "Course instructions.\n");
      const owner = path.join(root, "category/typography");
      await runCliAsync(
        ["skills", "add", owner, "--name", "nested-owner", "--link"],
        fixture.runtime
      );
      const previous = readImportRecipeStore(fixture.registry);
      writeSkill(fixture.source, "healthy", "Healthy instructions.\n");
      await expect(
        runCliAsync(
          ["skills", "adopt", fixture.checkout, "--skill", "typography", "healthy"],
          fixture.runtime
        )
      ).rejects.toThrow(/registered owner.*duplicate discovery/u);
      expect(read(owner, "SKILL.md")).toContain("Course instructions.");
      expect(read(fixture.source, "typography/SKILL.md")).toContain("Course instructions.");
      expect(read(fixture.source, "healthy/SKILL.md")).toContain("Healthy instructions.");
      expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
      expect(existsSync(path.join(root, "typography"))).toBe(configured);
    }
  );

  it.each(["skill", "collection"] as const)(
    "accepts an ordinary ancestor alias above a supplied %s during adoption",
    async (scope) => {
      const fixture = registryFixture();
      const ancestor = path.join(fixture.sandbox, "ancestor-alias");
      symlinkSync(fixture.checkout, ancestor, "dir");
      const source = path.join(ancestor, ".claude", "skills");
      await runCliAsync(
        [
          "skills",
          "adopt",
          scope === "skill" ? path.join(source, "typography") : source,
          "--name",
          "personal"
        ],
        fixture.runtime
      );
      const managed = path.join(fixture.monkeHome, "skill-sources/personal/typography");
      expect(read(managed, "SKILL.md")).toContain("Course instructions.");
      expect(realpathSync(path.join(fixture.installed.claude, "typography"))).toBe(managed);
      expect(existsSync(path.join(fixture.source, "typography"))).toBe(false);
      expect(readlinkSync(ancestor)).toBe(fixture.checkout);
    }
  );

  it("reports an explicit collection alias during adoption and preserves its external skills", async () => {
    const fixture = registryFixture();
    const collection = path.join(fixture.sandbox, "collection-alias");
    symlinkSync(fixture.source, collection, "dir");
    await expect(runCliAsync(["skills", "adopt", collection], fixture.runtime)).rejects.toThrow(
      /inside an aliased collection/u
    );
    expect(read(fixture.source, "typography/SKILL.md")).toContain("Course instructions.");
    expect(readlinkSync(collection)).toBe(fixture.source);
    expect(readImportRecipeStore(fixture.registry).recipes).toStrictEqual([]);
  });

  it("removes duplicate discovery and preserves the external source when adopting a single Codex alias", async () => {
    const fixture = registryFixture();
    const external = path.join(fixture.sandbox, "external", "original");
    const codexRoot = path.join(fixture.sandbox, "home", ".codex", "skills");
    writeSkill(path.dirname(external), "original", "External instructions.\n");
    write(codexRoot, "unrelated/SKILL.md", "Unrelated.\n");
    symlinkSync(external, path.join(codexRoot, "personal"), "dir");
    await runCliAsync(["skills", "adopt", "~/.codex/skills/personal"], fixture.runtime);
    expect(existsSync(path.join(codexRoot, "personal"))).toBe(false);
    expect(readFileSync(path.join(external, "SKILL.md"), "utf-8")).toContain(
      "External instructions."
    );
    expect(read(codexRoot, "unrelated/SKILL.md")).toBe("Unrelated.\n");
    expect(realpathSync(path.join(fixture.installed.codex, "personal"))).toBe(
      path.join(fixture.monkeHome, "skill-sources/personal/personal")
    );
  });

  it("skips skills Monke already manages when adopting an entire harness root", async () => {
    const fixture = registryFixture();
    await runCliAsync(["skills", "create", "already-managed"], fixture.runtime);
    const codexRoot = path.join(fixture.sandbox, "home", ".codex", "skills");
    writeSkill(codexRoot, "personal", "Personal instructions.\n");
    await runCliAsync(["skills", "adopt", codexRoot, "--name", "from-codex"], fixture.runtime);
    expect(existsSync(path.join(codexRoot, "personal"))).toBe(false);
    expect(read(fixture.installed.codex, "personal/SKILL.md")).toContain("Personal instructions.");
    expect(
      readImportRecipeStore(fixture.registry).recipes.find((recipe) => recipe.name === "from-codex")
        ?.skills
    ).toStrictEqual([{ kind: "skill", selector: "personal", slug: "personal" }]);
    expect(
      existsSync(
        path.join(fixture.monkeHome, "skill-sources/already-managed/already-managed/SKILL.md")
      )
    ).toBe(true);
    expect(
      read(path.join(fixture.guidance, "skills/internal"), "monke-tools-core/SKILL.md")
    ).toContain("Internal instructions.");
  });

  it("rejects invalid selections without changes and reports already managed sources unchanged", async () => {
    const fixture = registryFixture();
    await expect(
      runCliAsync(
        ["skills", "adopt", fixture.checkout, "--skill", "typography", "missing"],
        fixture.runtime
      )
    ).rejects.toThrow(/missing/u);
    expect(read(fixture.source, "typography/SKILL.md")).toContain("Course instructions.");
    await runCliAsync(["skills", "add", fixture.checkout], fixture.runtime);
    await runCliAsync(
      ["skills", "adopt", path.join(fixture.source, "typography"), "--skill", "typography"],
      fixture.runtime
    );
    expect(fixture.stdout()).toContain("Unchanged: typography");
    await expect(runCliAsync(["skills", "create", "../escape"], fixture.runtime)).rejects.toThrow(
      /lowercase/u
    );
    await expect(
      runCliAsync(["skills", "create", "monke-tools-core"], fixture.runtime)
    ).rejects.toThrow(/duplicate/u);
    expect(existsSync(path.join(fixture.monkeHome, "skill-sources/monke-tools-core"))).toBe(false);
  });
});
