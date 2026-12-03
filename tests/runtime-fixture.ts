import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { MonkeError } from "../src/errors.ts";
import { createRuntime } from "../src/runtime.ts";
import type { MultiSelectPrompt, Runtime, SelectPrompt } from "../src/types.ts";

let noOpDockerBinDir: string | undefined;

/**
 * Shared test PATH directory containing a no-op `docker` executable so tests do not depend on the
 * host Docker daemon state unless they supply their own `docker` stub or override `PATH`.
 */
export function getNoOpDockerBinDir(): string {
  if (noOpDockerBinDir !== undefined) {
    return noOpDockerBinDir;
  }

  const directory = mkdtempSync(path.join(tmpdir(), "monke-test-docker-noop-"));
  const dockerPath = path.join(directory, "docker");
  writeFileSync(dockerPath, "#!/bin/sh\nexit 0\n", "utf-8");
  chmodSync(dockerPath, 0o755);
  noOpDockerBinDir = directory;

  process.once("exit", () => {
    rmSync(directory, { force: true, recursive: true });
  });

  return directory;
}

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
  stdinText?: string;
  toolBuildIdentity?: string;
  toolInstallRoot?: string;
}

/** Wrap the real process runtime with scripted interaction and test overrides. */
export function createTestRuntime(options: TestRuntimeOptions = {}): Runtime {
  const hasExplicitPath = options.env !== undefined && Object.hasOwn(options.env, "PATH");

  const defaultEnv = hasExplicitPath
    ? options.env
    : {
        ...options.env,
        // oxlint-disable-next-line node/no-process-env -- Test runtimes inherit host PATH after the no-op docker stub.
        PATH: [getNoOpDockerBinDir(), process.env.PATH ?? ""].filter(Boolean).join(path.delimiter)
      };

  const runtime = createRuntime({
    cwd: options.cwd,
    env: defaultEnv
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
    toolBuildIdentity: options.toolBuildIdentity ?? runtime.toolBuildIdentity,
    toolInstallRoot: options.toolInstallRoot ?? runtime.toolInstallRoot,
    writeStderr: options.onStderr ?? runtime.writeStderr,
    writeStdout
  };
}
