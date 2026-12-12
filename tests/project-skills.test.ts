import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync
} from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";

import { readImportRecipeStore } from "../scripts/skill-import-recipes.ts";
import { getExpectedWorktreePath } from "../src/git.ts";
import { loadGlobalMonkeConfig, saveGlobalMonkeConfig } from "../src/global-config.ts";
import { runCliAsync } from "../src/index.ts";
import { projectSkillRegistry } from "../src/project-skills.ts";
import {
  createRepo,
  git,
  installFakeCodexSummary,
  installFakeCodiff,
  makeTempDir,
  read,
  write
} from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

function fixture() {
  const sandbox = makeTempDir("project-skills");

  const repo = createRepo(path.join(sandbox, "consumer"), {
    ".claude/CLAUDE.md": "Project instructions.\n",
    ".codex/AGENTS.md": "Project instructions.\n",
    ".gitignore": ".env\n",
    "monke.yml": "apps: {}\n"
  });

  const monkeHome = path.join(sandbox, "monke-home");
  const home = path.join(sandbox, "home");
  const bin = path.join(sandbox, "bin");
  installFakeCodiff(bin);
  installFakeCodexSummary(bin);
  saveGlobalMonkeConfig(monkeHome, {
    diffAdapter: "codiff",
    skillInstallPreference: {
      targets: [
        { kind: "codex" },
        { kind: "claude" },
        { kind: "cursor" },
        { kind: "custom", path: path.join(home, "custom-skills") }
      ]
    },
    version: 1
  });
  const source = path.join(sandbox, "ms", "skills");
  writeSkill(source, "ms-view", "First version.\n");
  writeSkill(source, "ms-share", "Share instructions.\n");
  let stdout = "";

  const env = {
    HOME: home,
    MONKE_HOME: monkeHome,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`
  };

  const runtimeAt = (cwd: string) =>
    createTestRuntime({
      cwd,
      env,
      onStderr() {},
      onStdout(message) {
        stdout += message;
      }
    });

  const runtime = runtimeAt(repo);
  const registry = projectSkillRegistry(runtime).root;

  const installedAt = (checkout: string, slug: string) => [
    path.join(checkout, ".agents", "skills", "monke-tools", "imported", slug),
    path.join(checkout, ".claude", "skills", slug),
    path.join(checkout, ".cursor", "skills", "monke-tools", "imported", slug)
  ];

  return {
    home,
    installedAt,
    monkeHome,
    registry,
    repo,
    runtime,
    runtimeAt,
    sandbox,
    source,
    stdout: () => stdout
  };
}

function writeSkill(source: string, slug: string, body: string) {
  write(
    source,
    `${slug}/SKILL.md`,
    `---\nname: ${slug}\ndescription: Use Monke See.\n---\n${body}`
  );
}

describe("project skill installation", () => {
  it("preserves YAML anchors and comments used by other metadata when overriding descriptions", async () => {
    const f = fixture();
    write(
      f.source,
      "ms-view/SKILL.md",
      "---\nname: ms-view\ndescription: &desc Use Monke See. # Keep this comment\nmetadata:\n  summary: *desc\n---\nInstructions.\n"
    );
    await runCliAsync(["skills", "add", f.source, "--project", "--name", "ms"], f.runtime);
    await runCliAsync(
      [
        "skills",
        "policy",
        "ms",
        "ms-view",
        "--project",
        "--description",
        "Use to view local files."
      ],
      f.runtime
    );
    const markdown = read(f.source, "ms-view/SKILL.md");
    expect(parse(markdown.split("---")[1] ?? "")).toMatchObject({
      description: "Use to view local files.",
      metadata: { summary: "Use to view local files." }
    });
    expect(markdown).toContain("# Keep this comment");
    expect(markdown.split("---")[2]).toBe("\nInstructions.\n");
  });

  it("applies project description overrides to every target and keeps them across source refresh", async () => {
    const f = fixture();
    await runCliAsync(["skills", "add", f.source, "--project", "--name", "ms"], f.runtime);
    await runCliAsync(
      [
        "skills",
        "policy",
        "ms",
        "ms-view",
        "--project",
        "--description",
        "Use to view local files."
      ],
      f.runtime
    );
    writeSkill(f.source, "ms-view", "Updated instructions.\n");
    await runCliAsync(["skills", "update", "--project"], f.runtime);

    for (const destination of f.installedAt(f.repo, "ms-view")) {
      expect(read(destination, "SKILL.md")).toContain("description: Use to view local files.");
      expect(read(destination, "SKILL.md")).toContain("Updated instructions.");
      expect(existsSync(path.join(destination, "agents/openai.yaml"))).toBeFalsy();
    }

    expect(readImportRecipeStore(f.registry).recipes[0]?.skills).toContainEqual({
      description: "Use to view local files.",
      kind: "skill",
      selector: "ms-view",
      slug: "ms-view"
    });
    expect(existsSync(path.join(f.monkeHome, "skill-registry"))).toBeFalsy();
  });

  it("links local sources by default, including supporting files, without global installation", async () => {
    const f = fixture();
    write(f.source, "ms-view/references/usage.md", "First reference.\n");
    writeSkill(path.join(f.source, "..", ".agents/skills"), "consumed-skill", "Not published.\n");
    mkdirSync(path.join(f.repo, "nested"));
    await runCliAsync(
      ["skills", "add", path.join(f.source, ".."), "--project", "--skill", "ms-view"],
      f.runtimeAt(path.join(f.repo, "nested"))
    );
    expect(
      lstatSync(path.join(f.registry, "skills/imported/ms-view")).isSymbolicLink()
    ).toBeTruthy();

    for (const destination of f.installedAt(f.repo, "ms-view")) {
      expect(realpathSync(destination)).toBe(path.join(f.source, "ms-view"));
      expect(read(destination, "references/usage.md")).toBe("First reference.\n");
    }

    writeSkill(f.source, "ms-view", "Second version.\n");
    write(f.source, "ms-view/references/usage.md", "Second reference.\n");

    for (const destination of f.installedAt(f.repo, "ms-view")) {
      expect(read(destination, "SKILL.md")).toContain("Second version.");
      expect(read(destination, "references/usage.md")).toBe("Second reference.\n");
    }

    expect(f.installedAt(f.repo, "ms-share").some(existsSync)).toBeFalsy();
    expect(existsSync(path.join(f.monkeHome, "skill-registry"))).toBeFalsy();
    expect(existsSync(f.home)).toBeFalsy();
    expect(read(f.repo, ".claude/CLAUDE.md")).toBe("Project instructions.\n");
    expect(read(f.repo, ".codex/AGENTS.md")).toBe("Project instructions.\n");
    expect(git(f.repo, ["status", "--porcelain"])).toBe("");
    await runCliAsync(["skills", "list", "--project"], f.runtime);
    expect(f.stdout()).toContain("ms\tlink\t1 selected");
  });

  it("preserves project skills on collision and leaves the registration unpublished", async () => {
    const f = fixture();
    writeSkill(path.join(f.repo, ".claude/skills"), "ms-view", "User-owned instructions.\n");
    await expect(runCliAsync(["skills", "add", f.source, "--project"], f.runtime)).rejects.toThrow(
      /Refusing to overwrite/u
    );
    expect(read(f.repo, ".claude/skills/ms-view/SKILL.md")).toContain("User-owned instructions.");
    expect(readImportRecipeStore(f.registry).recipes).toStrictEqual([]);
    expect(existsSync(path.join(f.repo, ".agents/skills/monke-tools"))).toBeFalsy();
    expect(read(f.source, "ms-view/SKILL.md")).toContain("First version.");
  });

  it("prevents project targets from writing through an agent directory linked outside the repo", async () => {
    const f = fixture();
    const external = path.join(f.home, "global-claude");
    mkdirSync(external, { recursive: true });
    symlinkSync(external, path.join(f.repo, ".claude/skills"), "dir");
    await expect(runCliAsync(["skills", "add", f.source, "--project"], f.runtime)).rejects.toThrow(
      /outside this checkout/u
    );
    expect(existsSync(path.join(external, "ms-view"))).toBeFalsy();
    expect(readImportRecipeStore(f.registry).recipes).toStrictEqual([]);
    expect(existsSync(path.join(f.repo, ".agents/skills/monke-tools"))).toBeFalsy();
  });

  it("rejects project targets whose Agent skill roots alias each other before publishing", async () => {
    const f = fixture();
    const agentsSkills = path.join(f.repo, ".agents/skills");
    mkdirSync(agentsSkills, { recursive: true });
    symlinkSync(agentsSkills, path.join(f.repo, ".claude/skills"), "dir");
    await expect(runCliAsync(["skills", "add", f.source, "--project"], f.runtime)).rejects.toThrow(
      /Codex at .* and Claude at .* overlap as Agent skill roots/u
    );
    expect(readImportRecipeStore(f.registry).recipes).toStrictEqual([]);
    expect(loadGlobalMonkeConfig(f.registry).skillInstallPreference).toBeUndefined();
    expect(existsSync(path.join(agentsSkills, "monke-tools"))).toBeFalsy();
    expect(existsSync(path.join(agentsSkills, "ms-view"))).toBeFalsy();
  });

  it.each(["directory", "read-only"] as const)(
    "rejects a %s in exclusion preflight before publishing links",
    async (kind) => {
      const f = fixture();
      const exclude = path.join(f.repo, ".git/info/exclude");

      if (kind === "directory") {
        rmSync(exclude);
        mkdirSync(exclude);
      } else {
        chmodSync(exclude, 0o444);
      }

      try {
        await expect(
          runCliAsync(["skills", "add", f.source, "--project"], f.runtime)
        ).rejects.toThrow(/Project skill exclusions/u);
        expect(readImportRecipeStore(f.registry).recipes).toStrictEqual([]);
        expect(existsSync(path.join(f.repo, ".agents/skills/monke-tools"))).toBeFalsy();
      } finally {
        if (kind === "read-only") {
          chmodSync(exclude, 0o644);
        }
      }
    }
  );

  it.each([false, true])(
    "restores project projections after a failed exclusion write with an internal alias=%s",
    async (alias) => {
      const f = fixture();
      const physical = path.join(f.repo, alias ? "local-skills" : ".claude/skills");
      mkdirSync(physical, { recursive: true });

      if (alias) {
        symlinkSync(physical, path.join(f.repo, ".claude/skills"), "dir");
      }

      const exclude = path.join(f.repo, ".git/info/exclude");
      const original = read(f.repo, ".git/info/exclude");
      f.runtime.writeStderr = (message) => {
        if (message.startsWith("Linked monke-tools skills")) {
          chmodSync(exclude, 0o444);
        }
      };

      try {
        await expect(
          runCliAsync(["skills", "add", f.source, "--project"], f.runtime)
        ).rejects.toThrow(/not writable/u);
        expect(readImportRecipeStore(f.registry).recipes).toStrictEqual([]);

        for (const destination of f.installedAt(f.repo, "ms-view")) {
          expect(existsSync(destination)).toBeFalsy();
        }

        expect(realpathSync(path.join(f.repo, ".claude/skills"))).toBe(physical);
        expect(existsSync(path.join(physical, "ms-view"))).toBeFalsy();
        expect(existsSync(path.join(physical, ".monke-tools-flat-skills.json"))).toBeFalsy();
        expect(read(f.repo, ".git/info/exclude")).toBe(original);
        expect(read(f.source, "ms-view/SKILL.md")).toContain("First version.");
      } finally {
        chmodSync(exclude, 0o644);
      }
    }
  );

  it("preserves the source, unrelated project skills, and Git exclusions on removal", async () => {
    const f = fixture();
    write(f.repo, ".git/info/exclude", "# User exclusions\nlocal-notes\n");
    await runCliAsync(["skills", "add", f.source, "--name", "ms", "--project"], f.runtime);
    writeSkill(path.join(f.repo, ".claude/skills"), "personal", "Personal instructions.\n");
    await runCliAsync(["skills", "remove", "ms", "--project"], f.runtime);

    for (const destination of f.installedAt(f.repo, "ms-view")) {
      expect(lstatSync(destination, { throwIfNoEntry: false })).toBeUndefined();
    }

    expect(read(f.source, "ms-view/SKILL.md")).toContain("First version.");
    expect(read(f.repo, ".claude/skills/personal/SKILL.md")).toContain("Personal instructions.");
    expect(read(f.repo, ".git/info/exclude")).toContain("# User exclusions\nlocal-notes\n");
    expect(git(f.repo, ["status", "--porcelain", "--untracked-files=all"])).toContain(
      ".claude/skills/personal/"
    );
    expect(readImportRecipeStore(f.registry).recipes).toStrictEqual([]);
  });

  it("upgrades a pre-manifest project Skill namespace on the next project update", async () => {
    const f = fixture();
    await runCliAsync(["skills", "add", f.source, "--project"], f.runtime);
    const namespace = path.join(f.repo, ".agents/skills/monke-tools");
    rmSync(path.join(namespace, ".monke-tools-namespace.json"));
    await runCliAsync(["skills", "update", "--project"], f.runtime);
    expect(JSON.parse(read(namespace, ".monke-tools-namespace.json"))).toMatchObject({
      links: [{ name: "imported", sourcePath: path.join(f.registry, "skills/imported") }],
      managedBy: "monke-tools",
      version: 1
    });
  });

  it("rediscovers added and removed folders on project update", async () => {
    const f = fixture();
    await runCliAsync(["skills", "add", f.source, "--name", "ms", "--project"], f.runtime);
    rmSync(path.join(f.source, "ms-share"), { recursive: true });
    writeSkill(f.source, "ms-ops", "New skill.\n");
    await runCliAsync(["skills", "update", "--project"], f.runtime);

    for (const destination of f.installedAt(f.repo, "ms-ops")) {
      expect(realpathSync(destination)).toBe(path.join(f.source, "ms-ops"));
    }

    expect(f.installedAt(f.repo, "ms-share").some(existsSync)).toBeFalsy();
    expect(git(f.repo, ["status", "--porcelain"])).toBe("");
  });

  it("recreates the shared registrations in a Session worktree on spawn and setup", async () => {
    const f = fixture();
    await runCliAsync(["skills", "add", f.source, "--name", "ms", "--project"], f.runtime);
    await runCliAsync(["spawn", "feature/demo"], f.runtime);
    const worktree = getExpectedWorktreePath(f.monkeHome, f.repo, "feature/demo");
    const worktreeRuntime = f.runtimeAt(worktree);
    expect(projectSkillRegistry(worktreeRuntime).root).toBe(f.registry);

    for (const destination of f.installedAt(worktree, "ms-view")) {
      expect(realpathSync(destination)).toBe(path.join(f.source, "ms-view"));
    }

    rmSync(path.join(worktree, ".claude/skills/ms-view"));
    await runCliAsync(["setup"], worktreeRuntime);
    expect(realpathSync(path.join(worktree, ".claude/skills/ms-view"))).toBe(
      path.join(f.source, "ms-view")
    );
    writeSkill(f.source, "ms-view", "Updated source.\n");

    for (const checkout of [f.repo, worktree]) {
      for (const destination of f.installedAt(checkout, "ms-view")) {
        expect(read(destination, "SKILL.md")).toContain("Updated source.");
      }

      expect(git(checkout, ["status", "--porcelain"])).toBe("");
    }

    await runCliAsync(["skills", "list", "--project"], worktreeRuntime);
    expect(f.stdout()).toContain("ms\tlink\t2 selected");
  });

  it.each([false, true])(
    "restores links on setup without monke.yml in a linked worktree=%s",
    async (linkedWorktree) => {
      const f = fixture();

      const sourceRepo = createRepo(path.join(f.sandbox, "configless"), {
        "README.md": "Skill consumer.\n"
      });

      const checkout = linkedWorktree ? path.join(f.sandbox, "worktree") : sourceRepo;

      if (linkedWorktree) {
        git(sourceRepo, ["worktree", "add", "-b", "feature/skills", checkout]);
      }

      await runCliAsync(["skills", "add", f.source, "--project"], f.runtimeAt(checkout));

      for (const agent of [".agents", ".claude", ".cursor"]) {
        rmSync(path.join(checkout, agent, "skills"), { recursive: true });
      }

      const nested = path.join(checkout, "nested");
      mkdirSync(nested);
      await runCliAsync(["setup"], f.runtimeAt(nested));

      for (const destination of f.installedAt(checkout, "ms-view")) {
        expect(realpathSync(destination)).toBe(path.join(f.source, "ms-view"));
      }

      expect(existsSync(path.join(checkout, ".env"))).toBeFalsy();
    }
  );

  it("gives each consumer repo its own selection of the same source", async () => {
    const f = fixture();
    const other = createRepo(path.join(f.sandbox, "other"), { "README.md": "Other consumer.\n" });
    await runCliAsync(
      ["skills", "add", f.source, "--name", "ms", "--project", "--skill", "ms-view"],
      f.runtime
    );
    await runCliAsync(
      ["skills", "add", f.source, "--name", "ms", "--project", "--skill", "ms-share"],
      f.runtimeAt(other)
    );
    await runCliAsync(["skills", "remove", "ms", "--project"], f.runtime);

    for (const destination of f.installedAt(other, "ms-share")) {
      expect(realpathSync(destination)).toBe(path.join(f.source, "ms-share"));
    }

    expect(f.installedAt(other, "ms-view").some(existsSync)).toBeFalsy();
    expect(git(other, ["status", "--porcelain"])).toBe("");
  });

  it("inherits the project-capable agents from a global all selection", async () => {
    const f = fixture();
    saveGlobalMonkeConfig(f.monkeHome, {
      diffAdapter: "codiff",
      skillInstallPreference: { targets: [{ kind: "all" }] },
      version: 1
    });

    await runCliAsync(["skills", "add", f.source, "--project", "--skill", "ms-view"], f.runtime);

    for (const destination of f.installedAt(f.repo, "ms-view")) {
      expect(realpathSync(destination)).toBe(path.join(f.source, "ms-view"));
    }

    expect(existsSync(path.join(f.repo, ".gemini"))).toBeFalsy();
    expect(loadGlobalMonkeConfig(f.registry).skillInstallPreference).toStrictEqual({
      targets: [{ kind: "codex" }, { kind: "claude" }, { kind: "cursor" }]
    });
  });

  it("lets an unconfigured user link into a fresh repository before its first commit", async () => {
    const f = fixture();
    rmSync(path.join(f.monkeHome, "config.yml"));
    const fresh = path.join(f.sandbox, "fresh");
    mkdirSync(fresh);
    git(fresh, ["init"]);
    await runCliAsync(["skills", "add", f.source, "--project"], f.runtimeAt(fresh));

    for (const agent of [".agents", ".claude", ".cursor"]) {
      rmSync(path.join(fresh, agent, "skills"), { recursive: true });
    }

    await runCliAsync(["setup"], f.runtimeAt(fresh));

    for (const destination of f.installedAt(fresh, "ms-view")) {
      expect(realpathSync(destination)).toBe(path.join(f.source, "ms-view"));
    }

    expect(git(fresh, ["status", "--porcelain"])).toBe("");
  });
});
