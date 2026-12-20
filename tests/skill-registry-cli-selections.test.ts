import { existsSync, rmSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { stringify } from "yaml";

import { readImportRecipeStore, writeImportRecipeStore } from "../scripts/skill-import-recipes.ts";
import { guidanceDigest } from "../scripts/skill-lock.ts";
import { runCliAsync } from "../src/index.ts";
import { createRepo, git, installInternalRootImporter, read, write } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";
import {
  installGitImporter,
  installNamedGitImporter,
  registryFixture,
  writeSkill
} from "./skill-registry-cli-fixtures.ts";

describe("Skill import registry CLI selections", () => {
  it.each([
    { declared: false, project: false },
    { declared: true, project: true }
  ])(
    "requires complete Git selections before publication with declared=$declared project=$project",
    async ({ declared, project }) => {
      const fixture = registryFixture();
      installNamedGitImporter(fixture);

      const consumer = createRepo(path.join(fixture.sandbox, "consumer"), {
        "README.md": "Consumer.\n"
      });

      const runtime = project
        ? createTestRuntime({
            cwd: consumer,
            env: fixture.runtime.env,
            onStderr() {},
            onStdout() {}
          })
        : fixture.runtime;

      const registry = project
        ? path.join(consumer, ".git/monke-tools/skill-registry")
        : fixture.registry;

      const installed = project
        ? path.join(consumer, ".agents/skills/monke-tools/imported")
        : fixture.installed.codex;

      const publisher = createRepo(path.join(fixture.sandbox, "publisher"), {
        "skills/author/SKILL.md":
          "---\nname: Fancy Author\ndescription: Author trigger.\n---\nOwn instructions.\n"
      });

      if (declared) {
        const upstream = createRepo(path.join(fixture.sandbox, "declared-source"), {
          "skills/course/SKILL.md":
            "---\nname: Course Import\ndescription: Course trigger.\n---\nDeclared instructions.\n"
        });

        write(
          publisher,
          "monke.yml",
          stringify({
            skills: [
              {
                commit: git(upstream, ["rev-parse", "HEAD"]),
                skills: [{ selector: "Course Import", slug: "course-import" }],
                source: upstream
              }
            ]
          })
        );
        git(publisher, ["add", "."]);
        git(publisher, ["commit", "-m", "Declare imported guidance"]);
      }

      const add = ["skills", "add", `${publisher}#HEAD`, ...(project ? ["--project"] : [])];
      const selection = ["FANCY AUTHOR", ...(declared ? ["COURSE-IMPORT"] : [])];
      const incomplete = [...add, "--skill", ...selection, "missing-course-skill"];
      await expect(runCliAsync(incomplete, runtime)).rejects.toThrow(
        /Selected skills not found.*missing-course-skill/u
      );
      expect(readImportRecipeStore(registry).recipes).toStrictEqual([]);
      expect(existsSync(path.join(installed, "fancy-author"))).toBe(false);
      expect(existsSync(path.join(installed, "course-import"))).toBe(false);

      await runCliAsync([...add, "--skill", ...selection], runtime);

      const guidance = [
        { body: "Own instructions.", slug: "fancy-author" },
        ...(declared ? [{ body: "Declared instructions.", slug: "course-import" }] : [])
      ];

      for (const { body, slug } of guidance) {
        expect(read(installed, `${slug}/SKILL.md`)).toContain(body);
      }

      if (declared) {
        await runCliAsync([...add, "--skill", "Fancy Author", "Course Import"], runtime);
      }

      const acceptedRegistry = read(registry, "skills.lock.json");
      const acceptedMarker = read(registry, "skills/.monke-restored.json");
      const acceptedGuidance = guidance.map(({ slug }) => read(installed, `${slug}/SKILL.md`));
      await expect(runCliAsync(incomplete, runtime)).rejects.toThrow(
        /Selected skills not found.*missing-course-skill/u
      );
      expect(read(registry, "skills.lock.json")).toBe(acceptedRegistry);
      expect(read(registry, "skills/.monke-restored.json")).toBe(acceptedMarker);
      expect(guidance.map(({ slug }) => read(installed, `${slug}/SKILL.md`))).toStrictEqual(
        acceptedGuidance
      );
      await expect(
        runCliAsync([...add, "--skill", ...selection, "fancy-author"], runtime)
      ).rejects.toThrow(/Selected skills not found.*fancy-author/u);
      expect(read(registry, "skills.lock.json")).toBe(acceptedRegistry);
      expect(read(registry, "skills/.monke-restored.json")).toBe(acceptedMarker);
      expect(existsSync(path.join(installed, "missing-course-skill"))).toBe(false);
    }
  );

  it.each([
    { nested: false, project: false },
    { nested: true, project: true }
  ])(
    "rejects declaration collisions for explicit internal guidance with nested=$nested project=$project",
    async ({ nested, project }) => {
      const fixture = registryFixture();
      installInternalRootImporter(fixture.bin);
      fixture.runtime.env.INSTALL_INTERNAL_SKILLS = "";

      const consumer = createRepo(path.join(fixture.sandbox, "consumer"), {
        "README.md": "Consumer.\n"
      });

      const runtime = project
        ? createTestRuntime({
            cwd: consumer,
            env: fixture.runtime.env,
            onStderr() {},
            onStdout() {}
          })
        : fixture.runtime;

      const registry = project
        ? path.join(consumer, ".git/monke-tools/skill-registry")
        : fixture.registry;

      const installed = project
        ? path.join(consumer, ".agents/skills/monke-tools/imported")
        : fixture.installed.codex;

      const upstream = createRepo(path.join(fixture.sandbox, "declared-internal"), {
        "skills/internal/SKILL.md":
          "---\nname: internal\ndescription: Declared skill.\n---\nDeclared guidance.\n"
      });

      const declaration = stringify({
        skills: [
          { commit: git(upstream, ["rev-parse", "HEAD"]), skills: ["internal"], source: upstream }
        ]
      });

      const ownPath = nested ? "skills/internal/SKILL.md" : "SKILL.md";

      const publisher = createRepo(path.join(fixture.sandbox, "internal-publisher"), {
        "monke.yml": declaration,
        [ownPath]:
          "---\nname: internal\ndescription: Internal skill.\nmetadata:\n  internal: true\n---\nOwned guidance.\n",
        "skills/public/SKILL.md":
          "---\nname: public\ndescription: Public skill.\n---\nPublic guidance.\n"
      });

      const add = ["skills", "add", `${publisher}#HEAD`, ...(project ? ["--project"] : [])];
      const explicit = [...add, "--skill", "internal"];
      await expect(runCliAsync(explicit, runtime)).rejects.toThrow(/internal.*collides/u);
      expect(readImportRecipeStore(registry).recipes).toStrictEqual([]);
      expect(existsSync(path.join(installed, "internal"))).toBe(false);
      await runCliAsync(add, runtime);
      expect(read(installed, "internal/SKILL.md")).toContain("Declared guidance.");
      await runCliAsync(
        ["skills", "remove", `${publisher}#HEAD`, ...(project ? ["--project"] : [])],
        runtime
      );
      rmSync(path.join(publisher, "monke.yml"));
      git(publisher, ["add", "-A"]);
      git(publisher, ["commit", "-m", "Remove declaration"]);
      await runCliAsync(explicit, runtime);
      const accepted = read(registry, "skills.lock.json");
      const marker = read(registry, "skills/.monke-restored.json");
      const guidance = read(installed, "internal/SKILL.md");
      write(publisher, "monke.yml", declaration);
      git(publisher, ["add", "."]);
      git(publisher, ["commit", "-m", "Declare colliding skill"]);

      for (const command of [
        explicit,
        add,
        ["skills", "update", ...(project ? ["--project"] : [])]
      ]) {
        await expect(runCliAsync(command, runtime)).rejects.toThrow(/internal.*collides/u);
        expect(read(registry, "skills.lock.json")).toBe(accepted);
        expect(read(registry, "skills/.monke-restored.json")).toBe(marker);
        expect(read(installed, "internal/SKILL.md")).toBe(guidance);
      }

      rmSync(path.join(publisher, ownPath));
      git(publisher, ["add", "-A"]);
      git(publisher, ["commit", "-m", "Retire own guidance"]);
      await runCliAsync(["skills", "update", ...(project ? ["--project"] : [])], runtime);
      expect(read(installed, "internal/SKILL.md")).toContain("Declared guidance.");
    }
  );

  it.each([
    { composed: false, project: false },
    { composed: true, project: true }
  ])(
    "keeps retained raw selectors across update and re-add with composed=$composed project=$project",
    async ({ composed, project }) => {
      const fixture = registryFixture();
      installInternalRootImporter(fixture.bin);
      fixture.runtime.env.INSTALL_INTERNAL_SKILLS = "";

      const consumer = createRepo(path.join(fixture.sandbox, "retained-consumer"), {
        "README.md": "Consumer.\n"
      });

      const runtime = project
        ? createTestRuntime({
            cwd: consumer,
            env: fixture.runtime.env,
            onStderr() {},
            onStdout() {}
          })
        : fixture.runtime;

      const registry = project
        ? path.join(consumer, ".git/monke-tools/skill-registry")
        : fixture.registry;

      const upstream = createRepo(path.join(fixture.sandbox, "retained-course"), {
        "skills/course/SKILL.md":
          "---\nname: course\ndescription: Course.\n---\nDeclared guidance.\n"
      });

      const publisher = createRepo(path.join(fixture.sandbox, "retained-publisher"), {
        "SKILL.md":
          "---\nname: Internal Guide\ndescription: Root.\nmetadata:\n  internal: true\n---\nAccepted internal root.\n",
        "skills/public/SKILL.md":
          "---\nname: Internal-Guide\ndescription: Child.\n---\nOther public child.\n",
        ...(composed
          ? {
              "monke.yml": stringify({
                skills: [
                  {
                    commit: git(upstream, ["rev-parse", "HEAD"]),
                    skills: ["course"],
                    source: upstream
                  }
                ]
              })
            }
          : {})
      });

      const flags = project ? ["--project"] : [];
      const add = ["skills", "add", `${publisher}#HEAD`, ...flags];
      const selectors = composed ? ["Internal Guide", "course"] : ["Internal Guide"];
      await runCliAsync([...add, "--skill", ...selectors], runtime);
      const accepted = read(registry, "skills/imported/internal-guide/SKILL.md");

      for (const command of [["skills", "update", ...flags], add, ["skills", "update", ...flags]]) {
        await runCliAsync(command, runtime);
        expect(readImportRecipeStore(registry).recipes[0]?.selection).toStrictEqual(selectors);
        expect(read(registry, "skills/imported/internal-guide/SKILL.md")).toBe(accepted);
      }

      rmSync(path.join(registry, "skills/imported"), { recursive: true });
      rmSync(path.join(registry, "skills/.monke-restored.json"));
      await runCliAsync(["skills", "update", ...flags], runtime);
      expect(readImportRecipeStore(registry).recipes[0]?.selection).toStrictEqual(selectors);
      expect(read(registry, "skills/imported/internal-guide/SKILL.md")).toBe(accepted);
      expect(existsSync(path.join(registry, "skills/imported/course"))).toBe(composed);
    }
  );

  it.each([
    { project: false, version: 3 },
    { project: true, version: 4 }
  ])(
    "recovers cold internal guidance from implicit machine v$version selections with project=$project",
    async ({ project, version }) => {
      const fixture = registryFixture();
      installInternalRootImporter(fixture.bin);
      fixture.runtime.env.INSTALL_INTERNAL_SKILLS = "";

      const consumer = createRepo(path.join(fixture.sandbox, "implicit-consumer"), {
        "README.md": "Consumer.\n"
      });

      const runtime = project
        ? createTestRuntime({
            cwd: consumer,
            env: fixture.runtime.env,
            onStderr() {},
            onStdout() {}
          })
        : fixture.runtime;

      const registry = project
        ? path.join(consumer, ".git/monke-tools/skill-registry")
        : fixture.registry;

      const installed = project
        ? path.join(consumer, ".agents/skills/monke-tools/imported")
        : fixture.installed.codex;

      const rootSkill = (body: string) =>
        `---\nname: Guide\ndescription: Root.\nmetadata:\n  internal: true\n---\n${body}\n`;

      const publisher = createRepo(path.join(fixture.sandbox, "implicit-publisher"), {
        "SKILL.md": rootSkill("Accepted internal root."),
        "skills/public/SKILL.md": "---\nname: Guide\ndescription: Child.\n---\nPublic child.\n"
      });

      const source = `${publisher}#HEAD`;
      const flags = project ? ["--project"] : [];
      await runCliAsync(["skills", "add", source, ...flags, "--skill", "Guide"], runtime);
      await runCliAsync(
        [
          "skills",
          "policy",
          source,
          "guide",
          ...flags,
          "--description",
          "Consumer trigger.",
          "--model-invocation",
          "deny"
        ],
        runtime
      );
      const accepted = read(installed, "guide/SKILL.md");
      const [recorded] = readImportRecipeStore(registry).recipes;

      if (!recorded) {
        throw new Error("Missing accepted machine recipe");
      }

      const { commit, selection: _selection, ...implicit } = recorded;

      if (version === 3) {
        write(
          registry,
          "skills.lock.json",
          JSON.stringify({
            recipes: [
              {
                ...implicit,
                lock: {
                  commit,
                  digest: guidanceDigest(registry, recorded.skills),
                  importerVersion: "1.7.0",
                  materializerVersion: 1,
                  repository: publisher,
                  subpath: "",
                  updateRef: "HEAD"
                }
              }
            ],
            version
          })
        );
      } else {
        writeImportRecipeStore(registry, { recipes: [{ ...implicit, commit }], version: 4 });
      }

      rmSync(path.join(registry, "skills/imported"), { recursive: true });
      rmSync(path.join(registry, "skills/.monke-restored.json"));
      await runCliAsync(["skills", "update", ...flags], runtime);
      expect(read(installed, "guide/SKILL.md")).toBe(accepted);
      expect(readImportRecipeStore(registry).recipes[0]).toMatchObject({
        commit,
        skills: [
          { description: "Consumer trigger.", disableModelInvocation: true, selector: "Guide" }
        ]
      });

      write(publisher, "SKILL.md", rootSkill("Updated internal root."));
      git(publisher, ["add", "."]);
      git(publisher, ["commit", "-m", "Advance the explicitly accepted internal root"]);
      await runCliAsync(["skills", "update", ...flags], runtime);
      expect(read(installed, "guide/SKILL.md")).toBe(
        accepted.replace("Accepted internal root.", "Updated internal root.")
      );
      expect(readImportRecipeStore(registry).recipes[0]?.commit).toBe(
        git(publisher, ["rev-parse", "HEAD"])
      );
    }
  );

  it("preserves internal guidance during machine explicit replay when a public child has the same name", async () => {
    const fixture = registryFixture();
    installInternalRootImporter(fixture.bin);
    fixture.runtime.env.INSTALL_INTERNAL_SKILLS = "";

    const upstream = createRepo(path.join(fixture.sandbox, "declared-source"), {
      "skills/course/SKILL.md": "---\nname: course\ndescription: Course.\n---\nDeclared.\n",
      "skills/internal/SKILL.md":
        "---\nname: internal\ndescription: External.\n---\nConflicting external.\n"
    });

    const publisher = createRepo(path.join(fixture.sandbox, "equal-names"), {
      "monke.yml": stringify({
        skills: [
          { commit: git(upstream, ["rev-parse", "HEAD"]), skills: ["course"], source: upstream }
        ]
      }),
      "SKILL.md":
        "---\nname: internal\ndescription: Root.\nmetadata:\n  internal: true\n---\nInternal root.\n",
      "skills/public/SKILL.md": "---\nname: internal\ndescription: Child.\n---\nPublic child.\n"
    });

    await runCliAsync(
      ["skills", "add", `${publisher}#HEAD`, "--skill", "internal"],
      fixture.runtime
    );
    const accepted = read(fixture.registry, "skills/imported/internal/SKILL.md");
    expect(accepted).toContain("Internal root.");
    const lock = read(fixture.registry, "skills.lock.json");
    rmSync(path.join(fixture.registry, "skills/imported"), { recursive: true });
    rmSync(path.join(fixture.registry, "skills/.monke-restored.json"));
    write(
      publisher,
      "monke.yml",
      stringify({
        skills: [
          { commit: git(upstream, ["rev-parse", "HEAD"]), skills: ["internal"], source: upstream }
        ]
      })
    );
    git(publisher, ["add", "."]);
    git(publisher, ["commit", "-m", "Declare conflicting external"]);
    await expect(runCliAsync(["skills", "update"], fixture.runtime)).rejects.toThrow(
      /internal.*collides/u
    );
    expect(read(fixture.registry, "skills.lock.json")).toBe(lock);
    expect(read(fixture.registry, "skills/imported/internal/SKILL.md")).toBe(accepted);
  });

  it("rejects ambiguous discovery identities during machine wildcard acceptance", async () => {
    const fixture = registryFixture();
    installInternalRootImporter(fixture.bin);
    fixture.runtime.env.INSTALL_INTERNAL_SKILLS = "";

    const publisher = createRepo(path.join(fixture.sandbox, "ambiguous-wildcard"), {
      "skills/public/SKILL.md": "---\nname: internal\ndescription: Child.\n---\nAccepted child.\n"
    });

    const add = ["skills", "add", `${publisher}#HEAD`];
    await runCliAsync(add, fixture.runtime);
    const accepted = read(fixture.registry, "skills/imported/internal/SKILL.md");
    const lock = read(fixture.registry, "skills.lock.json");
    write(
      publisher,
      "SKILL.md",
      "---\nname: internal\ndescription: Root.\nmetadata:\n  internal: true\n---\nDifferent root.\n"
    );
    git(publisher, ["add", "."]);
    git(publisher, ["commit", "-m", "Introduce ambiguous root"]);

    for (const command of [add, ["skills", "update"]]) {
      await expect(runCliAsync(command, fixture.runtime)).rejects.toThrow(
        "Ambiguous Skill import selector internal"
      );
      expect(read(fixture.registry, "skills.lock.json")).toBe(lock);
      expect(read(fixture.registry, "skills/imported/internal/SKILL.md")).toBe(accepted);
    }
  });

  it("recovers cold guidance from composed wildcard selections in a project", async () => {
    const fixture = registryFixture();
    installInternalRootImporter(fixture.bin);
    fixture.runtime.env.INSTALL_INTERNAL_SKILLS = "";

    const consumer = createRepo(path.join(fixture.sandbox, "consumer"), {
      "README.md": "Consumer.\n"
    });

    const runtime = createTestRuntime({
      cwd: consumer,
      env: fixture.runtime.env,
      onStderr() {},
      onStdout() {}
    });

    const registry = path.join(consumer, ".git/monke-tools/skill-registry");

    const upstream = createRepo(path.join(fixture.sandbox, "declared-source"), {
      "skills/course/SKILL.md":
        "---\nname: course\ndescription: Declared course.\n---\nDeclared guidance.\n"
    });

    const publisher = createRepo(path.join(fixture.sandbox, "cold-publisher"), {
      "monke.yml": stringify({
        skills: [
          { commit: git(upstream, ["rev-parse", "HEAD"]), skills: ["course"], source: upstream }
        ]
      }),
      "SKILL.md":
        "---\nname: internal\ndescription: Internal skill.\nmetadata:\n  internal: true\n---\nInternal.\n",
      "skills/public/references/details.md": "Pinned support asset.\n",
      "skills/public/SKILL.md":
        "---\nname: public\ndescription: Public skill.\n---\nPublic guidance.\n"
    });

    await runCliAsync(["skills", "add", `${publisher}#HEAD`, "--project"], runtime);
    const accepted = read(registry, "skills.lock.json");
    const guidance = read(registry, "skills/imported/public/SKILL.md");
    rmSync(path.join(registry, "skills/imported"), { recursive: true });
    rmSync(path.join(registry, "skills/.monke-restored.json"));
    await runCliAsync(["skills", "update", "--project"], runtime);
    expect(read(registry, "skills.lock.json")).toBe(accepted);
    expect(read(registry, "skills/imported/public/SKILL.md")).toBe(guidance);
    expect(read(registry, "skills/imported/public/references/details.md")).toBe(
      "Pinned support asset.\n"
    );
    expect(read(registry, "skills/imported/course/SKILL.md")).toContain("Declared guidance.");
    expect(existsSync(path.join(registry, "skills/imported/internal"))).toBe(false);
  });

  it.each(["git", "link"] as const)(
    "spans own skills and declared imports in %s publisher selections",
    async (kind) => {
      const fixture = registryFixture();
      installGitImporter(fixture);

      const upstream = createRepo(path.join(fixture.sandbox, "declared-source"), {
        "README.md": "Declared source.\n"
      });

      writeSkill(path.join(upstream, "skills"), "selected-import", "Selected import.\n");
      git(upstream, ["add", "."]);
      git(upstream, ["commit", "-m", "Upstream skill"]);

      const publisher = createRepo(path.join(fixture.sandbox, "publisher"), {
        "README.md": "Publisher.\n"
      });

      writeSkill(path.join(publisher, "skills"), "own-skill", "Publisher instructions.\n");
      write(
        publisher,
        "monke.yml",
        stringify({
          skills: [
            {
              commit: git(upstream, ["rev-parse", "HEAD"]),
              skills: ["selected-import"],
              source: upstream
            }
          ]
        })
      );
      git(publisher, ["add", "."]);
      git(publisher, ["commit", "-m", "Publish accepted imports"]);
      await runCliAsync(
        [
          "skills",
          "add",
          kind === "git" ? `${publisher}#HEAD` : publisher,
          ...(kind === "link" ? ["--link"] : []),
          "--skill",
          "selected-import"
        ],
        fixture.runtime
      );
      expect(read(fixture.installed.codex, "selected-import/SKILL.md")).toContain(
        "Selected import."
      );
      expect(existsSync(path.join(fixture.installed.codex, "own-skill"))).toBe(false);
      expect(existsSync(path.join(publisher, "skills/imported/selected-import/SKILL.md"))).toBe(
        kind === "link"
      );

      const ignored =
        kind === "link"
          ? git(publisher, ["check-ignore", "skills/imported/selected-import/SKILL.md"])
          : "";

      expect(ignored).toBe(kind === "link" ? "skills/imported/selected-import/SKILL.md" : "");
    }
  );

  it("fails on a declared import collision without publishing a recipe or agent skill", async () => {
    const fixture = registryFixture();
    installGitImporter(fixture);

    const upstream = createRepo(path.join(fixture.sandbox, "declared-source"), {
      "README.md": "Source.\n"
    });

    writeSkill(path.join(upstream, "skills"), "collision", "Imported instructions.\n");
    git(upstream, ["add", "."]);
    git(upstream, ["commit", "-m", "Upstream skill"]);

    const publisher = createRepo(path.join(fixture.sandbox, "publisher"), {
      "README.md": "Publisher.\n"
    });

    writeSkill(path.join(publisher, "skills"), "collision", "Owned instructions.\n");
    write(
      publisher,
      "monke.yml",
      stringify({
        skills: [
          { commit: git(upstream, ["rev-parse", "HEAD"]), skills: ["collision"], source: upstream }
        ]
      })
    );
    git(publisher, ["add", "."]);
    git(publisher, ["commit", "-m", "Conflicting collection"]);
    await expect(
      runCliAsync(["skills", "add", `${publisher}#HEAD`, "--skill", "collision"], fixture.runtime)
    ).rejects.toThrow(/collision.*collides/u);
    expect(readImportRecipeStore(fixture.registry).recipes).toStrictEqual([]);
    expect(existsSync(path.join(fixture.installed.codex, "collision"))).toBe(false);
  });

  it("lets a publisher publish only declared imports without resolving another level", async () => {
    const fixture = registryFixture();
    installGitImporter(fixture);

    const upstream = createRepo(path.join(fixture.sandbox, "declared-source"), {
      "monke.yml": "skills:\n  - source: owner/unavailable\n    skills: [unwanted-nested]\n",
      "README.md": "Source.\n"
    });

    writeSkill(path.join(upstream, "skills"), "selected-import", "One level only.\n");
    git(upstream, ["add", "."]);
    git(upstream, ["commit", "-m", "Upstream skill"]);

    const publisher = createRepo(path.join(fixture.sandbox, "publisher"), {
      "monke.yml": stringify({
        skills: [
          {
            commit: git(upstream, ["rev-parse", "HEAD"]),
            skills: ["selected-import"],
            source: upstream
          }
        ]
      })
    });

    await runCliAsync(["skills", "add", `${publisher}#HEAD`], fixture.runtime);
    expect(read(fixture.installed.codex, "selected-import/SKILL.md")).toContain("One level only.");
    expect(existsSync(path.join(fixture.installed.codex, "unwanted-nested"))).toBe(false);
  });

  it.each([
    { selection: "implicit", version: 3 },
    { selection: "implicit", version: 4 },
    { selection: "wildcard", version: 4 },
    { selection: "explicit", version: 4 }
  ] as const)(
    "preserves $selection selections from v$version recipes on re-add",
    async ({ selection, version }) => {
      const fixture = registryFixture();
      installGitImporter(fixture);

      const upstream = createRepo(path.join(fixture.sandbox, "legacy-subset"), {
        "skills/other/SKILL.md":
          "---\nname: other\ndescription: Other trigger.\n---\nOther first revision.\n",
        "skills/selected/SKILL.md":
          "---\nname: selected\ndescription: Original trigger.\n---\nSelected first revision.\n"
      });

      const source = `${upstream}#HEAD`;
      await runCliAsync(["skills", "add", source, "--skill", "selected"], fixture.runtime);
      const commit = git(upstream, ["rev-parse", "HEAD"]);
      write(
        fixture.registry,
        "skills.lock.json",
        JSON.stringify({
          recipes: [
            {
              ...(version === 3
                ? { lock: { commit, repository: upstream, subpath: "", updateRef: "HEAD" } }
                : { commit }),
              ...(selection === "wildcard" ? { selection: ["*"] } : {}),
              skills: [
                {
                  description: "Accepted trigger.",
                  ...(version === 3
                    ? { disableModelInvocation: true, kind: "skill", selector: "selected" }
                    : { modelInvocation: "deny" }),
                  slug: "selected"
                }
              ],
              source
            }
          ],
          version
        })
      );
      await runCliAsync(["skills", "list"], fixture.runtime);
      await runCliAsync(
        [
          "skills",
          "add",
          source,
          ...(selection === "explicit" ? ["--replace", "--skill", "other"] : [])
        ],
        fixture.runtime
      );
      const selected = selection !== "explicit";
      const other = selection !== "implicit";

      const expectedSelection = { explicit: "other", implicit: "selected", wildcard: "*" }[
        selection
      ];

      expect(existsSync(path.join(fixture.installed.codex, "selected/SKILL.md"))).toBe(selected);
      expect(existsSync(path.join(fixture.installed.codex, "other/SKILL.md"))).toBe(other);
      expect(JSON.parse(read(fixture.registry, "skills.lock.json"))).toMatchObject({
        recipes: [{ selection: [expectedSelection] }]
      });
      writeSkill(path.join(upstream, "skills"), "selected", "Selected second revision.\n");
      writeSkill(path.join(upstream, "skills"), "other", "Other second revision.\n");
      git(upstream, ["add", "."]);
      git(upstream, ["commit", "-m", "Advance both skills"]);
      await runCliAsync(["skills", "update"], fixture.runtime);
      expect(existsSync(path.join(fixture.installed.codex, "selected/SKILL.md"))).toBe(selected);
      expect(existsSync(path.join(fixture.installed.codex, "other/SKILL.md"))).toBe(other);
      const selectedContent = selected ? read(fixture.installed.codex, "selected/SKILL.md") : "";
      const otherContent = other ? read(fixture.installed.codex, "other/SKILL.md") : "";
      expect(selectedContent.includes("Selected second revision.")).toBe(selected);
      expect(selectedContent.includes("description: Accepted trigger.")).toBe(selected);
      expect(selectedContent.includes("disable-model-invocation: true")).toBe(selected);
      expect(otherContent.includes("Other second revision.")).toBe(other);
    }
  );
});
