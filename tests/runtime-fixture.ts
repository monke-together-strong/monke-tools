import { equal, ok } from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MonkeError } from "../src/errors.ts";
import { createRuntime } from "../src/runtime.ts";
import type { ExecOptions, MultiSelectPrompt, Runtime, SelectPrompt } from "../src/types.ts";

/**
 * PATH directory with a no-op `docker` executable, so tests do not depend on the host Docker daemon
 * unless they supply their own `docker` stub or replace PATH.
 */
export const NO_OP_DOCKER_BIN_DIR = fileURLToPath(new URL("fixtures/docker-noop", import.meta.url));

/**
 * PATH directory with a no-op `t3` executable, so tests do not depend on a running T3 Code server
 * unless they supply their own `t3` stub or replace PATH.
 */
export const NO_OP_T3_BIN_DIR = fileURLToPath(new URL("fixtures/t3-noop", import.meta.url));

export interface TestRuntimeOptions {
  architecture?: string;
  cancelSelect?: boolean;
  cwd?: string;
  env?: Runtime["env"];
  multiSelectValues?: string[][];
  onMultiSelect?: (prompt: MultiSelectPrompt) => void;
  onSelect?: (prompt: SelectPrompt) => void;
  onStderr?: (text: string) => void;
  onStdout?: (text: string) => void;
  platform?: NodeJS.Platform;
  releaseDistribution?: Runtime["releaseDistribution"];
  selectValues?: string[];
  stderrIsTTY?: boolean;
  /** Defaults to true so prompts reach the scripted answers. */
  stdinIsTTY?: boolean;
  stdinText?: string;
  toolBuildIdentity?: string;
  toolInstallRoot?: string;
}

/** Wrap the real process runtime with scripted interaction and test overrides. */
export function createTestRuntime(options: TestRuntimeOptions = {}): Runtime {
  const runtime = createRuntime({
    cwd: options.cwd,
    env: {
      // Without these, a test that sets only HOME would write to the host's own agent directories.
      CLAUDE_CONFIG_DIR: undefined,
      CODEX_HOME: undefined,
      PATH: [NO_OP_DOCKER_BIN_DIR, NO_OP_T3_BIN_DIR, process.env.PATH ?? ""]
        .filter(Boolean)
        .join(path.delimiter),
      ...options.env
    }
  });

  const writeStdout = options.onStdout ?? runtime.writeStdout;
  const input = options.stdinText?.split(/\r?\n/u);
  const selectValues = options.selectValues === undefined ? undefined : [...options.selectValues];

  const multiSelectValues =
    options.multiSelectValues === undefined ? undefined : [...options.multiSelectValues];

  return {
    ...runtime,
    architecture: options.architecture ?? runtime.architecture,
    async multiSelect(prompt) {
      options.onMultiSelect?.(prompt);

      if (multiSelectValues === undefined) {
        return await runtime.multiSelect(prompt);
      }

      const selected = multiSelectValues.shift();

      if (selected === undefined) {
        throw new MonkeError("No scripted multi-select values remain");
      }

      for (const value of selected) {
        if (!prompt.options.some((option) => option.value === value)) {
          throw new MonkeError(`Unknown selection: ${value}`);
        }
      }

      if (prompt.required === true && selected.length === 0) {
        throw new MonkeError(`Select at least one option for ${prompt.message}`);
      }

      return selected;
    },
    platform: options.platform ?? runtime.platform,
    readLine(prompt) {
      writeStdout(prompt);

      return input === undefined ? runtime.readLine("") : (input.shift() ?? "");
    },
    releaseDistribution: options.releaseDistribution ?? runtime.releaseDistribution,
    async select(prompt) {
      options.onSelect?.(prompt);

      if (options.cancelSelect === true) {
        throw new MonkeError(`${prompt.message} cancelled`);
      }

      if (selectValues === undefined) {
        return await runtime.select(prompt);
      }

      const selected = selectValues.shift();

      if (selected === undefined) {
        throw new MonkeError("No scripted select values remain");
      }

      if (!prompt.options.some((option) => option.value === selected)) {
        throw new MonkeError(`Unknown selection: ${selected}`);
      }

      return selected;
    },
    stderrIsTTY: options.stderrIsTTY ?? runtime.stderrIsTTY,
    stdinIsTTY: options.stdinIsTTY ?? true,
    toolBuildIdentity: options.toolBuildIdentity ?? runtime.toolBuildIdentity,
    toolInstallRoot: options.toolInstallRoot ?? runtime.toolInstallRoot,
    writeStderr: options.onStderr ?? runtime.writeStderr,
    writeStdout
  };
}

/** Fail a Git command that could fetch or write to the repository during Cleanup inspection. */
export function assertReadOnlyGit(args: string[] = [], options: ExecOptions = {}) {
  equal(options.env?.GIT_NO_LAZY_FETCH, "1");
  equal(options.env?.GIT_OPTIONAL_LOCKS, "0");
  ok(args.includes("core.fsmonitor=false"));
  ok(!args.includes("fetch"));
  // Status can run a user's clean filter, which must see the usual environment.
  ok(!(args.includes("status") && options.skipGitLauncher));
}

/**
 * Call `before` ahead of each Git command, whether it runs synchronously or concurrently. A throw
 * fails that command.
 */
export function beforeEachGit(
  runtime: Runtime,
  before: (args: string[], cwd: string | undefined) => void
) {
  const { exec, execAsync } = runtime;

  runtime.exec = (command, args, options) => {
    if (command === "git") {
      before(args ?? [], options?.cwd);
    }

    return exec(command, args, options);
  };

  runtime.execAsync = async (command, args, options) => {
    if (command === "git") {
      before(args ?? [], options?.cwd);
    }

    return await execAsync(command, args, options);
  };
}
