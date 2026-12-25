import { ok } from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";
import { parse, stringify } from "yaml";

import {
  readImportRecipeStore,
  writeRepoImportRecipeStore
} from "../scripts/skill-import-recipes.ts";
import { errorMessage, ThrownValueSchema } from "../src/errors.ts";
import { loadGlobalMonkeConfig, saveGlobalMonkeConfig } from "../src/global-config.ts";
import { runInstallSkillsLocked } from "../src/guidance-installation.ts";
import { runCliAsync } from "../src/index.ts";
import { shellQuote } from "../src/shell-quote.ts";
import { preflightSkillRegistryInstall } from "../src/skill-registry-publication.ts";
import {
  createRepo,
  git,
  installFakeCodiff,
  read,
  readMtHintArguments,
  write,
  writeExecutable
} from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";
import {
  installGitImporter,
  installer,
  registryFixture,
  writeSkill
} from "./skill-registry-cli-fixtures.ts";

describe("Skill import registry CLI", () => {
  it("migrates the pins and overrides of old machine registries on first read", async () => {
    const fixture = registryFixture();
    write(
      fixture.registry,
      "skills.lock.json",
      JSON.stringify({
        recipes: [
          {
            disableModelInvocation: true,
            lock: {
              commit: "a".repeat(40),
              digest: "b".repeat(64),
              importerVersion: "1.7.0",
              materializerVersion: 1,
              repository: "https://github.com/owner/legacy.git",
              subpath: "course",
              updateRef: "feature/topic"
            },
            name: "legacy",
            skills: [
              {
                description: "Legacy trigger.",
                disableModelInvocation: false,
                kind: "skill",
                selector: "upstream-legacy",
                slug: "legacy"
              }
            ],
            source: "https://github.com/owner/legacy/tree/feature/topic/course"
          }
        ],
        version: 3
      })
    );
    await runCliAsync(["skills", "list"], fixture.runtime);
    const migrated: unknown = JSON.parse(read(fixture.registry, "skills.lock.json"));
    expect(migrated).toStrictEqual({
      recipes: [
        {
          commit: "a".repeat(40),
          modelInvocation: "deny",
          name: "legacy",
          skills: [
            {
              description: "Legacy trigger.",
              modelInvocation: "allow",
              selector: "upstream-legacy",
              slug: "legacy"
            }
          ],
          source: "https://github.com/owner/legacy/course#feature/topic"
        }
      ],
      version: 4
    });
  });

  it.each([
    { linked: false, symlink: true },
    { linked: true, symlink: false }
  ])(
    "protects relative reference consumers with linked=$linked, symlink=$symlink",
    async ({ linked, symlink }) => {
      const fixture = registryFixture();

      const recipe = {
        commit: "0".repeat(40),
        skills: [{ kind: "reference" as const, selector: "base", slug: "base" }],
        source: "https://example.com/bundled"
      };

      write(fixture.guidance, "skills/references/imported/base/MAIN.md", "Accepted base.\n");
      writeRepoImportRecipeStore(fixture.guidance, { recipes: [recipe], version: 4 });
      await runCliAsync(["skills", "list"], fixture.runtime);
      const external = path.join(fixture.sandbox, "linked-consumer");

      const consumerRoot = linked
        ? path.join(external, "retained")
        : path.join(fixture.guidance, "skills/references/internal");

      const destination = linked ? "../resource/MAIN.md" : "../imported/base/MAIN.md";
      write(consumerRoot, "retained.md", `[base](${destination})\n`);

      if (symlink) {
        rmSync(path.join(consumerRoot, "retained.md"));
        symlinkSync(destination, path.join(consumerRoot, "retained.md"));
      }

      if (linked) {
        writeSkill(external, "retained", "Read retained.md.\n");
        symlinkSync(
          path.join(fixture.registry, "skills/references/imported/base"),
          path.join(external, "resource"),
          "dir"
        );
        await runCliAsync(
          ["skills", "add", external, "--link", "--skill", "retained"],
          fixture.runtime
        );
      }

      const lock = read(fixture.registry, "skills.lock.json");
      const marker = read(fixture.registry, "skills/.monke-restored.json");
      writeSkill(path.join(fixture.guidance, "skills/imported"), "base", "New skill.\n");
      writeRepoImportRecipeStore(fixture.guidance, {
        recipes: [{ ...recipe, skills: [{ kind: "skill", selector: "base", slug: "base" }] }],
        version: 4
      });

      const expected = /Cannot replace Imported reference base;.*retained\.md/u;
      expect(() => {
        preflightSkillRegistryInstall(fixture.runtime, fixture.guidance);
      }).toThrow(expected);
      await expect(runInstallSkillsLocked(fixture.runtime, fixture.guidance)).rejects.toThrow(
        expected
      );
      expect(read(fixture.registry, "skills.lock.json")).toBe(lock);
      expect(read(fixture.registry, "skills/.monke-restored.json")).toBe(marker);
      expect(read(fixture.registry, "skills/references/imported/base/MAIN.md")).toBe(
        "Accepted base.\n"
      );
      expect(existsSync(path.join(fixture.registry, "skills/imported/base"))).toBe(false);
    }
  );

  it.each(["self-contained", "dependent", "missing"] as const)(
    "publishes bundled recipes together with a %s replacement consumer",
    async (replacement) => {
      const fixture = registryFixture();
      const reference = { kind: "reference" as const, selector: "base", slug: "base" };
      const consumer = { kind: "skill" as const, selector: "consumer", slug: "consumer" };

      const acceptedConsumer =
        "---\nname: consumer\n---\nLoad ../../references/imported/base/MAIN.md.\n";

      const baseRecipe = {
        commit: "0".repeat(40),
        disableModelInvocation: true,
        skills: [reference],
        source: "https://example.com/a-base"
      };

      const consumerRecipe = {
        commit: "1".repeat(40),
        skills: [consumer],
        source: "https://example.com/z-consumer"
      };

      write(fixture.guidance, "skills/references/imported/base/MAIN.md", "Accepted base.\n");
      write(fixture.guidance, "skills/imported/consumer/SKILL.md", acceptedConsumer);
      writeRepoImportRecipeStore(fixture.guidance, {
        recipes: [baseRecipe, consumerRecipe],
        version: 4
      });
      await runCliAsync(["skills", "list"], fixture.runtime);
      const lock = read(fixture.registry, "skills.lock.json");
      const marker = read(fixture.registry, "skills/.monke-restored.json");

      const published =
        "---\r\nname: base\r\ndescription: 'Published: skill' # keep formatting\r\ndisable-model-invocation: false\r\n---\r\nBundled instructions.\r\n";

      const metadata = "policy:\n  allow_implicit_invocation: true # publisher policy\n";
      write(fixture.guidance, "skills/imported/base/SKILL.md", published);
      write(fixture.guidance, "skills/imported/base/agents/openai.yaml", metadata);

      if (replacement !== "missing") {
        write(
          fixture.guidance,
          "skills/references/imported/consumer/MAIN.md",
          replacement === "self-contained"
            ? "Self-contained guidance.\n"
            : "Load ../base/MAIN.md.\n"
        );
      }

      writeRepoImportRecipeStore(fixture.guidance, {
        recipes: [
          {
            ...baseRecipe,
            disableModelInvocation: false,
            skills: [{ ...reference, description: "Published: skill", kind: "skill" }]
          },
          { ...consumerRecipe, skills: [{ ...consumer, kind: "reference" }] }
        ],
        version: 4
      });

      const succeeds = replacement === "self-contained";

      const expected = succeeds
        ? /^accepted$/u
        : replacement === "missing"
          ? /Expected staged Skill directory/u
          : /Cannot replace Imported reference base;.*consumer\/MAIN.md/u;

      let preflight = "accepted";

      try {
        preflightSkillRegistryInstall(fixture.runtime, fixture.guidance);
      } catch (cause) {
        preflight = errorMessage(ThrownValueSchema.parse(cause));
      }

      expect(preflight).toMatch(expected);

      const publishedResult = await runInstallSkillsLocked(fixture.runtime, fixture.guidance)
        .then(() => "accepted")
        .catch((cause: unknown) => errorMessage(ThrownValueSchema.parse(cause)));

      expect(publishedResult).toMatch(expected);
      expect(
        read(
          fixture.registry,
          succeeds ? "skills/imported/base/SKILL.md" : "skills/references/imported/base/MAIN.md"
        )
      ).toBe(succeeds ? published : "Accepted base.\n");
      expect(
        read(
          fixture.registry,
          succeeds
            ? "skills/references/imported/consumer/MAIN.md"
            : "skills/imported/consumer/SKILL.md"
        )
      ).toBe(succeeds ? "Self-contained guidance.\n" : acceptedConsumer);
      const metadataPath = path.join(fixture.registry, "skills/imported/base/agents/openai.yaml");
      expect(existsSync(metadataPath) ? readFileSync(metadataPath, "utf-8") : undefined).toBe(
        succeeds ? metadata : undefined
      );
      expect(existsSync(path.join(fixture.registry, "skills/references/imported/base"))).toBe(
        !succeeds
      );
      expect(existsSync(path.join(fixture.registry, "skills/imported/consumer"))).toBe(!succeeds);
      expect(existsSync(path.join(fixture.registry, "skills/imported/base"))).toBe(succeeds);
      expect(existsSync(path.join(fixture.registry, "skills/references/imported/consumer"))).toBe(
        succeeds
      );
      expect(read(fixture.registry, "skills.lock.json") === lock).toBe(!succeeds);
      expect(read(fixture.registry, "skills/.monke-restored.json") === marker).toBe(!succeeds);
      expect(readImportRecipeStore(fixture.registry).recipes[0]?.disableModelInvocation).toBe(true);
    }
  );

  it("preserves a migrated bundled source and its accepted guidance during installation", async () => {
    const fixture = registryFixture();
    const source = "https://github.com/owner/bundled/tree/main/course";

    const accepted =
      "---\nname: bundled\ndescription: Consumer trigger.\n---\nAccepted instructions.\n";

    write(fixture.registry, "skills/imported/bundled/SKILL.md", accepted);
    write(fixture.guidance, "skills/imported/bundled/SKILL.md", "New bundled instructions.\n");
    write(
      fixture.guidance,
      "monke.yml",
      stringify({ skills: [{ commit: "b".repeat(40), skills: ["bundled"], source }] })
    );
    write(
      fixture.registry,
      "skills.lock.json",
      JSON.stringify({
        recipes: [
          {
            lock: {
              commit: "a".repeat(40),
              repository: "https://github.com/owner/bundled.git",
              subpath: "course",
              updateRef: "main"
            },
            skills: [
              {
                description: "Consumer trigger.",
                kind: "skill",
                selector: "bundled",
                slug: "bundled"
              }
            ],
            source
          }
        ],
        version: 3
      })
    );
    await runInstallSkillsLocked(fixture.runtime, fixture.guidance);
    expect(read(fixture.installed.codex, "bundled/SKILL.md")).toBe(accepted);
    const migrated: unknown = JSON.parse(read(fixture.registry, "skills.lock.json"));
    expect(migrated).toStrictEqual({
      recipes: [
        {
          commit: "a".repeat(40),
          skills: [{ description: "Consumer trigger.", slug: "bundled" }],
          source
        }
      ],
      version: 4
    });
  });

  it.each([
    { added: false, scope: "machine" },
    { added: true, scope: "machine" },
    { added: false, scope: "repo" },
    { added: true, scope: "repo" }
  ])(
    "preserves identity and selection when re-adding a handwritten tree source in $scope scope with added=$added",
    async ({ added, scope }) => {
      const fixture = registryFixture();

      const upstream = createRepo(path.join(fixture.sandbox, "handwritten-tree-source"), {
        "course/skills/color/SKILL.md":
          "---\nname: color\ndescription: Color.\n---\nColor instructions.\n",
        "course/skills/typography/SKILL.md":
          "---\nname: typography\ndescription: Typography.\n---\nCourse instructions.\n"
      });

      git(upstream, ["branch", "feature/topic"]);

      const repo = createRepo(path.join(fixture.sandbox, "tree-consumer"), {
        "README.md": "Consumer.\n"
      });

      const runtime =
        scope === "repo"
          ? createTestRuntime({ cwd: repo, env: fixture.runtime.env, onStderr() {}, onStdout() {} })
          : fixture.runtime;

      const flags = scope === "repo" ? ["--repo"] : [];
      const gitConfig = path.join(fixture.sandbox, "git-config");
      write(
        fixture.sandbox,
        "git-config",
        `[url "${upstream}"]\n  insteadOf = https://github.com/owner/repeated.git\n`
      );
      runtime.env.GIT_CONFIG_GLOBAL = gitConfig;
      writeExecutable(
        path.join(fixture.bin, "npx"),
        `#!/bin/sh
set -eu
shift 4
mkdir -p .agents/skills
while [ "$1" = --skill ]; do
  if [ "$2" = '*' ]; then cp -R ${shellQuote(path.join(upstream, "course/skills"))}/* .agents/skills/;
  else cp -R ${shellQuote(path.join(upstream, "course/skills"))}/"$2" .agents/skills/; fi
  shift 2
done
`
      );
      const source = "https://github.com/owner/repeated/tree/feature/topic/course";
      const canonical = "https://github.com/owner/repeated/course#feature/topic";
      const root = scope === "repo" ? repo : fixture.registry;
      vi.stubEnv("GIT_CONFIG_GLOBAL", gitConfig);

      try {
        await runCliAsync(["skills", "add", source, ...flags, "--skill", "typography"], runtime);

        const recipe = {
          commit: git(upstream, ["rev-parse", "HEAD"]),
          modelInvocation: "deny",
          ...(scope === "machine" ? { name: "course", selection: ["typography"] } : {}),
          skills: [
            { description: "Consumer trigger.", modelInvocation: "allow", slug: "typography" }
          ],
          source
        };

        write(
          root,
          scope === "repo" ? "monke.yml" : "skills.lock.json",
          scope === "repo"
            ? stringify({ skills: [recipe] })
            : JSON.stringify({ recipes: [recipe], version: 4 })
        );
        await runCliAsync(
          ["skills", "add", source, ...flags, ...(added ? ["--skill", "color"] : [])],
          runtime
        );

        const accepted: unknown =
          scope === "repo"
            ? parse(read(root, "monke.yml"))
            : JSON.parse(read(root, "skills.lock.json"));

        const expected = {
          ...recipe,
          ...(scope === "machine"
            ? { selection: added ? ["typography", "color"] : ["typography"] }
            : {}),
          skills: added ? ["color", ...recipe.skills] : recipe.skills,
          source: canonical
        };

        expect(accepted).toStrictEqual(
          scope === "repo" ? { skills: [expected] } : { recipes: [expected], version: 4 }
        );

        const installed =
          scope === "repo" ? path.join(repo, "skills/imported") : fixture.installed.codex;

        expect(read(installed, "typography/SKILL.md")).toContain("disable-model-invocation: false");
        expect(existsSync(path.join(installed, "color"))).toBe(added);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  it.each([
    { linkedEdit: false, scope: "global" },
    { linkedEdit: true, scope: "project" }
  ])(
    "refreshes the $scope review baseline on canonical re-add with linkedEdit=$linkedEdit",
    async ({ linkedEdit, scope }) => {
      const fixture = registryFixture();

      const upstream = createRepo(path.join(fixture.sandbox, "baseline-tree-source"), {
        "course/skills/color/SKILL.md":
          "---\nname: color\ndescription: Color.\n---\nColor instructions.\n",
        "course/skills/typography/SKILL.md":
          "---\nname: typography\ndescription: Typography.\n---\nCourse instructions.\n"
      });

      git(upstream, ["branch", "feature/topic"]);

      const consumer = createRepo(path.join(fixture.sandbox, "baseline-consumer"), {
        "README.md": "Consumer.\n"
      });

      let stdout = "";

      const runtime = createTestRuntime({
        cwd: consumer,
        env: fixture.runtime.env,
        onStderr() {},
        onStdout(message) {
          stdout += message;
        }
      });

      const flags = scope === "project" ? ["--project"] : [];

      const root =
        scope === "project"
          ? path.join(consumer, ".git/monke-tools/skill-registry")
          : fixture.registry;

      const installed =
        scope === "project"
          ? path.join(consumer, ".agents/skills/monke-tools/imported")
          : fixture.installed.codex;

      const linked = path.join(fixture.sandbox, "unrelated-linked-source");
      writeSkill(linked, "notes", "Accepted notes.\n");
      writeExecutable(
        path.join(fixture.bin, "npx"),
        `#!/bin/sh
set -eu
shift 4
mkdir -p .agents/skills
while [ "$1" = --skill ]; do
  if [ "$2" = '*' ]; then cp -R ${shellQuote(path.join(upstream, "course/skills"))}/* .agents/skills/;
  else cp -R ${shellQuote(path.join(upstream, "course/skills"))}/"$2" .agents/skills/; fi
  shift 2
done
`
      );
      const gitConfig = path.join(fixture.sandbox, "git-config");
      write(
        fixture.sandbox,
        "git-config",
        `[url "${upstream}"]\n  insteadOf = https://github.com/owner/repeated.git\n`
      );
      runtime.env.GIT_CONFIG_GLOBAL = gitConfig;
      const source = "https://github.com/owner/repeated/tree/feature/topic/course";
      const canonical = "https://github.com/owner/repeated/course#feature/topic";
      vi.stubEnv("GIT_CONFIG_GLOBAL", gitConfig);

      try {
        await runCliAsync(["skills", "add", linked, "--link", ...flags], runtime);
        await runCliAsync(["skills", "add", source, ...flags, "--skill", "typography"], runtime);
        write(
          root,
          "skills.lock.json",
          read(root, "skills.lock.json").replace(
            `"source": "${canonical}"`,
            `"source": "${source}"`
          )
        );

        if (linkedEdit) {
          writeSkill(linked, "notes", "Unreviewed notes.\n");
        }

        await runCliAsync(
          ["skills", "add", source, ...flags, "--replace", "--skill", "color"],
          runtime
        );
        expect(existsSync(path.join(installed, "typography"))).toBe(false);
        expect(read(installed, "color/SKILL.md")).toContain("Color instructions.");

        const beforeUpdate = stdout.length;
        await runCliAsync(["skills", "update", ...flags], runtime);
        expect(stdout.slice(beforeUpdate).includes("No skill changes.")).toBe(!linkedEdit);
        expect(existsSync(fixture.codiffLog)).toBe(linkedEdit);

        const launch = existsSync(fixture.codiffLog)
          ? readFileSync(fixture.codiffLog, "utf-8").trim().split("\n")
          : [];

        const reviewRepo = launch[2] ?? "";
        const commit = launch[1] ?? "";
        const diff = reviewRepo ? git(reviewRepo, ["diff", `${commit}^`, commit]) : "";
        expect(diff).not.toContain("typography");
        expect(diff.includes("-Accepted notes.")).toBe(linkedEdit);
        expect(diff.includes("+Unreviewed notes.")).toBe(linkedEdit);

        const beforeRepeatedUpdate = stdout.length;
        await runCliAsync(["skills", "update", ...flags], runtime);
        expect(stdout.slice(beforeRepeatedUpdate)).toContain("No skill changes.");

        const repeatedLaunch = existsSync(fixture.codiffLog)
          ? readFileSync(fixture.codiffLog, "utf-8").trim().split("\n")
          : [];

        expect(repeatedLaunch).toStrictEqual(launch);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  it.each([
    { kind: "link", scope: "global", source: "foo" },
    { kind: "command", scope: "global", source: "./foo" },
    { kind: "link", scope: "project", source: "./foo" },
    { kind: "command", scope: "project", source: "foo" }
  ])(
    "preserves an unrelated source's review baseline on $scope $kind add from $source",
    async ({ kind, scope, source }) => {
      const fixture = registryFixture();

      const consumer = createRepo(path.join(fixture.sandbox, "baseline-consumer"), {
        "README.md": "Consumer.\n"
      });

      const original = path.join(fixture.sandbox, "original-collection");
      writeSkill(original, "notes", "Accepted notes.\n");
      writeSkill(path.join(consumer, "foo"), "color", "New collection.\n");
      let stdout = "";

      const runtime = createTestRuntime({
        cwd: consumer,
        env: fixture.runtime.env,
        onStderr() {},
        onStdout(message) {
          stdout += message;
        }
      });

      const flags = scope === "project" ? ["--project"] : [];
      await runCliAsync(["skills", "add", original, "--link", "--name", "foo", ...flags], runtime);
      writeSkill(original, "notes", "Unreviewed notes.\n");
      await runCliAsync(
        [
          "skills",
          "add",
          source,
          "--name",
          "bar",
          ...(kind === "link" ? ["--link"] : ["--command", "true"]),
          ...flags
        ],
        runtime
      );

      const beforeUpdate = stdout.length;
      await runCliAsync(["skills", "update", ...flags], runtime);
      expect(stdout.slice(beforeUpdate)).not.toContain("No skill changes.");
      const launch = readFileSync(fixture.codiffLog, "utf-8").trim().split("\n");
      expect(launch).toHaveLength(3);
      const reviewRepo = launch[2] ?? "";
      const commit = launch[1] ?? "";
      const diff = git(reviewRepo, ["diff", `${commit}^`, commit]);
      expect(diff).toContain("-Accepted notes.");
      expect(diff).toContain("+Unreviewed notes.");
      expect(diff).not.toContain("skills/imported/color");

      const beforeRepeatedUpdate = stdout.length;
      await runCliAsync(["skills", "update", ...flags], runtime);
      expect(stdout.slice(beforeRepeatedUpdate)).toContain("No skill changes.");
      expect(readFileSync(fixture.codiffLog, "utf-8").trim().split("\n")).toStrictEqual(launch);
    }
  );

  it.each(["main", "feature/topic"])(
    "keeps the identity of a tree source at %s across registry changes",
    async (updateRef) => {
      const fixture = registryFixture();

      const upstream = createRepo(path.join(fixture.sandbox, "tree-source"), {
        "course/skills/typography/SKILL.md":
          "---\nname: typography\ndescription: Typography.\n---\nCourse instructions.\n"
      });

      if (updateRef !== "main") {
        git(upstream, ["branch", updateRef]);
      }

      const gitConfig = path.join(fixture.sandbox, "git-config");
      write(
        fixture.sandbox,
        "git-config",
        `[url "${upstream}"]\n  insteadOf = https://github.com/owner/repeated.git\n`
      );
      fixture.runtime.env.GIT_CONFIG_GLOBAL = gitConfig;
      writeExecutable(
        path.join(fixture.bin, "npx"),
        `#!/bin/sh
set -eu
mkdir -p .agents/skills
cp -R ${shellQuote(path.join(upstream, "course/skills/typography"))} .agents/skills/
`
      );
      const source = `https://github.com/owner/repeated/tree/${updateRef}/course`;

      const expectedSource = updateRef.includes("/")
        ? `https://github.com/owner/repeated/course#${updateRef}`
        : source;

      vi.stubEnv("GIT_CONFIG_GLOBAL", gitConfig);

      try {
        await runCliAsync(
          ["skills", "add", source, "--name", "course", "--skill", "typography"],
          fixture.runtime
        );
        await runCliAsync(
          ["skills", "policy", "course", "typography", "--description", "Consumer trigger."],
          fixture.runtime
        );
        await runCliAsync(["skills", "add", source, "--skill", "typography"], fixture.runtime);
        await runCliAsync(["skills", "update"], fixture.runtime);
        expect(JSON.parse(read(fixture.registry, "skills.lock.json"))).toMatchObject({
          recipes: [{ name: "course", source: expectedSource }]
        });
        expect(read(fixture.installed.codex, "typography/SKILL.md")).toContain(
          "description: Consumer trigger."
        );
        write(fixture.guidance, "skills/imported/typography/SKILL.md", "Bundled instructions.\n");
        write(
          fixture.guidance,
          "monke.yml",
          stringify({
            skills: [
              {
                commit: git(upstream, ["rev-parse", "HEAD"]),
                skills: ["typography"],
                source: expectedSource
              }
            ]
          })
        );
        await runInstallSkillsLocked(fixture.runtime, fixture.guidance);
        expect(read(fixture.installed.codex, "typography/SKILL.md")).toContain(
          "description: Consumer trigger."
        );
        await runCliAsync(["skills", "remove", expectedSource], fixture.runtime);
        await runInstallSkillsLocked(fixture.runtime, fixture.guidance);
        expect(existsSync(path.join(fixture.installed.codex, "typography"))).toBe(false);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  it.each(["git", "link", "command"] as const)(
    "keeps %s description overrides across updates while preserving other metadata",
    async (kind) => {
      const fixture = registryFixture();
      const installedDescription = "Cut AI tells from any writing.";

      const metadata =
        "interface:\n  display_name: Writing\npolicy:\n  allow_implicit_invocation: false\n";

      const commandSource = installer(fixture);

      const gitSource = createRepo(path.join(fixture.sandbox, "git-source"), {
        "README.md": "Git skills.\n"
      });

      const source =
        kind === "git"
          ? path.join(gitSource, "skills")
          : kind === "command"
            ? commandSource.upstream
            : fixture.source;

      write(
        source,
        "typography/SKILL.md",
        "---\nname: typography\ndescription: Cut AI tells. Must always apply.\ndisable-model-invocation: true\nlicense: MIT # Keep this comment\n---\n\nKeep these instructions.\n"
      );
      write(source, "typography/agents/openai.yaml", metadata);
      writeSkill(source, "color", "Color instructions.\n");

      if (kind === "git") {
        git(gitSource, ["add", "."]);
        git(gitSource, ["commit", "-m", "Writing skills"]);
        installGitImporter(fixture);
        await runCliAsync(
          ["skills", "add", `${gitSource}#HEAD`, "--name", "course"],
          fixture.runtime
        );
      } else {
        await runCliAsync(
          kind === "command"
            ? ["skills", "add", "--name", "course", "--command", commandSource.command]
            : ["skills", "add", fixture.checkout, "--name", "course", "--link"],
          fixture.runtime
        );
      }

      await runCliAsync(
        ["skills", "policy", "course", "typography", "--description", installedDescription],
        fixture.runtime
      );

      for (const root of Object.values(fixture.installed)) {
        const markdown = read(root, "typography/SKILL.md");
        expect(parse(markdown.split("---")[1] ?? "")).toMatchObject({
          description: installedDescription,
          "disable-model-invocation": true,
          license: "MIT",
          name: "typography"
        });
        expect(markdown).toContain("# Keep this comment");
        expect(markdown.split("---")[2]).toBe("\n\nKeep these instructions.\n");
        expect(read(root, "typography/agents/openai.yaml")).toBe(metadata);
        expect(read(root, "color/SKILL.md")).toContain("description: A course skill.");
      }

      write(
        source,
        "typography/SKILL.md",
        "---\nname: typography\nmetadata:\n  summary: &desc Original description.\ndescription: *desc\n---\nUpdated upstream instructions.\n"
      );

      if (kind === "git") {
        git(gitSource, ["add", "."]);
        git(gitSource, ["commit", "-m", "Update writing skill"]);
      }

      await runCliAsync(["skills", "update"], fixture.runtime);
      expect(readImportRecipeStore(fixture.registry).recipes[0]?.skills).toContainEqual({
        description: installedDescription,
        kind: "skill",
        selector: "typography",
        slug: "typography"
      });

      for (const root of Object.values(fixture.installed)) {
        expect(read(root, "typography/SKILL.md")).toContain("Updated upstream instructions.");
        expect(parse(read(root, "typography/SKILL.md").split("---")[1] ?? "")).toMatchObject({
          description: installedDescription
        });
      }

      const replacement = 'Use when: editing "prose".\nKeep the writer\'s voice.';
      await runCliAsync(
        [
          "skills",
          "policy",
          "course",
          "typography",
          "--description",
          replacement,
          "--model-invocation",
          "deny"
        ],
        fixture.runtime
      );
      expect(
        parse(read(fixture.installed.codex, "typography/SKILL.md").split("---")[1] ?? "")
      ).toMatchObject({
        description: replacement,
        "disable-model-invocation": true
      });

      const finalDescription =
        "Use when: revising prose, preserving the authors voice, clarifying sentences, and making technical documents easier to read.";

      await runCliAsync(
        ["skills", "policy", "course", "typography", "--description", finalDescription],
        fixture.runtime
      );

      if (kind === "git") {
        rmSync(path.join(fixture.registry, "skills/imported/typography"), { recursive: true });
        await runCliAsync(["skills", "update"], fixture.runtime);
      }

      expect(
        parse(read(fixture.installed.codex, "typography/SKILL.md").split("---")[1] ?? "")
      ).toMatchObject({
        description: finalDescription,
        "disable-model-invocation": true,
        metadata: { summary: "Original description." }
      });
    }
  );

  it.each([
    { args: [], error: /Provide --model-invocation or --description/u },
    { args: ["--description", "Use for writing."], error: /requires a Skill slug/u },
    { args: ["typography", "--description", "  "], error: /non-empty/u },
    { args: ["unknown", "--description", "Use for writing."], error: /Unknown Skill/u }
  ])(
    "leaves the source and recipe unchanged on invalid description policy ($args)",
    async ({ args, error }) => {
      const fixture = registryFixture();
      await runCliAsync(["skills", "add", fixture.checkout, "--link"], fixture.runtime);
      const original = read(fixture.source, "typography/SKILL.md");
      const store = readImportRecipeStore(fixture.registry);
      await expect(
        runCliAsync(["skills", "policy", "private-course", ...args], fixture.runtime)
      ).rejects.toThrow(error);
      expect(read(fixture.source, "typography/SKILL.md")).toBe(original);
      expect(readImportRecipeStore(fixture.registry)).toStrictEqual(store);
    }
  );

  it("keeps explicit removal through installation and re-enables a bundled source on explicit re-add", async () => {
    const fixture = registryFixture();

    const gitSource = createRepo(path.join(fixture.sandbox, "git-source"), {
      "skills/git-skill/SKILL.md": "---\nname: git-skill\n---\nBundled Git instructions.\n"
    });

    const source = `${gitSource}#HEAD`;
    installGitImporter(fixture);
    writeSkill(
      path.join(fixture.guidance, "skills/imported"),
      "git-skill",
      "Bundled Git instructions.\n"
    );
    writeRepoImportRecipeStore(fixture.guidance, {
      recipes: [{ skills: [{ kind: "skill", selector: "git-skill", slug: "git-skill" }], source }],
      version: 4
    });
    await runCliAsync(["skills", "add", fixture.checkout], fixture.runtime);
    await runCliAsync(["skills", "remove", source], fixture.runtime);
    await runInstallSkillsLocked(fixture.runtime, fixture.guidance);

    for (const root of Object.values(fixture.installed)) {
      expect(existsSync(path.join(root, "git-skill"))).toBe(false);
      expect(realpathSync(path.join(root, "typography"))).toBe(
        path.join(fixture.source, "typography")
      );
    }

    await runCliAsync(["skills", "add", source], fixture.runtime);
    await runInstallSkillsLocked(fixture.runtime, fixture.guidance);

    for (const root of Object.values(fixture.installed)) {
      expect(read(root, "git-skill/SKILL.md")).toContain("Bundled Git instructions.");
    }

    expect(readImportRecipeStore(fixture.registry).removedSources ?? []).toStrictEqual([]);
  });

  it("uses existing provider layouts for linked imports and writes learned changes back to their source", async () => {
    const fixture = registryFixture();
    const actualSkill = path.join(fixture.sandbox, "skill-repo", "typography");
    writeSkill(path.dirname(actualSkill), "typography", "Course instructions.\n");
    rmSync(path.join(fixture.source, "typography"), { recursive: true });
    symlinkSync(actualSkill, path.join(fixture.source, "typography"), "dir");
    symlinkSync(fixture.source, path.join(fixture.source, "loop"), "dir");
    writeSkill(path.join(fixture.checkout, ".codex/skills"), "typography", "Separate copy.\n");
    await runCliAsync(["skills", "add", fixture.checkout, "--link"], fixture.runtime);

    for (const root of Object.values(fixture.installed)) {
      expect(realpathSync(path.join(root, "typography"))).toBe(actualSkill);
    }

    writeFileSync(
      path.join(fixture.installed.codex, "typography/SKILL.md"),
      "Learned instruction.\n"
    );
    expect(read(fixture.source, "typography/SKILL.md")).toBe("Learned instruction.\n");
    expect(read(fixture.installed.claude, "typography/SKILL.md")).toBe("Learned instruction.\n");
    expect(readImportRecipeStore(fixture.registry).recipes).toMatchObject([
      { localSource: { kind: "link", skillSourceFolder: fixture.source }, name: "private-course" }
    ]);
    expect(loadGlobalMonkeConfig(fixture.monkeHome)).toMatchObject({ diffAdapter: "codiff" });
    expect(existsSync(path.join(fixture.guidance, "skills/imported/typography"))).toBe(false);
  });

  it("replays command and Git imports, reapplies policies, and reviews linked file bytes in one update", async () => {
    const fixture = registryFixture();
    const { command, upstream } = installer(fixture);
    writeSkill(upstream, "typography", "First installer version.\n");
    writeSkill(upstream, "color", "First color.\n");
    await runCliAsync(["skills", "add", "--name", "course", "--command", command], fixture.runtime);
    const skillSourceFolder = path.join(fixture.monkeHome, "skill-sources/course/.claude/skills");
    await runCliAsync(
      ["skills", "policy", "course", "--model-invocation", "deny"],
      fixture.runtime
    );
    await runCliAsync(
      ["skills", "policy", "course", "color", "--model-invocation", "allow"],
      fixture.runtime
    );
    const linked = path.join(fixture.sandbox, "personal");
    writeSkill(linked, "personal", "First personal version.\n");
    await runCliAsync(["skills", "add", linked, "--link"], fixture.runtime);
    writeSkill(linked, "personal", "Second personal version.\n");

    const gitSource = createRepo(path.join(fixture.sandbox, "git-source"), {
      "README.md": "Skill source.\n"
    });

    writeSkill(path.join(gitSource, "skills"), "git-skill", "First Git version.\n");
    write(gitSource, "skills/git-skill/support.md", "Supporting Git content.\n");
    symlinkSync("support.md", path.join(gitSource, "skills/git-skill/alias.md"));
    git(gitSource, ["add", "."]);
    git(gitSource, ["commit", "-m", "First skill"]);
    installGitImporter(fixture);
    await runCliAsync(
      ["skills", "add", `${gitSource}#HEAD`, "--name", "git-source"],
      fixture.runtime
    );
    expect(fixture.stdout()).toContain("Security Risk Assessments");
    expect(fixture.stdout()).toContain("git-skill");
    expect(fixture.stdout()).toContain("https://skills.sh/owner/repo");
    writeSkill(path.join(gitSource, "skills"), "git-skill", "Second Git version.\n");
    git(gitSource, ["add", "."]);
    git(gitSource, ["commit", "-m", "Update skill"]);
    const expectedCommit = git(gitSource, ["rev-parse", "HEAD"]).trim();

    for (const slug of ["typography", "color", "animation"]) {
      writeSkill(upstream, slug, "Second installer version.\n");
      write(
        upstream,
        `${slug}/agents/openai.yaml`,
        "interface:\n  display_name: Course\npolicy:\n  allow_implicit_invocation: true\n"
      );
    }

    writeSkill(linked, "personal", "Second personal version.\n");
    writeFileSync(
      path.join(fixture.installed.codex, "typography/SKILL.md"),
      `${read(skillSourceFolder, "typography/SKILL.md")}Learned local rule.\n`
    );
    await runCliAsync(["skills", "update"], fixture.runtime);

    for (const [slug, disable] of [
      ["typography", true],
      ["color", false],
      ["animation", true]
    ] as const) {
      expect(
        parse(read(skillSourceFolder, `${slug}/SKILL.md`).split("---")[1] ?? "")
      ).toMatchObject({
        "disable-model-invocation": disable
      });
      expect(parse(read(skillSourceFolder, `${slug}/agents/openai.yaml`))).toMatchObject({
        interface: { display_name: "Course" },
        policy: { allow_implicit_invocation: !disable }
      });
      expect(read(fixture.installed.codex, `${slug}/SKILL.md`)).toContain(
        "Second installer version."
      );
    }

    const { recipes } = readImportRecipeStore(fixture.registry);
    expect(recipes.find((recipe) => recipe.name === "course")).toMatchObject({
      disableModelInvocation: true,
      skills: [
        { slug: "animation" },
        { disableModelInvocation: false, slug: "color" },
        { slug: "typography" }
      ]
    });
    expect(recipes.find((recipe) => recipe.name === "git-source")?.commit).toBe(expectedCommit);
    expect(read(fixture.sandbox, "installer-cwd").trim().split("\n")).toStrictEqual([
      path.join(fixture.monkeHome, "skill-sources/course"),
      path.join(fixture.monkeHome, "skill-sources/course")
    ]);
    const launch = readFileSync(fixture.codiffLog, "utf-8").trim().split("\n");
    expect(launch).toHaveLength(3);
    expect(launch[0]).toBe("--commit");
    const reviewRepo = launch[2] ?? "";
    const commit = launch[1] ?? "";
    const diff = git(reviewRepo, ["diff", `${commit}^`, commit]);
    expect(diff).toContain("-First installer version.");
    expect(diff).toContain("-Learned local rule.");
    expect(diff).toContain("+Second installer version.");
    expect(diff).toContain("+Second personal version.");
    expect(diff).toContain("-First personal version.");
    expect(diff).toContain("+Second Git version.");
    expect(git(reviewRepo, ["ls-tree", commit, "skills/imported/typography"])).toContain(
      "040000 tree"
    );
    expect(git(reviewRepo, ["ls-tree", commit, "skills/imported/git-skill/alias.md"])).toContain(
      "120000 blob"
    );
    await runCliAsync(["skills", "update"], fixture.runtime);
    expect(readFileSync(fixture.codiffLog, "utf-8").trim().split("\n")).toHaveLength(3);
    expect(fixture.stdout()).toContain("No skill changes.");
  });

  it.each(["exit", "collision", "metadata"] as const)(
    "restores source bytes and symlinks after an installer %s failure while later sources still update",
    async (failure) => {
      const fixture = registryFixture();
      const { command, upstream } = installer(fixture);
      writeSkill(upstream, "typography", "Accepted version.\n");
      write(fixture.source, "typography/reference.md", "Reference content.\n");
      symlinkSync("reference.md", path.join(fixture.source, "typography/alias.md"));
      await runCliAsync(
        ["skills", "add", fixture.checkout, "--name", "a-course", "--link", "--command", command],
        fixture.runtime
      );
      await runCliAsync(
        ["skills", "policy", "a-course", "--model-invocation", "deny"],
        fixture.runtime
      );
      const accepted = read(fixture.source, "typography/SKILL.md");
      const [recipe] = readImportRecipeStore(fixture.registry).recipes;
      const later = path.join(fixture.sandbox, "z-personal");
      writeSkill(later, "personal", "Original personal.\n");
      await runCliAsync(["skills", "add", later], fixture.runtime);
      writeSkill(later, "personal", "Updated personal.\n");
      writeSkill(later, "new-skill", "Discovered during update.\n");

      if (failure === "exit") {
        write(fixture.sandbox, "fail-installer", "fail\n");
      }

      if (failure === "collision") {
        writeSkill(upstream, "monke-tools-core", "Conflicts with internal guidance.\n");
      }

      if (failure === "metadata") {
        write(upstream, "typography/agents/openai.yaml", "policy: null\n");
      }

      await expect(runCliAsync(["skills", "update"], fixture.runtime)).rejects.toThrow(/a-course/u);
      expect(read(fixture.source, "typography/SKILL.md")).toBe(accepted);
      expect(existsSync(path.join(fixture.source, "monke-tools-core"))).toBe(false);
      expect(readlinkSync(path.join(fixture.source, "typography/alias.md"))).toBe("reference.md");
      expect(
        readImportRecipeStore(fixture.registry).recipes.find((item) => item.name === "a-course")
      ).toStrictEqual(recipe);
      expect(read(fixture.installed.codex, "personal/SKILL.md")).toContain("Updated personal.");
      expect(read(fixture.installed.codex, "new-skill/SKILL.md")).toContain(
        "Discovered during update."
      );
      expect(readFileSync(fixture.codiffLog, "utf-8").trim().split("\n")).toHaveLength(3);
    }
  );

  it("preserves the recipe for removal retry when adopted-link retirement fails", async () => {
    const fixture = registryFixture();
    saveGlobalMonkeConfig(fixture.monkeHome, {
      ...loadGlobalMonkeConfig(fixture.monkeHome),
      skillInstallPreference: { targets: [{ kind: "codex" }] }
    });
    writeSkill(fixture.installed.claude, "typography", "Course instructions.\n");
    await runCliAsync(
      ["skills", "adopt", path.join(fixture.source, "typography")],
      fixture.runtime
    );
    const previous = readImportRecipeStore(fixture.registry);
    const projection = path.join(fixture.installed.claude, "typography");
    const projectionTarget = readlinkSync(projection);
    const owner = path.join(fixture.monkeHome, "skill-sources/typography/typography");
    const ownerBytes = read(owner, "SKILL.md");
    chmodSync(fixture.installed.claude, 0o500);

    try {
      await expect(
        runCliAsync(["skills", "remove", "typography"], fixture.runtime)
      ).rejects.toThrow(/typography/u);
    } finally {
      chmodSync(fixture.installed.claude, 0o700);
    }

    expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
    expect(readlinkSync(projection)).toBe(projectionTarget);
    expect(realpathSync(projection)).toBe(owner);
    expect(realpathSync(path.join(fixture.installed.codex, "typography"))).toBe(owner);
    expect(read(owner, "SKILL.md")).toBe(ownerBytes);
    await runCliAsync(["skills", "remove", "typography"], fixture.runtime);
    expect(readImportRecipeStore(fixture.registry).recipes).toStrictEqual([]);
    expect(existsSync(projection)).toBe(false);
    expect(existsSync(path.join(fixture.installed.codex, "typography"))).toBe(false);
    expect(read(owner, "SKILL.md")).toBe(ownerBytes);
  });

  it("retires managed projections on selection replacement and removal while keeping the external source", async () => {
    const fixture = registryFixture();
    writeSkill(fixture.source, "color", "Color instructions.\n");
    await runCliAsync(
      ["skills", "add", fixture.checkout, "--skill", "typography"],
      fixture.runtime
    );
    await runCliAsync(
      ["skills", "add", fixture.checkout, "--replace", "--skill", "color"],
      fixture.runtime
    );

    for (const root of Object.values(fixture.installed)) {
      expect(existsSync(path.join(root, "typography"))).toBe(false);
      expect(realpathSync(path.join(root, "color"))).toBe(path.join(fixture.source, "color"));
    }

    const repurposed = path.join(fixture.installed.claude, "color");
    rmSync(repurposed);
    writeFileSync(repurposed, "User-owned file.\n");
    await runCliAsync(["skills", "remove", "private-course"], fixture.runtime);
    await runCliAsync(["skills", "list"], fixture.runtime);
    expect(readFileSync(repurposed, "utf-8")).toBe("User-owned file.\n");
    expect(existsSync(path.join(fixture.installed.codex, "color"))).toBe(false);
    expect(read(fixture.source, "color/SKILL.md")).toContain("Color instructions.");
    expect(readImportRecipeStore(fixture.registry).recipes).toStrictEqual([]);
  });

  it.each(["link", "command"] as const)(
    "updates healthy sources despite a missing %s source",
    async (kind) => {
      const fixture = registryFixture();
      const { command, upstream } = installer(fixture);
      writeSkill(upstream, "typography", "Recovered installer.\n");
      await runCliAsync(
        [
          "skills",
          "add",
          fixture.checkout,
          "--name",
          "a-course",
          "--link",
          ...(kind === "command" ? ["--command", command] : [])
        ],
        fixture.runtime
      );
      const later = path.join(fixture.sandbox, "z-personal");
      writeSkill(later, "personal", "Original personal.\n");
      await runCliAsync(["skills", "add", later], fixture.runtime);
      rmSync(fixture.source, { recursive: true });
      writeSkill(later, "personal", "Updated personal.\n");
      writeSkill(later, "new-skill", "Discovered during update.\n");
      let outcome = "updated";

      try {
        await runCliAsync(["skills", "update"], fixture.runtime);
      } catch (cause) {
        outcome = errorMessage(ThrownValueSchema.parse(cause));
      }

      expect(outcome).toMatch(
        kind === "link" ? /a-course.*Skill source is missing/u : /^updated$/u
      );
      expect(existsSync(path.join(fixture.installed.claude, "typography"))).toBe(
        kind === "command"
      );
      expect(read(fixture.installed.claude, "personal/SKILL.md")).toContain("Updated personal.");
      expect(read(fixture.installed.claude, "new-skill/SKILL.md")).toContain(
        "Discovered during update."
      );

      if (kind === "link") {
        writeSkill(fixture.source, "typography", "Course instructions.\n");
        await runCliAsync(["skills", "update"], fixture.runtime);
      }

      expect(readFileSync(fixture.codiffLog, "utf-8").trim().split("\n")).toHaveLength(3);
    }
  );

  it("publishes the new source when re-adding a command with a new working directory", async () => {
    const fixture = registryFixture();
    const { command, upstream } = installer(fixture);
    writeSkill(upstream, "typography", "First directory.\n");
    await runCliAsync(["skills", "add", "--name", "course", "--command", command], fixture.runtime);
    const cwd = path.join(fixture.sandbox, "moved-course");
    writeSkill(upstream, "typography", "Second directory.\n");
    await runCliAsync(
      ["skills", "add", "--name", "course", "--command", command, "--cwd", cwd],
      fixture.runtime
    );
    expect(realpathSync(path.join(fixture.installed.claude, "typography"))).toBe(
      path.join(cwd, ".claude/skills/typography")
    );
    expect(read(fixture.installed.claude, "typography/SKILL.md")).toContain("Second directory.");
  });

  it("leaves no source or registered recipe after a failed first installer", async () => {
    const fixture = registryFixture();
    const { command, upstream } = installer(fixture);
    writeSkill(upstream, "typography", "Partial install.\n");
    write(fixture.sandbox, "fail-installer", "fail\n");
    await expect(
      runCliAsync(["skills", "add", "--name", "course", "--command", command], fixture.runtime)
    ).rejects.toThrow(/exited with code 42/u);
    expect(existsSync(path.join(fixture.monkeHome, "skill-sources/course"))).toBe(false);
    expect(readImportRecipeStore(fixture.registry).recipes).toStrictEqual([]);
  });

  it.each(["flat", "symlink", "provider", "new_collection", "alias"] as const)(
    "preserves unrelated edits and restores only skills after a failed installer in an existing %s project",
    async (layout) => {
      const fixture = registryFixture();

      const project = createRepo(path.join(fixture.sandbox, "existing-project"), {
        "notes/README.md": "Unrelated notes.\n",
        "README.md": "Original project.\n"
      });

      const cwd = layout === "symlink" ? path.join(fixture.sandbox, "project-link") : project;

      if (layout === "symlink") {
        symlinkSync(project, cwd, "dir");
      }

      if (layout === "flat") {
        writeSkill(project, "typography", "Original skill.\n");
        write(project, "typography/assets/icon.svg", "Original supporting asset.\n");
      }

      const { command, upstream } = installer(fixture);
      writeSkill(upstream, "typography", "Partial install.\n");
      const failFlag = path.join(fixture.sandbox, "fail-installer");

      const partialOutput = [
        "printf 'Edited during installation.\\n' > README.md",
        "mkdir -p notes/generated/partial-skill",
        "printf '%s\\n' '---' 'name: partial-skill' 'description: Partial skill.' '---' > notes/generated/partial-skill/SKILL.md",
        "printf 'New generated docs.\\n' > notes/generated/README.md",
        ...(layout === "new_collection"
          ? [
              "printf '%s\\n' '---' 'name: root-skill' 'description: Partial root skill.' '---' > SKILL.md"
            ]
          : []),
        ...(layout === "alias" ? ["ln -s typography skills/beta"] : []),
        ...(layout === "flat"
          ? [
              "rm typography/SKILL.md",
              "printf '%s\\n' '---' 'name: asset-skill' 'description: Partial asset skill.' '---' > typography/assets/SKILL.md"
            ]
          : []),
        "if [ -f skills/README.md ]; then printf 'Edited unrelated docs.\\n' > skills/README.md; printf 'New unrelated file.\\n' > skills/new.txt; fi"
      ].join("; ");

      const failingCommand = `if [ -f ${shellQuote(failFlag)} ]; then ${partialOutput}; fi; ${command}; installer_status=$?; ${layout === "new_collection" ? "printf 'New collection docs.\\n' > .claude/skills/README.md; " : ""}exit "$installer_status"`;

      if (layout === "provider") {
        await runCliAsync(
          ["skills", "add", "--name", "course", "--command", failingCommand, "--cwd", cwd],
          fixture.runtime
        );
        write(project, "skills/README.md", "Unrelated project docs.\n");
      }

      if (layout === "alias") {
        writeSkill(path.join(project, "skills"), "typography", "Original candidate skill.\n");
        write(project, "skills/README.md", "Unrelated project docs.\n");
      }

      const accepted = readImportRecipeStore(fixture.registry);
      write(fixture.sandbox, "fail-installer", "fail\n");
      await expect(
        runCliAsync(
          layout === "provider"
            ? ["skills", "update"]
            : ["skills", "add", "--name", "course", "--command", failingCommand, "--cwd", cwd],
          fixture.runtime
        )
      ).rejects.toThrow(/exited with code 42/u);

      const collectionDocs = existsSync(path.join(project, ".claude/skills/README.md"))
        ? read(project, ".claude/skills/README.md")
        : "";

      expect(collectionDocs).toBe(layout === "new_collection" ? "New collection docs.\n" : "");
      expect(existsSync(path.join(project, "skills/beta"))).toBe(false);
      expect(existsSync(path.join(project, "SKILL.md"))).toBe(false);
      expect(read(project, "README.md")).toBe("Edited during installation.\n");
      expect(read(project, "notes/README.md")).toBe("Unrelated notes.\n");
      expect(existsSync(path.join(project, "notes/generated/partial-skill"))).toBe(false);
      expect(read(project, "notes/generated/README.md")).toBe("New generated docs.\n");
      expect(git(project, ["rev-parse", "--show-toplevel"]).trim()).toBe(project);
      expect(existsSync(path.join(project, ".claude/skills"))).toBe(
        ["provider", "new_collection"].includes(layout)
      );
      expect(existsSync(path.join(project, ".claude/skills/typography"))).toBe(
        layout === "provider"
      );

      const restoredSkill = existsSync(path.join(project, "typography/SKILL.md"))
        ? read(project, "typography/SKILL.md")
        : "";

      expect(restoredSkill.includes("Original skill.")).toBe(layout === "flat");

      const restoredAsset = existsSync(path.join(project, "typography/assets/icon.svg"))
        ? read(project, "typography/assets/icon.svg")
        : "";

      expect(restoredAsset).toBe(layout === "flat" ? "Original supporting asset.\n" : "");
      expect(existsSync(path.join(project, "typography/assets/SKILL.md"))).toBe(false);
      expect(readImportRecipeStore(fixture.registry)).toStrictEqual(accepted);

      const unrelatedDocs = existsSync(path.join(project, "skills/README.md"))
        ? read(project, "skills/README.md")
        : "";

      expect(unrelatedDocs).toBe(
        ["provider", "alias"].includes(layout) ? "Edited unrelated docs.\n" : ""
      );
      expect(existsSync(path.join(project, "skills/new.txt"))).toBe(
        ["provider", "alias"].includes(layout)
      );
      rmSync(failFlag);
      await runCliAsync(
        layout === "provider"
          ? ["skills", "update"]
          : ["skills", "add", "--name", "course", "--command", command, "--cwd", cwd],
        fixture.runtime
      );
      expect(realpathSync(path.join(fixture.installed.claude, "typography"))).toBe(
        path.join(project, layout === "alias" ? "skills/typography" : ".claude/skills/typography")
      );
    }
  );

  it.each(["collection", "nested"] as const)(
    "detaches a replaced %s alias during recovery without changing the unrelated target",
    async (layout) => {
      const fixture = registryFixture();
      const foreign = path.join(fixture.sandbox, "foreign-skills");
      const foreignSlug = layout === "nested" ? "notes" : "typography";
      writeSkill(foreign, foreignSlug, "Unrelated foreign instructions.\n");
      const foreignBytes = read(foreign, `${foreignSlug}/SKILL.md`);
      const replaced = layout === "nested" ? ".claude/skills/group" : ".claude/skills";

      if (layout === "nested") {
        write(fixture.source, "group/notes/README.md", "Existing notes.\n");
      }

      const command = `rm -rf ${replaced}; ln -s ${shellQuote(foreign)} ${replaced}; exit 42`;
      await runCliAsync(
        ["skills", "add", fixture.checkout, "--link", "--command", command],
        fixture.runtime
      );
      const accepted = read(fixture.source, "typography/SKILL.md");
      await expect(runCliAsync(["skills", "update"], fixture.runtime)).rejects.toThrow(/code 42/u);
      expect(read(foreign, `${foreignSlug}/SKILL.md`)).toBe(foreignBytes);
      expect(read(fixture.source, "typography/SKILL.md")).toBe(accepted);
      expect(realpathSync(fixture.source)).toBe(fixture.source);
      expect(existsSync(path.join(fixture.source, "group"))).toBe(false);
    }
  );

  it("reopens a saved skill comparison after Codiff verification fails", async () => {
    const fixture = registryFixture();
    await runCliAsync(["skills", "add", fixture.checkout, "--link"], fixture.runtime);
    writeSkill(fixture.source, "typography", "Updated skill.\n");
    installFakeCodiff(fixture.bin, { version: "codiff v1.8.9" });

    let failure = "";

    try {
      await runCliAsync(["skills", "update", "--adapter", "codiff"], fixture.runtime);
    } catch (cause) {
      failure = errorMessage(ThrownValueSchema.parse(cause));
    }

    expect(failure).toContain("Found 1.8.9");
    expect(failure.match(/Installation guidance:/gu)).toHaveLength(1);

    const retry = /To retry viewing it, run:\n(?<command>mt diff .+)/u.exec(failure)?.groups
      ?.command;

    const args = readMtHintArguments(retry);
    installFakeCodiff(fixture.bin);
    expect(args.slice(-2)).toStrictEqual(["--adapter", "codiff"]);
    await runCliAsync(args, fixture.runtime);
    const [flag, commit, repo] = readFileSync(fixture.codiffLog, "utf-8").trim().split("\n");
    expect(flag).toBe("--commit");
    ok(commit && repo);
    expect(git(repo, ["diff", `${commit}^`, commit])).toContain("+Updated skill.");
  });

  it.each([undefined, "codiff"])(
    "honors the configured Monke See adapter in updates unless overridden with %s",
    async (adapter) => {
      const fixture = registryFixture();
      const config = loadGlobalMonkeConfig(fixture.monkeHome);
      saveGlobalMonkeConfig(fixture.monkeHome, { ...config, diffAdapter: "ms" });
      const log = path.join(fixture.bin, "ms.log");
      writeExecutable(
        path.join(fixture.bin, "ms"),
        `#!/bin/sh
set -eu
printf '%s\\n' "$@" > ${shellQuote(log)}
printf '%s\\n' '{"version":1,"ok":true,"command":"review.create","data":{"url":"https://ms.example/review/123"}}'
`
      );
      await runCliAsync(["skills", "add", fixture.checkout, "--link"], fixture.runtime);
      writeSkill(fixture.source, "typography", "Updated skill.\n");
      await runCliAsync(
        ["skills", "update", ...(adapter ? ["--adapter", adapter] : [])],
        fixture.runtime
      );
      expect(readFileSync(adapter ? fixture.codiffLog : log, "utf-8")).toContain(
        adapter ? "--commit" : "--source\ncommit\n--ref\n"
      );
      expect(existsSync(adapter ? log : fixture.codiffLog)).toBe(false);
      expect(fixture.stdout().includes("https://ms.example/review/123")).toBe(
        adapter === undefined
      );
      expect(read(fixture.installed.claude, "typography/SKILL.md")).toContain("Updated skill.");
    }
  );

  it("preserves references and selected-skill policies on repeat Git add", async () => {
    const fixture = registryFixture();

    const upstream = createRepo(path.join(fixture.sandbox, "git-source"), {
      "monke.yml": "apps: {}\n",
      "README.md": "Git skills.\n"
    });

    writeSkill(path.join(upstream, "skills"), "alpha", "Alpha instructions.\n");
    writeSkill(path.join(upstream, "skills"), "bravo", "Bravo instructions.\n");
    git(upstream, ["add", "."]);
    git(upstream, ["commit", "-m", "Skill source"]);
    installGitImporter(fixture);
    const source = `${upstream}#HEAD`;
    write(fixture.guidance, "skills/references/imported/alpha/MAIN.md", "Alpha instructions.\n");
    writeRepoImportRecipeStore(fixture.guidance, {
      recipes: [
        {
          commit: git(upstream, ["rev-parse", "HEAD"]),
          skills: [{ kind: "reference", selector: "alpha", slug: "alpha" }],
          source
        }
      ],
      version: 4
    });
    await runCliAsync(["skills", "add", source, "--name", "git-source"], fixture.runtime);
    expect(read(fixture.registry, "skills/references/imported/alpha/MAIN.md")).toContain(
      "Alpha instructions."
    );
    expect(existsSync(path.join(fixture.installed.claude, "alpha"))).toBe(false);
    await runCliAsync(["skills", "add", source, "--skill", "bravo"], fixture.runtime);
    await runCliAsync(
      ["skills", "policy", "git-source", "--model-invocation", "deny"],
      fixture.runtime
    );
    await runCliAsync(
      ["skills", "policy", "git-source", "bravo", "--model-invocation", "allow"],
      fixture.runtime
    );
    await runCliAsync(["skills", "add", source, "--skill", "bravo"], fixture.runtime);
    expect(parse(read(fixture.installed.claude, "bravo/agents/openai.yaml"))).toMatchObject({
      policy: { allow_implicit_invocation: true }
    });
    expect(read(fixture.registry, "skills/references/imported/alpha/MAIN.md")).toContain(
      "Alpha instructions."
    );
  });

  it("rejects a newly occupied target on policy refresh before publishing policy or new skills", async () => {
    const fixture = registryFixture();
    await runCliAsync(["skills", "add", fixture.checkout], fixture.runtime);
    const previous = readImportRecipeStore(fixture.registry);
    const accepted = read(fixture.source, "typography/SKILL.md");
    writeSkill(fixture.source, "color", "New color.\n");
    write(fixture.installed.claude, "color/SKILL.md", "User-owned color.\n");
    await expect(
      runCliAsync(
        ["skills", "policy", "private-course", "--model-invocation", "deny"],
        fixture.runtime
      )
    ).rejects.toThrow(/non-managed/u);
    expect(readImportRecipeStore(fixture.registry)).toStrictEqual(previous);
    expect(read(fixture.source, "typography/SKILL.md")).toBe(accepted);
    expect(read(fixture.installed.claude, "color/SKILL.md")).toBe("User-owned color.\n");
  });

  it.each(["policy", "installer", "new linked target"] as const)(
    "restores bytes in external symlinked skill directories after failed %s publication",
    async (operation) => {
      const fixture = registryFixture();
      const actual = path.join(fixture.sandbox, "actual-skills");
      writeSkill(actual, "typography", "External instructions.\n");
      write(
        actual,
        "typography/agents/openai.yaml",
        "policy:\n  allow_implicit_invocation: true\n"
      );
      rmSync(path.join(fixture.source, "typography"), { recursive: true });
      symlinkSync(path.join(actual, "typography"), path.join(fixture.source, "typography"), "dir");
      const script = path.join(fixture.sandbox, "modify-linked-skill.sh");
      writeExecutable(
        script,
        `#!/bin/sh
set -eu
cat > .claude/skills/typography/SKILL.md <<'SKILL'
---
name: typography
description: A course skill.
---
New installer instructions.
SKILL
`
      );
      await runCliAsync(
        ["skills", "add", fixture.checkout, "--link", "--command", `sh ${shellQuote(script)}`],
        fixture.runtime
      );
      await runCliAsync(
        ["skills", "policy", "private-course", "--model-invocation", "deny"],
        fixture.runtime
      );
      const brokenSlug = operation === "new linked target" ? "color" : "typography";

      if (operation === "new linked target") {
        writeSkill(actual, "color", "External color instructions.\n");
        writeFileSync(
          script,
          `${readFileSync(script, "utf-8")}ln -s ${shellQuote(path.join(actual, "color"))} .claude/skills/color\n`
        );
      }

      const metadata = path.join(fixture.sandbox, "agent-metadata");
      write(metadata, "openai.yaml", "policy:\n  allow_implicit_invocation: false\n");
      rmSync(path.join(actual, brokenSlug, "agents"), { force: true, recursive: true });
      symlinkSync(metadata, path.join(actual, brokenSlug, "agents"), "dir");
      const accepted = read(actual, "typography/SKILL.md");
      const externalAccepted = read(actual, `${brokenSlug}/SKILL.md`);
      const recipe = readImportRecipeStore(fixture.registry);
      await expect(
        runCliAsync(
          operation === "policy"
            ? ["skills", "policy", "private-course", "--model-invocation", "deny"]
            : ["skills", "update"],
          fixture.runtime
        )
      ).rejects.toThrow(/agents path to be a regular directory/u);
      expect(read(actual, "typography/SKILL.md")).toBe(accepted);
      expect(read(actual, `${brokenSlug}/SKILL.md`)).toBe(externalAccepted);
      expect(read(metadata, "openai.yaml")).toBe("policy:\n  allow_implicit_invocation: false\n");
      expect(readImportRecipeStore(fixture.registry)).toStrictEqual(recipe);
      expect(realpathSync(path.join(fixture.installed.claude, "typography"))).toBe(
        path.join(actual, "typography")
      );
      expect(readlinkSync(path.join(actual, brokenSlug, "agents"))).toBe(metadata);
      expect(existsSync(path.join(fixture.source, "color"))).toBe(false);
    }
  );

  it("updates healthy local sources despite an unavailable Git pin", async () => {
    const fixture = registryFixture();
    installGitImporter(fixture);

    const upstream = createRepo(path.join(fixture.sandbox, "git-source"), {
      "README.md": "Git source.\n"
    });

    writeSkill(path.join(upstream, "skills"), "alpha", "Git skill.\n");
    git(upstream, ["add", "."]);
    git(upstream, ["commit", "-m", "Git skill"]);
    await runCliAsync(["skills", "add", `${upstream}#HEAD`, "--name", "a-git"], fixture.runtime);
    const later = path.join(fixture.sandbox, "z-personal");
    writeSkill(later, "personal", "Original personal.\n");
    await runCliAsync(["skills", "add", later], fixture.runtime);
    rmSync(path.join(fixture.registry, "skills/imported/alpha"), { recursive: true });
    rmSync(upstream, { recursive: true });
    writeSkill(later, "personal", "Updated personal.\n");
    writeSkill(later, "new-skill", "Discovered during update.\n");
    await expect(runCliAsync(["skills", "update"], fixture.runtime)).rejects.toThrow(/git-source/u);
    expect(read(fixture.installed.claude, "personal/SKILL.md")).toContain("Updated personal.");
    expect(read(fixture.installed.claude, "new-skill/SKILL.md")).toContain(
      "Discovered during update."
    );
    expect(readFileSync(fixture.codiffLog, "utf-8").trim().split("\n")).toHaveLength(3);
  });

  it("blocks source publication when an unrelated skill occupies the target, before source policy or target changes", async () => {
    const fixture = registryFixture();
    const occupied = path.join(fixture.installed.claude, "typography");
    write(occupied, "SKILL.md", "Unrelated skill.\n");
    await expect(runCliAsync(["skills", "add", fixture.checkout], fixture.runtime)).rejects.toThrow(
      /non-managed/u
    );
    expect(readImportRecipeStore(fixture.registry).recipes).toStrictEqual([]);
    expect(readFileSync(path.join(occupied, "SKILL.md"), "utf-8")).toBe("Unrelated skill.\n");
    expect(existsSync(path.join(fixture.installed.codex, "typography"))).toBe(false);
  });
});
