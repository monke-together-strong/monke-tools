import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { MonkeError } from "./errors.ts";
import { createLogger } from "./logger.ts";
import { findExecutable, getHomeDirectory } from "./runtime.ts";
import { shellQuote } from "./shell-quote.ts";
import type { Runtime } from "./types.ts";

const SHELL_DIRECTORY_DIRECTIVE_ENV = "MONKE_SHELL_DIR_DIRECTIVE";
const INTEGRATION_START = "# >>> monke-tools shell integration >>>";
const INTEGRATION_END = "# <<< monke-tools shell integration <<<";
const SUPPORTED_SHELLS = ["bash", "zsh"] as const;

type SupportedShell = (typeof SUPPORTED_SHELLS)[number];

export interface ShellInitOptions {
  binary?: string;
}

export interface ShellInstallOptions {
  binary?: string;
}

/** Request that an active shell adapter change directory after mt exits. */
export function requestShellDirectory(runtime: Runtime, targetPath: string) {
  return requestShellDirectoryWithFallback(runtime, targetPath, false);
}

/** Request a shell switch after removal or print the destination for a manual switch. */
export function requestShellDirectoryAfterRemoval(runtime: Runtime, targetPath: string) {
  return requestShellDirectoryWithFallback(runtime, targetPath, true);
}

function requestShellDirectoryWithFallback(
  runtime: Runtime,
  targetPath: string,
  removedCurrentWorktree: boolean
) {
  const logger = createLogger(runtime);

  if (writeDirectoryDirective(runtime, targetPath)) {
    logger.success(`Requested shell switch to ${targetPath}`);

    return true;
  }

  if (removedCurrentWorktree) {
    logger.warning(`Your shell is still in the removed worktree. Switch to ${targetPath}.`);
  } else {
    logger.info(`Switch to ${targetPath}`);
  }

  runtime.writeStdout(`${targetPath}\n`);

  if (isShellIntegrationConfigured(runtime)) {
    logger.hint(
      "Automatic switching was unavailable. In Bash or Zsh, restart your shell and run mt through the shell integration."
    );
  } else {
    logger.hint(
      "To enable automatic switching in Bash or Zsh, run mt shell install and restart your shell."
    );
  }

  return false;
}

export function runShellInit(runtime: Runtime, shellName: string, options: ShellInitOptions = {}) {
  const shell = requireSupportedShell(shellName);
  runtime.writeStdout(renderShellAdapter(shell, resolveAdapterBinary(runtime, options.binary)));
}

export function runShellInstall(runtime: Runtime, options: ShellInstallOptions = {}) {
  const home = getHomeDirectory(runtime);
  const binary = resolveAdapterBinary(runtime, options.binary);
  const shell = resolveCurrentShell(runtime);
  const logger = createLogger(runtime);

  if (shell === null) {
    const currentShell = runtime.env.SHELL || "the current shell";
    logger.warning(`Shell integration is not available for ${currentShell}`);
    logger.hint(
      `No startup file was changed. Add ${path.dirname(binary)} to PATH and switch to paths printed by mt manually.`
    );

    return;
  }

  const startupFile = getStartupFilePath(runtime, home, shell);
  installStartupBlock(startupFile, renderStartupBlock(shell, binary));
  logger.success(`Installed shell integration in ${startupFile}`);
  logger.hint("Restart your shell to activate the updated integration.");
}

function renderShellAdapter(shell: SupportedShell, binaryPath: string) {
  return `# monke-tools shell integration for ${shell}
mt() {
  local __monke_mt_cd_status
  local __monke_mt_directive
  local __monke_mt_status
  local __monke_mt_target

  __monke_mt_directive="$(mktemp "\${TMPDIR:-/tmp}/monke-tools-cd.XXXXXX")" || return
  ${SHELL_DIRECTORY_DIRECTIVE_ENV}="$__monke_mt_directive" ${shellQuote(binaryPath)} "$@"
  __monke_mt_status=$?

  if [ -s "$__monke_mt_directive" ]; then
    __monke_mt_target="$(cat "$__monke_mt_directive")"
    rm -f "$__monke_mt_directive"
    if [ -n "$__monke_mt_target" ]; then
      if cd -- "$__monke_mt_target"; then
        __monke_mt_cd_status=0
      else
        __monke_mt_cd_status=$?
      fi
      if [ "$__monke_mt_status" -eq 0 ] && [ "$__monke_mt_cd_status" -ne 0 ]; then
        return "$__monke_mt_cd_status"
      fi
    fi
  else
    rm -f "$__monke_mt_directive"
  fi

  return "$__monke_mt_status"
}

monke() {
  mt "$@"
}
`;
}

function writeDirectoryDirective(runtime: Runtime, targetPath: string) {
  const directivePath = runtime.env[SHELL_DIRECTORY_DIRECTIVE_ENV];

  if (!directivePath) {
    return false;
  }

  try {
    writeFileSync(directivePath, targetPath, "utf-8");

    return true;
  } catch {
    return false;
  }
}

function isShellIntegrationConfigured(runtime: Runtime) {
  const home = getHomeDirectory(runtime);
  const currentShell = resolveCurrentShell(runtime);

  const startupFiles =
    currentShell === null
      ? SUPPORTED_SHELLS.map((shell) => getStartupFilePath(runtime, home, shell))
      : [getStartupFilePath(runtime, home, currentShell)];

  return startupFiles.some((startupFile) => {
    if (!existsSync(startupFile)) {
      return false;
    }

    try {
      return readFileSync(startupFile, "utf-8").includes(INTEGRATION_START);
    } catch {
      return false;
    }
  });
}

function installStartupBlock(startupFile: string, block: string) {
  mkdirSync(path.dirname(startupFile), { recursive: true });
  const existing = existsSync(startupFile) ? readFileSync(startupFile, "utf-8") : "";
  const startIndex = existing.indexOf(INTEGRATION_START);
  const endIndex = existing.indexOf(INTEGRATION_END);
  let nextContents: string;

  if (startIndex !== -1 && endIndex > startIndex) {
    const afterEnd = endIndex + INTEGRATION_END.length;
    nextContents = `${existing.slice(0, startIndex)}${block}${existing.slice(afterEnd).replace(/^\n/u, "")}`;
  } else {
    const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
    nextContents = `${existing}${separator}${block}`;
  }

  writeFileSync(startupFile, nextContents, "utf-8");
}

function renderStartupBlock(shell: SupportedShell, binaryPath: string) {
  return `${INTEGRATION_START}
eval "$(${shellQuote(binaryPath)} shell init ${shell} --binary ${shellQuote(binaryPath)})"
${INTEGRATION_END}
`;
}

function resolveAdapterBinary(runtime: Runtime, binary: string | undefined) {
  const candidate = binary ?? runtime.env.MONKE_TOOLS_BINARY ?? findExecutable("mt", runtime.env);

  if (!candidate) {
    throw new MonkeError(
      "Cannot set up shell integration: mt was not found on PATH. Add mt to PATH or pass --binary <path>, then retry."
    );
  }

  return path.isAbsolute(candidate) ? candidate : path.resolve(runtime.cwd, candidate);
}

function resolveCurrentShell(runtime: Runtime) {
  const shell = path.basename(runtime.env.SHELL ?? "");

  return isSupportedShell(shell) ? shell : null;
}

function requireSupportedShell(shellName: string) {
  if (isSupportedShell(shellName)) {
    return shellName;
  }

  throw new MonkeError("Usage: mt shell init <bash|zsh>");
}

function isSupportedShell(shellName: string): shellName is SupportedShell {
  // SAFETY: Widening the tuple accepts any search string while membership still checks the supported literals.
  return (SUPPORTED_SHELLS as readonly string[]).includes(shellName);
}

function getStartupFilePath(runtime: Runtime, home: string, shell: SupportedShell) {
  const startupRoot =
    shell === "zsh" && runtime.env.ZDOTDIR ? path.resolve(runtime.cwd, runtime.env.ZDOTDIR) : home;

  return path.join(startupRoot, shell === "zsh" ? ".zshrc" : ".bashrc");
}
