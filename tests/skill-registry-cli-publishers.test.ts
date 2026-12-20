import {
  existsSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";
import { stringify } from "yaml";

import { readImportRecipeStore } from "../scripts/skill-import-recipes.ts";
import { runCliAsync } from "../src/index.ts";
import {
  createRepo,
  git,
  installInternalRootImporter,
  read,
  write,
  writeExecutable
} from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";
import {
  installGitImporter,
  namedPublisherTransition,
  registryFixture,
  writeSkill
} from "./skill-registry-cli-fixtures.ts";

describe("Skill import registry CLI publishers", () => {
  it.each([
    { action: "add", scope: "global" },
    { action: "update", scope: "project" },
    { action: "add", scope: "repo" },
    { action: "update", scope: "repo" },
    { action: "restore", scope: "repo" }
  ])(
    "rejects unconfined support links on Git $action before publishing $scope state",
    async ({ action, scope }) => {
      const fixture = registryFixture();
      installInternalRootImporter(fixture.bin);

      const consumer = createRepo(path.join(fixture.sandbox, "consumer"), {
        "README.md": "Consumer.\n"
      });

      const runtime = createTestRuntime({
        cwd: consumer,
        env: fixture.runtime.env,
        onStderr() {},
        onStdout() {}
      });

      const flags = scope === "global" ? [] : [`--${scope}`];

      const registry =
        scope === "repo"
          ? consumer
          : scope === "project"
            ? path.join(consumer, ".git/monke-tools/skill-registry")
            : fixture.registry;

      const storePath = scope === "repo" ? "monke.yml" : "skills.lock.json";

      const upstream = createRepo(path.join(fixture.sandbox, "upstream"), {
        "skills/base/SKILL.md":
          "---\nname: base\ndescription: Base.\nmetadata:\n  internal: true\n---\nAccepted instructions.\n"
      });

      await runCliAsync(
        ["skills", "add", `${upstream}#HEAD`, "--skill", "base", ...flags],
        runtime
      );

      const accepted = {
        guidance: read(registry, "skills/imported/base/SKILL.md"),
        marker: read(registry, "skills/.monke-restored.json"),
        store: read(registry, storePath)
      };

      const invalid =
        action === "add"
          ? createRepo(path.join(fixture.sandbox, "invalid"), {
              "skills/invalid/SKILL.md":
                "---\nname: invalid\ndescription: Invalid.\nmetadata:\n  internal: true\n---\nRejected instructions.\n"
            })
          : upstream;

      const slug = action === "add" ? "invalid" : "base";
      write(invalid, "shared.md", "Checkout support.\n");
      write(
        invalid,
        `skills/${slug}/SKILL.md`,
        `---\nname: ${slug}\ndescription: Changed.\nmetadata:\n  internal: true\n---\nRejected instructions.\n`
      );
      symlinkSync("../../shared.md", path.join(invalid, "skills", slug, "support.md"));
      git(invalid, ["add", "."]);
      git(invalid, ["commit", "-m", "Add checkout-confined support link"]);

      if (action === "restore") {
        write(
          registry,
          storePath,
          stringify({
            skills: [
              {
                commit: git(upstream, ["rev-parse", "HEAD"]),
                skills: ["base"],
                source: `${upstream}#HEAD`
              }
            ]
          })
        );
        accepted.store = read(registry, storePath);
      }

      const command =
        action === "add"
          ? ["skills", "add", `${invalid}#HEAD`, "--skill", slug, ...flags]
          : ["skills", action, ...flags];

      await expect(runCliAsync(command, runtime)).rejects.toThrow(
        "Imported symlink escapes its guidance directory"
      );
      expect(read(registry, storePath)).toBe(accepted.store);
      expect(read(registry, "skills/.monke-restored.json")).toBe(accepted.marker);
      expect(read(registry, "skills/imported/base/SKILL.md")).toBe(accepted.guidance);
      expect(existsSync(path.join(registry, "skills/imported", slug, "support.md"))).toBe(false);
      expect(existsSync(path.join(registry, "skills/imported/invalid"))).toBe(false);
    }
  );

  it.each(["skill", "reference"] as const)(
    "rejects an edited %s support link during mt skills policy before changing accepted state",
    async (kind) => {
      const fixture = registryFixture();
      installGitImporter(fixture);

      const upstream = createRepo(path.join(fixture.sandbox, "reference-source"), {
        "skills/base/SKILL.md": "---\nname: base\ndescription: Base.\n---\nBase instructions.\n"
      });

      const publisher = createRepo(path.join(fixture.sandbox, "publisher"), {
        "monke.yml": stringify({
          skills: [
            {
              commit: git(upstream, ["rev-parse", "HEAD"]),
              skills: [{ kind: "reference", slug: "base" }],
              source: upstream
            }
          ]
        }),
        "skills/own-skill/SKILL.md":
          "---\nname: own-skill\ndescription: Original trigger.\n---\nOwn instructions.\n"
      });

      await runCliAsync(
        ["skills", "add", `${publisher}#HEAD`, "--name", "publisher"],
        fixture.runtime
      );

      const link = path.join(
        fixture.registry,
        kind === "skill"
          ? "skills/imported/own-skill/shared.md"
          : "skills/references/imported/base/shared.md"
      );

      const support = path.resolve(path.dirname(link), "../../shared.md");
      writeFileSync(support, "Shared local support.\n");
      symlinkSync("../../shared.md", link);

      const accepted = {
        entry: read(fixture.registry, "skills/imported/own-skill/SKILL.md"),
        marker: read(fixture.registry, "skills/.monke-restored.json"),
        reference: read(fixture.registry, "skills/references/imported/base/MAIN.md"),
        store: read(fixture.registry, "skills.lock.json")
      };

      const policy = [
        "skills",
        "policy",
        "publisher",
        "own-skill",
        "--description",
        "Next trigger."
      ];

      await expect(runCliAsync(policy, fixture.runtime)).rejects.toThrow(
        "Imported symlink escapes its guidance directory"
      );

      expect(read(fixture.registry, "skills/imported/own-skill/SKILL.md")).toBe(accepted.entry);
      expect(read(fixture.registry, "skills/.monke-restored.json")).toBe(accepted.marker);
      expect(read(fixture.registry, "skills/references/imported/base/MAIN.md")).toBe(
        accepted.reference
      );
      expect(read(fixture.registry, "skills.lock.json")).toBe(accepted.store);
      expect(readlinkSync(link)).toBe("../../shared.md");
      expect(readFileSync(support, "utf-8")).toBe("Shared local support.\n");

      rmSync(link);
      await runCliAsync(policy, fixture.runtime);
      expect(read(fixture.registry, "skills/imported/own-skill/SKILL.md")).toContain(
        "description: Next trigger."
      );
    }
  );

  it("includes declared imports of Git publishers, retains consumer overrides, and updates accepted pins", async () => {
    const fixture = registryFixture();
    installGitImporter(fixture);

    const upstream = createRepo(path.join(fixture.sandbox, "declared-source"), {
      "README.md": "Declared source.\n"
    });

    writeSkill(path.join(upstream, "skills"), "imported-skill", "Imported first revision.\n");
    git(upstream, ["add", "."]);
    git(upstream, ["commit", "-m", "Upstream skill"]);

    const publisher = createRepo(path.join(fixture.sandbox, "publisher"), {
      "README.md": "Publisher.\n"
    });

    writeSkill(path.join(publisher, "skills"), "own-skill", "Publisher instructions.\n");

    function pinPublisher() {
      write(
        publisher,
        "monke.yml",
        stringify({
          skills: [
            {
              commit: git(upstream, ["rev-parse", "HEAD"]),
              modelInvocation: "deny",
              skills: [{ description: "Publisher trigger.", slug: "imported-skill" }],
              source: upstream
            }
          ]
        })
      );
      git(publisher, ["add", "."]);
      git(publisher, ["commit", "-m", "Publish accepted imports"]);
    }

    pinPublisher();
    await runCliAsync(
      ["skills", "add", `${publisher}#HEAD`, "--name", "publisher"],
      fixture.runtime
    );
    expect(read(fixture.installed.codex, "own-skill/SKILL.md")).toContain(
      "Publisher instructions."
    );
    expect(read(fixture.installed.codex, "imported-skill/SKILL.md")).toContain(
      "description: Publisher trigger."
    );
    expect(read(fixture.installed.codex, "imported-skill/SKILL.md")).toContain(
      "disable-model-invocation: true"
    );
    await runCliAsync(
      [
        "skills",
        "policy",
        "publisher",
        "imported-skill",
        "--description",
        "Consumer trigger.",
        "--model-invocation",
        "allow"
      ],
      fixture.runtime
    );
    writeSkill(path.join(upstream, "skills"), "imported-skill", "Imported second revision.\n");
    git(upstream, ["add", "."]);
    git(upstream, ["commit", "-m", "Advance imported skill"]);
    pinPublisher();
    await runCliAsync(["skills", "update"], fixture.runtime);
    const entry = read(fixture.installed.codex, "imported-skill/SKILL.md");
    expect(entry).toContain("Imported second revision.");
    expect(entry).toContain("description: Consumer trigger.");
    expect(entry).toContain("disable-model-invocation: false");
    expect(readImportRecipeStore(fixture.registry).recipes).toMatchObject([
      { commit: git(publisher, ["rev-parse", "HEAD"]) }
    ]);
  });

  it.each([
    { explicit: false, initial: "skill", readd: false },
    { explicit: true, initial: "reference", readd: false },
    { explicit: false, initial: "reference", readd: true },
    { explicit: true, initial: "skill", readd: true }
  ] as const)(
    "follows publisher kinds from $initial in Git consumers with explicit=$explicit readd=$readd",
    async ({ explicit, initial, readd }) => {
      const fixture = registryFixture();
      installGitImporter(fixture);

      const upstream = createRepo(path.join(fixture.sandbox, "kind-source"), {
        "skills/base/SKILL.md":
          "---\nname: base\ndescription: Base trigger.\n---\nBase instructions.\n"
      });

      const publisher = createRepo(path.join(fixture.sandbox, "kind-publisher"), {
        "skills/own/SKILL.md": "---\nname: own\ndescription: Own trigger.\n---\nOwn instructions.\n"
      });

      function publish(kind: "skill" | "reference") {
        writeSkill(
          path.join(publisher, "skills"),
          "own",
          kind === "reference"
            ? "Load ../../references/imported/base/MAIN.md.\n"
            : "Self-contained instructions.\n"
        );
        write(
          publisher,
          "monke.yml",
          stringify({
            skills: [
              {
                commit: git(upstream, ["rev-parse", "HEAD"]),
                skills: [{ kind, slug: "base" }],
                source: upstream
              }
            ]
          })
        );
        git(publisher, ["add", "."]);
        git(publisher, ["commit", "-m", `Publish ${kind}`]);
      }

      publish(initial);
      const add = ["skills", "add", `${publisher}#HEAD`, ...(explicit ? ["--skill", "base"] : [])];
      await runCliAsync(add, fixture.runtime);
      const nextKind = initial === "skill" ? "reference" : "skill";
      publish(nextKind);
      await runCliAsync(readd ? add : ["skills", "update"], fixture.runtime);
      const skill = path.join(fixture.registry, "skills/imported/base/SKILL.md");
      const reference = path.join(fixture.registry, "skills/references/imported/base/MAIN.md");
      expect(existsSync(skill)).toBe(nextKind === "skill");
      expect(existsSync(reference)).toBe(nextKind === "reference");
      const entry = readFileSync(nextKind === "skill" ? skill : reference, "utf-8");
      expect(entry).toContain("Base instructions.");
      expect(entry.startsWith("---")).toBe(nextKind === "skill");
    }
  );

  it.each(["update", "readd", "remove"] as const)(
    "retires a publisher reference together with its consumer on %s",
    async (action) => {
      const fixture = registryFixture();
      installGitImporter(fixture);

      const upstream = createRepo(path.join(fixture.sandbox, "reference-source"), {
        "skills/base/SKILL.md":
          "---\nname: base\ndescription: Base trigger.\n---\nBase instructions.\n"
      });

      const publisher = createRepo(path.join(fixture.sandbox, "reference-publisher"), {
        "monke.yml": stringify({
          skills: [
            {
              commit: git(upstream, ["rev-parse", "HEAD"]),
              skills: [{ kind: "reference", slug: "base" }],
              source: upstream
            }
          ]
        }),
        "skills/own/SKILL.md":
          "---\nname: own\ndescription: Own trigger.\n---\nLoad ../../references/imported/base/MAIN.md.\n"
      });

      const source = `${publisher}#HEAD`;
      await runCliAsync(["skills", "add", source], fixture.runtime);

      if (action !== "remove") {
        writeSkill(path.join(publisher, "skills"), "own", "Self-contained instructions.\n");
        write(publisher, "monke.yml", "skills: []\n");
        git(publisher, ["add", "."]);
        git(publisher, ["commit", "-m", "Retire reference"]);
      }

      const command =
        action === "readd"
          ? ["skills", "add", source]
          : ["skills", action, ...(action === "remove" ? [source] : [])];

      const external = createRepo(path.join(fixture.sandbox, "external"), {
        "skills/retained/SKILL.md":
          "---\nname: retained\ndescription: Retained trigger.\n---\nLoad ../../references/imported/base/MAIN.md.\n"
      });

      await runCliAsync(["skills", "add", `${external}#HEAD`], fixture.runtime);
      const acceptedRegistry = read(fixture.registry, "skills.lock.json");
      const acceptedOwn = read(fixture.installed.codex, "own/SKILL.md");
      await expect(runCliAsync(command, fixture.runtime)).rejects.toThrow(
        /Cannot replace Imported reference base; it is used by skills\/imported\/retained\/SKILL.md/u
      );
      expect(read(fixture.registry, "skills.lock.json")).toBe(acceptedRegistry);
      expect(read(fixture.installed.codex, "own/SKILL.md")).toBe(acceptedOwn);
      expect(read(fixture.registry, "skills/references/imported/base/MAIN.md")).toBe(
        "Base instructions.\n"
      );
      await runCliAsync(["skills", "remove", `${external}#HEAD`], fixture.runtime);
      await runCliAsync(command, fixture.runtime);
      expect(existsSync(path.join(fixture.registry, "skills/references/imported/base"))).toBe(
        false
      );
      const ownEntry = path.join(fixture.installed.codex, "own/SKILL.md");
      expect(existsSync(ownEntry)).toBe(action !== "remove");
      const ownContent = existsSync(ownEntry) ? readFileSync(ownEntry, "utf-8") : "";
      expect(ownContent.includes("Self-contained instructions.")).toBe(action !== "remove");
    }
  );

  it.each([
    { explicit: true, readd: false, remote: false, removeConfig: false },
    { explicit: false, readd: false, remote: false, removeConfig: true },
    { explicit: false, readd: true, remote: false, removeConfig: false },
    { explicit: true, readd: true, remote: true, removeConfig: true }
  ])(
    "replaces inherited references with owned skills (explicit=$explicit removeConfig=$removeConfig readd=$readd remote=$remote)",
    async ({ explicit, readd, remote, removeConfig }) => {
      const fixture = registryFixture();
      installGitImporter(fixture);

      const upstream = createRepo(path.join(fixture.sandbox, "owned-transition-source"), {
        "skills/base/SKILL.md":
          "---\nname: base\ndescription: Base trigger.\n---\nImported base instructions.\n"
      });

      const publisher = createRepo(path.join(fixture.sandbox, "owned-transition-publisher"), {
        "monke.yml": stringify({
          skills: [
            {
              commit: git(upstream, ["rev-parse", "HEAD"]),
              skills: [{ kind: "reference", slug: "base" }],
              source: upstream
            }
          ]
        })
      });

      const source = remote ? "https://github.com/owner/owned-transition" : publisher;

      if (remote) {
        const gitConfig = path.join(fixture.sandbox, "git-config");
        write(fixture.sandbox, "git-config", `[url "${publisher}"]\n  insteadOf = ${source}.git\n`);
        fixture.runtime.env.GIT_CONFIG_GLOBAL = gitConfig;
        vi.stubEnv("GIT_CONFIG_GLOBAL", gitConfig);
        writeExecutable(
          path.join(fixture.bin, "npx"),
          `#!/bin/sh
set -eu
source="$4"
if [ ! -d "$source" ]; then
  git clone --quiet "\${source%/tree/*}.git" checkout
  git -C checkout checkout --quiet "\${source##*/}"
  source=checkout
fi
shift 4
mkdir -p .agents/skills
while [ "$1" = --skill ]; do
  if [ "$2" = '*' ]; then cp -R "$source/skills/"* .agents/skills/;
  else cp -R "$source/skills/$2" .agents/skills/; fi
  shift 2
done
`
        );
      }

      try {
        const add = ["skills", "add", `${source}#HEAD`, ...(explicit ? ["--skill", "base"] : [])];
        await runCliAsync(add, fixture.runtime);

        if (removeConfig) {
          rmSync(path.join(publisher, "monke.yml"));
        } else {
          write(publisher, "monke.yml", "skills: []\n");
        }

        writeSkill(path.join(publisher, "skills"), "base", "Owned base instructions.\n");
        git(publisher, ["add", "-A"]);
        git(publisher, ["commit", "-m", "Replace declared reference with own skill"]);
        await runCliAsync(readd ? add : ["skills", "update"], fixture.runtime);
        expect(existsSync(path.join(fixture.registry, "skills/references/imported/base"))).toBe(
          false
        );
        expect(read(fixture.installed.codex, "base/SKILL.md")).toContain(
          "Owned base instructions."
        );
        expect(read(fixture.installed.codex, "base/SKILL.md")).toContain("name: base");
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  it.each([
    { action: "update", candidateName: "Fancy Author", initial: "skill", selector: "fancy-author" },
    {
      action: "readd",
      candidateName: "Fancy Author",
      initial: "reference",
      selector: "fancy-author"
    },
    { action: "update", candidateName: "Fancy Author", initial: "own", selector: "fAnCy AuThOr" },
    { action: "update", candidateName: "Fancy+Author", initial: "skill", selector: "fancy-author" },
    { action: "readd", candidateName: "Fancy+Author", initial: "own", selector: "fAnCy AuThOr" }
  ] as const)(
    "retains $selector on $action when a publisher changes from $initial guidance to $candidateName",
    async ({ action, candidateName, initial, selector }) => {
      const { command, fixture, publisher } = await namedPublisherTransition({
        action,
        candidateName,
        initial,
        selector
      });

      await runCliAsync(command, fixture.runtime);
      const expected = initial === "own" ? "Declared author." : "Owned replacement.";
      expect(read(fixture.installed.codex, "fancy-author/SKILL.md")).toContain(expected);
      expect(JSON.parse(read(fixture.registry, "skills.lock.json"))).toMatchObject({
        recipes: [
          {
            commit: git(publisher, ["rev-parse", "HEAD"]),
            selection: [candidateName === "Fancy Author" ? selector : "fancy-author"],
            skills: [{ selector: candidateName, slug: "fancy-author" }]
          }
        ]
      });
      expect(
        existsSync(path.join(fixture.registry, "skills/references/imported/fancy-author"))
      ).toBe(false);
      rmSync(path.join(fixture.registry, "skills/imported/fancy-author"), { recursive: true });
      await runCliAsync(["skills", "update"], fixture.runtime);
      expect(read(fixture.installed.codex, "fancy-author/SKILL.md")).toContain(expected);
    }
  );

  it.each(["update", "readd"] as const)(
    "rejects a missing retained publisher identity on %s after a partial importer success",
    async (action) => {
      const { acceptedGuidance, acceptedRegistry, command, fixture } =
        await namedPublisherTransition({
          action,
          candidateName: "Unrelated",
          initial: "skill",
          selector: "fancy-author"
        });

      await expect(runCliAsync(command, fixture.runtime)).rejects.toThrow(/fancy-author/u);
      expect(read(fixture.registry, "skills.lock.json")).toBe(acceptedRegistry);
      expect(read(fixture.installed.codex, "fancy-author/SKILL.md")).toBe(acceptedGuidance);
      expect(existsSync(path.join(fixture.installed.codex, "unrelated"))).toBe(false);
    }
  );
});
