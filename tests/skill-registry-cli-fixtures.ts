import { rmSync } from "node:fs";
import path from "node:path";

import { stringify } from "yaml";

import { saveGlobalMonkeConfig } from "../src/global-config.ts";
import { runCliAsync } from "../src/index.ts";
import { shellQuote } from "../src/shell-quote.ts";
import {
  createRepo,
  git,
  installFakeCodexSummary,
  installFakeCodiff,
  makeTempDir,
  read,
  write,
  writeExecutable,
  writeGlobalInstructionsSource
} from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";
import { selectActiveLocalInstall, selectActiveReleaseInstall } from "./skills-fixtures.ts";

export function registryFixture(install: "local" | "release" = "release") {
  const sandbox = makeTempDir("skill-registry");
  const monkeHome = path.join(sandbox, "monke-home");
  const home = path.join(sandbox, "home");

  const guidance =
    install === "local"
      ? selectActiveLocalInstall(monkeHome, path.join(sandbox, "active-checkout"))
      : selectActiveReleaseInstall(monkeHome);

  const checkout = path.join(sandbox, "private-course");
  const source = path.join(checkout, ".claude", "skills");
  const registry = path.join(monkeHome, "skill-registry");
  const bin = path.join(sandbox, "bin");
  const codiffLog = installFakeCodiff(bin);
  installFakeCodexSummary(bin);
  let stdout = "";

  const runtime = createTestRuntime({
    cwd: sandbox,
    env: {
      HOME: home,
      MONKE_HOME: monkeHome,
      // Without a configured cache, every importer run first spawns `npm config get cache`.
      npm_config_cache: path.join(home, ".npm"),
      PATH: `${bin}${path.delimiter}${process.env.PATH}`
    },
    onStderr: () => undefined,
    onStdout(message) {
      stdout += message;
    }
  });

  writeSkill(
    path.join(guidance, "skills/internal"),
    "monke-tools-core",
    "Internal instructions.\n"
  );
  writeGlobalInstructionsSource(guidance, "Team instructions.\n");
  saveGlobalMonkeConfig(monkeHome, {
    diffAdapter: "codiff",
    skillInstallPreference: {
      targets: [{ kind: "claude" }, { kind: "codex" }, { kind: "cursor" }]
    },
    version: 1
  });
  writeSkill(source, "typography", "Course instructions.\n");

  const installed = {
    claude: path.join(home, ".claude", "skills"),
    codex: path.join(home, ".codex", "skills", "monke-tools", "imported"),
    cursor: path.join(home, ".cursor", "skills", "monke-tools", "imported")
  };

  return {
    bin,
    checkout,
    codiffLog,
    guidance,
    installed,
    monkeHome,
    registry,
    runtime,
    sandbox,
    source,
    stdout: () => stdout
  };
}

export function writeSkill(source: string, slug: string, body: string) {
  write(
    source,
    `${slug}/SKILL.md`,
    `---\nname: ${slug}\ndescription: A course skill.\n---\n${body}`
  );
}

export function installer(fixture: ReturnType<typeof registryFixture>) {
  const upstream = path.join(fixture.sandbox, "installer-output");
  const script = path.join(fixture.sandbox, "install-course.sh");
  writeExecutable(
    script,
    `#!/bin/sh
set -eu
printf '%s\\n' "$PWD" >> ${shellQuote(path.join(fixture.sandbox, "installer-cwd"))}
rm -rf .claude/skills
mkdir -p .claude
cp -R ${shellQuote(upstream)} .claude/skills
[ ! -f ${shellQuote(path.join(fixture.sandbox, "fail-installer"))} ] || exit 42
`
  );

  return { command: `sh ${shellQuote(script)}`, upstream };
}

export function installGitImporter(fixture: ReturnType<typeof registryFixture>) {
  writeExecutable(
    path.join(fixture.bin, "npx"),
    `#!/bin/sh
set -eu
source="$4"
shift 4
cat <<'OUT'
Security Risk Assessments
git-skill Safe 0 alerts Low Risk
Details: https://skills.sh/owner/repo
Installation complete
OUT
mkdir -p .agents/skills
while [ "$1" = --skill ]; do
  if [ "$2" = '*' ]; then
    cp -R "$source/skills/"* .agents/skills/
  else
    cp -R "$source/skills/$2" .agents/skills/
  fi
  shift 2
done
`
  );
}

export function installNamedGitImporter(fixture: ReturnType<typeof registryFixture>) {
  writeExecutable(
    path.join(fixture.bin, "npx"),
    `#!/usr/bin/env bun
import { cpSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
const source = process.argv[5];
const selectors = [];
for (let index = 6; process.argv[index] === "--skill"; index += 2) selectors.push(process.argv[index + 1].toLowerCase());
let installed = 0;
for (const folder of readdirSync(path.join(source, "skills"))) {
  const directory = path.join(source, "skills", folder);
  const content = readFileSync(path.join(directory, "SKILL.md"), "utf8");
  const name = /^name: (.+)$/m.exec(content)[1];
  if (!selectors.includes("*") && !selectors.includes(name.toLowerCase())) continue;
  const slug = name.toLowerCase().replace(/[^a-z0-9._]+/g, "-").replace(/^[.\\-]+|[.\\-]+$/g, "").substring(0, 255) || "unnamed-skill";
  const destination = path.join(".agents", "skills", slug);
  mkdirSync(path.dirname(destination), { recursive: true });
  cpSync(directory, destination, { recursive: true });
  installed += 1;
}
if (installed === 0) throw new Error("No matching skills: " + selectors.join(", "));
`
  );
}

export async function namedPublisherTransition(options: {
  action: "update" | "readd";
  candidateName: string;
  initial: "own" | "reference" | "skill";
  selector: string;
}) {
  const { action, candidateName, initial, selector } = options;
  const fixture = registryFixture();
  installNamedGitImporter(fixture);

  const skill = (body: string, name = "Fancy Author") =>
    `---\nname: ${name}\ndescription: Author trigger.\n---\n${body}\n`;

  const declaredName = initial === "own" ? candidateName : "Fancy Author";

  const upstream = createRepo(path.join(fixture.sandbox, "named-import"), {
    "skills/author/SKILL.md": skill("Declared author.", declaredName)
  });

  const declaration = stringify({
    skills: [
      {
        commit: git(upstream, ["rev-parse", "HEAD"]),
        skills: [
          {
            kind: initial === "reference" ? "reference" : "skill",
            selector: declaredName,
            slug: "fancy-author"
          }
        ],
        source: upstream
      }
    ]
  });

  const publisher = createRepo(
    path.join(fixture.sandbox, "named-publisher"),
    initial === "own"
      ? { "skills/authors/SKILL.md": skill("Owned author.") }
      : { "monke.yml": declaration }
  );

  const source = `${publisher}#HEAD`;

  if (candidateName === "Unrelated") {
    write(publisher, "skills/existing/SKILL.md", skill("Retained sibling.", "Existing"));
    git(publisher, ["add", "."]);
    git(publisher, ["commit", "-m", "Publish a selected sibling"]);
  }

  await runCliAsync(
    [
      "skills",
      "add",
      source,
      "--skill",
      selector,
      ...(candidateName === "Unrelated" ? ["Existing"] : [])
    ],
    fixture.runtime
  );
  const acceptedRegistry = read(fixture.registry, "skills.lock.json");

  const acceptedGuidance =
    initial === "reference"
      ? read(fixture.registry, "skills/references/imported/fancy-author/MAIN.md")
      : read(fixture.installed.codex, "fancy-author/SKILL.md");

  if (initial === "own") {
    rmSync(path.join(publisher, "skills/authors"), { recursive: true });
    write(publisher, "monke.yml", declaration);
  } else {
    write(publisher, "monke.yml", "skills: []\n");
    write(publisher, "skills/new-folder/SKILL.md", skill("Owned replacement.", candidateName));
  }

  git(publisher, ["add", "-A"]);
  git(publisher, ["commit", "-m", "Move the selected author"]);
  const command = action === "update" ? ["skills", "update"] : ["skills", "add", source];

  return { acceptedGuidance, acceptedRegistry, command, fixture, publisher };
}
