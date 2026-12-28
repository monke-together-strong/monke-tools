#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import parse from "shell-quote/parse.js";
import { globSync } from "tinyglobby";
import { parse as parseYaml } from "yaml";
import * as z from "zod/mini";

import { isString } from "../internal.ts";

const patternSchema = z.array(z.string());
const workspace = z.object({ packages: z.optional(patternSchema) });

const manifestSchema = z.object({
  scripts: z.optional(z.record(z.string(), z.string())),
  workspaces: z.optional(z.union([patternSchema, workspace]))
});

type Manifest = z.infer<typeof manifestSchema>;

type Scripts = NonNullable<Manifest["scripts"]>;

function readManifest(file: string) {
  try {
    return manifestSchema.parse(JSON.parse(readFileSync(file, "utf-8")));
  } catch (cause) {
    throw new Error(`Cannot read ${file}. Check its JSON, scripts, and workspaces.`, { cause });
  }
}

function pnpmPatterns() {
  const pnpm = "pnpm-workspace.yaml";

  if (!existsSync(pnpm)) {
    return [];
  }

  try {
    return z.nullable(workspace).parse(parseYaml(readFileSync(pnpm, "utf-8")))?.packages ?? [];
  } catch (cause) {
    throw new Error(`Cannot read ${pnpm}. Check its YAML and packages list.`, { cause });
  }
}

function workspaceFiles({ workspaces }: Manifest) {
  const patterns = [
    ...(Array.isArray(workspaces) ? workspaces : (workspaces?.packages ?? [])),
    ...pnpmPatterns()
  ];

  return globSync(
    // Glob patterns separate folders with a slash on every platform.
    patterns.map((pattern) => path.posix.join(pattern, "package.json")),
    {
      expandDirectories: false,
      followSymbolicLinks: false,
      ignore: ["**/node_modules/**", "**/.git/**", "package.json"]
    }
  ).toSorted();
}

function* commandLines(script: string) {
  let line = "";
  let quote = "";

  for (let index = 0; index < script.length; index += 1) {
    const char = script.charAt(index);

    if (char === "\\" && quote !== "'") {
      index += 1;
      const next = script.charAt(index);

      if (next !== "\n") {
        line += char + next;
      }

      continue;
    }

    if (!quote && char === "\n") {
      yield line;
      line = "";
      continue;
    }

    if (!quote && (char === "'" || char === '"')) {
      quote = char;
    } else if (quote === char) {
      quote = "";
    }

    line += char;
  }

  yield line;
}

function* commands(script: string) {
  for (const line of commandLines(script)) {
    yield* lineCommands(line);
  }
}

function* lineCommands(line: string) {
  let words: string[] = [];
  const tokens = parse(line, (name) => `$${name}`).values();

  for (const token of tokens) {
    if (isString(token)) {
      words.push(token);
    } else if ("op" in token && token.op === "glob") {
      words.push(token.pattern);
    } else if (
      "op" in token &&
      ["<", ">", ">>", ">|", "<>", "<&", ">&", "&>", "&>>", "<<<"].includes(token.op)
    ) {
      if (words.length === 1 && /^\d+$/u.test(words[0] ?? "")) {
        words.pop();
      }

      tokens.next();
    } else if (
      words.length > 0 &&
      "op" in token &&
      ["&&", "||", ";", "|", "&", "|&", "(", ")"].includes(token.op)
    ) {
      yield words;
      words = [];
    }
  }

  if (words.length > 0) {
    yield words;
  }
}

const npxValueOptions = new Set([
  "-p",
  "--package",
  "-w",
  "--workspace",
  "-c",
  "--call",
  "--registry"
]);

const bunxValueOptions = new Set([
  "-p",
  "--package",
  "--cwd",
  "--env-file",
  "--minimum-release-age",
  "--registry",
  "--ca",
  "--cafile"
]);

const execValueOptions = new Set([
  "-p",
  "--package",
  "-C",
  "--dir",
  "-F",
  "--filter",
  "--registry"
]);

/** Launchers that always run an executable, with the options that take a value. */
const execLaunchers = new Map<string, ReadonlySet<string>>([
  ["bun x", bunxValueOptions],
  ["bunx", bunxValueOptions],
  ["npm exec", npxValueOptions],
  ["npx", npxValueOptions],
  ["pnpm dlx", execValueOptions],
  ["pnpm exec", execValueOptions],
  ["vp dlx", execValueOptions],
  ["vp exec", execValueOptions],
  ["yarn dlx", execValueOptions],
  ["yarn exec", execValueOptions]
]);

/** Launchers that prefer a package script over an executable with the same name. */
const scriptLaunchers = new Set(["bun run", "pnpm", "yarn", "yarn run"]);

/** Script launcher flags that do not change which package the call runs in. */
const scriptLauncherFlags = new Set(["--bun", "-b", "--silent"]);

const envValueOptions = new Set(["-u", "--unset", "-C", "--chdir"]);

const nodeValueOptions = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--test-concurrency",
  "--test-coverage-branches",
  "--test-coverage-exclude",
  "--test-coverage-functions",
  "--test-coverage-include",
  "--test-coverage-lines",
  "--test-global-setup",
  "--test-isolation",
  "--experimental-test-isolation",
  "--test-name-pattern",
  "--test-random-seed",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-rerun-failures",
  "--test-shard",
  "--test-skip-pattern",
  "--test-timeout",
  "--experimental-test-tag-filter"
]);

function skipOptions(words: string[], valueOptions: ReadonlySet<string>, stopAt?: string) {
  while (
    words[0]?.startsWith("-") &&
    words[0] !== "-" &&
    words[0] !== "--" &&
    words[0] !== stopAt
  ) {
    words.splice(0, valueOptions.has(words[0]) ? 2 : 1);
  }
}

function stripLaunchers(words: string[], scripts: Scripts) {
  while (
    words[0] &&
    (/^[a-zA-Z_][a-zA-Z_0-9]*=/u.test(words[0]) || ["env", "cross-env", "exec"].includes(words[0]))
  ) {
    if (words.shift() === "env") {
      skipOptions(words, envValueOptions);
    }
  }

  if (words[0] === "bun" && words[1] === "--bun") {
    words.splice(1, 1);
  }

  if (words[0] === "bun" && ["vp", "playwright", "vitest"].includes(words[1] ?? "")) {
    // `bun vitest` is short for `bun run vitest`.
    words.splice(1, 0, "run");
  }

  const launcher = [words.slice(0, 2).join(" "), words[0] ?? ""].find(
    (name) => execLaunchers.has(name) || scriptLaunchers.has(name)
  );

  if (launcher === undefined) {
    return;
  }

  words.splice(0, launcher.split(" ").length);
  const valueOptions = execLaunchers.get(launcher);

  if (valueOptions) {
    skipOptions(words, valueOptions);

    if (words[0] === "--") {
      words.shift();
    }

    if (words[0]) {
      words[0] = words[0].replace(/^(?<runner>vitest|playwright|node|bun)@[^/]+$/u, "$<runner>");
    }
  } else {
    while (scriptLauncherFlags.has(words[0] ?? "")) {
      words.shift();
    }

    if (Object.hasOwn(scripts, words[0] ?? "")) {
      // The package script wins, and its own definition is checked separately.
      words.length = 0;
    }
  }
}

function directRunner(words: string[], scripts: Scripts) {
  stripLaunchers(words, scripts);
  const command = path.basename(words.shift() ?? "");

  if (command === "vitest") {
    return "vitest";
  }

  if (command === "node") {
    skipOptions(words, nodeValueOptions, "--test");

    return words[0] === "--test" ? "node --test" : undefined;
  }

  if (command === "vp" || command === "bun" || command === "playwright") {
    if (words[0] === "-C" || words[0] === "--cwd") {
      words.splice(0, 2);
    }

    if (words.find((word) => !word.startsWith("-")) === "test") {
      return `${command} test`;
    }
  }

  return undefined;
}

function checkManifest(file: string, manifest: Manifest) {
  const scripts = manifest.scripts ?? {};

  for (const [name, script] of Object.entries(scripts)) {
    let position = 0;

    for (const words of commands(script)) {
      position += 1;
      const runner = directRunner(words, scripts);

      if (runner) {
        process.stderr.write(
          `${file}: scripts.${name} (command ${position}): wrap "${runner}" with mts-test-run --\n`
        );
        process.exitCode = 1;
      }
    }
  }
}

function main() {
  const args = process.argv.slice(2);

  if (args.length > 0) {
    const usage = [
      "Usage: mts-check-test-scripts",
      "",
      "Check package.json scripts from the workspace root for test commands missing mts-test-run.",
      "Exit status 1 means a wrapper is missing. Exit status 2 means the check could not complete.",
      "",
      "Options:",
      "  -h, --help   Show this help message",
      ""
    ].join("\n");

    if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
      process.stdout.write(usage);

      return;
    }

    throw new Error(`unexpected arguments.\n\n${usage.trim()}`);
  }

  const root = readManifest("package.json");
  checkManifest("package.json", root);

  for (const file of workspaceFiles(root)) {
    checkManifest(file, readManifest(file));
  }
}

try {
  main();
} catch (cause) {
  process.stderr.write(
    `mts-check-test-scripts: ${cause instanceof Error ? cause.message : String(cause)}\n`
  );
  process.exitCode = 2;
}
