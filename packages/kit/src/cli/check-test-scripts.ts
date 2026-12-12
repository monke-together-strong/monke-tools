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
    patterns.map((pattern) => path.join(pattern, "package.json")),
    {
      expandDirectories: false,
      followSymbolicLinks: false,
      ignore: ["**/node_modules/**", "**/.git/**", "package.json"]
    }
  ).toSorted();
}

function* commands(script: string) {
  let words: string[] = [];

  for (const token of parse(script, (name) => `$${name}`)) {
    if (isString(token)) {
      words.push(token);
    } else if ("op" in token && token.op === "glob") {
      words.push(token.pattern);
    } else if (
      words.length > 0 &&
      "op" in token &&
      ["&&", "||", ";", "|", "&", "|&", "(", ")"].includes(token.op)
    ) {
      yield words;
      words = [];
    }
  }

  yield words;
}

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

function stripLaunchers(words: string[]) {
  while (
    words[0] &&
    (/^[a-zA-Z_][a-zA-Z_0-9]*=/u.test(words[0]) ||
      ["env", "cross-env", "exec", "npx"].includes(words[0]))
  ) {
    words.shift();
  }

  if ((words[0] === "pnpm" || words[0] === "npm") && words[1] === "exec") {
    words.splice(0, words[2] === "--" ? 3 : 2);
  }

  const [launcher] = words;

  if (launcher === "bunx" || (launcher === "bun" && words[1] === "x")) {
    words.splice(0, launcher === "bunx" ? 1 : 2);
    skipOptions(words, bunxValueOptions);

    if (words[0] === "--") {
      words.shift();
    }
  }

  if (
    words[0] === "bun" &&
    words[1] === "--bun" &&
    ["vp", "playwright", "vitest"].includes(words[2] ?? "")
  ) {
    words.splice(0, 2);
  }
}

function directRunner(words: string[]) {
  stripLaunchers(words);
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
  for (const [name, script] of Object.entries(manifest.scripts ?? {})) {
    let position = 0;

    for (const words of commands(script)) {
      position += 1;
      const runner = directRunner(words);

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
