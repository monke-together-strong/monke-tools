import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  renameSync,
  statSync,
  symlinkSync
} from "node:fs";
import path from "node:path";

import { MonkeError } from "../src/errors.ts";
import { createRuntime } from "../src/runtime.ts";
import type { ExecOptions, Runtime } from "../src/types.ts";

export const SKILLS_CLI_VERSION = "1.7.0";

export function skillsCliCommand(runtime: Runtime) {
  return runtime.platform === "win32" ? "npx.cmd" : "npx";
}

export function buildSkillsInstallArgs(options: { selectors: readonly string[]; source: string }) {
  return [
    "--yes",
    `skills@${SKILLS_CLI_VERSION}`,
    "add",
    options.source,

    ...options.selectors.flatMap((skill) => ["--skill", skill]),
    "--agent",
    "universal",
    "--copy",
    "--yes"
  ];
}

/** Lists Skill slugs staged by the upstream CLI under `.agents/skills`. */
export function listStagedSkillSlugs(stagingDirectory: string) {
  const stagedSkillsRoot = path.join(stagingDirectory, ".agents", "skills");

  if (!existsSync(stagedSkillsRoot)) {
    throw new MonkeError(
      `The importer did not create ${stagedSkillsRoot}. Check the Skill source and selection.`
    );
  }

  const stagedSkillNames = readdirSync(stagedSkillsRoot)
    .filter((entry) => {
      const entryPath = path.join(stagedSkillsRoot, entry);

      return statSync(entryPath).isDirectory();
    })
    .toSorted();

  if (stagedSkillNames.length === 0) {
    throw new MonkeError(
      `No Skills were imported into ${stagedSkillsRoot}. Check the Skill source and selection.`
    );
  }

  return stagedSkillNames;
}

// npm can re-extract a cold npx installation while another process is running it.
// Share downloaded tarballs, but publish the pinned CLI tree only after a real add succeeds.
function prepareSkillsCache(runtime: Runtime, cwd: string, cleanup: DisposableStack) {
  const npm = runtime.platform === "win32" ? "npm.cmd" : "npm";
  const configuredCache = runtime.env.npm_config_cache;

  const cache =
    configuredCache && path.isAbsolute(configuredCache) && !runtime.env.NPM_CONFIG_CACHE
      ? configuredCache
      : runtime.exec(npm, ["config", "get", "cache", "--workspaces=false"], { cwd }).stdout.trim();

  const root = path.join(cache, "_monke-skills");
  const ready = path.join(root, SKILLS_CLI_VERSION);

  mkdirSync(root, { recursive: true });
  const directory = cleanup.use(mkdtempDisposableSync(path.join(root, "run-"))).path;
  const extraction = path.join(directory, "_npx");

  for (const name of ["_cacache", "_logs"]) {
    const shared = path.join(cache, name);
    mkdirSync(shared, { recursive: true });
    symlinkSync(shared, path.join(directory, name), "junction");
  }

  if (existsSync(ready)) {
    symlinkSync(ready, extraction, "junction");

    return { path: directory };
  }

  return {
    path: directory,
    publish() {
      // A local or global executable can satisfy npx without filling its cache.
      if (existsSync(extraction)) {
        try {
          renameSync(extraction, ready);
        } catch (cause) {
          if (!existsSync(ready)) {
            throw cause;
          }
        }
      }
    }
  };
}

export function runSkillsCaptured(args: string[], cwd: string) {
  const runtime = createRuntime({ cwd });
  using cleanup = new DisposableStack();
  const cache = prepareSkillsCache(runtime, cwd, cleanup);

  const result = runtime.exec(skillsCliCommand(runtime), args, {
    env: { NPM_CONFIG_CACHE: undefined, npm_config_cache: cache.path }
  });

  cache.publish?.();

  return result;
}

export async function runSkillsCapturedAsync(
  runtime: Runtime,
  args: string[],
  options: ExecOptions & { cwd: string }
) {
  using cleanup = new DisposableStack();
  const cache = prepareSkillsCache(runtime, options.cwd, cleanup);

  const result = await runtime.execAsync(skillsCliCommand(runtime), args, {
    ...options,
    env: { ...options.env, NPM_CONFIG_CACHE: undefined, npm_config_cache: cache.path }
  });

  if (result.exitCode === 0) {
    cache.publish?.();
  }

  return result;
}
