import { createLogger } from "./logger.ts";
import { findExecutable } from "./runtime.ts";
import type { ExecResult, Runtime } from "./types.ts";

export function openCodexWorkspace(runtime: Runtime, targetPath: string) {
  const logger = createLogger(runtime);
  const url = formatCodexWorkspaceUrl(targetPath);
  const opener = process.platform === "darwin" ? "open" : "xdg-open";

  if (findExecutable(opener, runtime.env) === null) {
    logger.warning(
      `Could not open workspace in Codex: ${opener} was not found. Open ${targetPath} in Codex manually.`
    );

    return;
  }

  const result = runtime.exec(opener, [url], { allowFailure: true });

  if (result.exitCode !== 0 || result.timedOut === true) {
    logger.warning(
      `Could not open workspace in Codex: ${formatOpenFailure(result)}. Open ${targetPath} in Codex manually.`
    );

    return;
  }

  logger.success(`Requested Codex workspace launch: ${targetPath}`);
}

function formatCodexWorkspaceUrl(targetPath: string) {
  return `codex://threads/new?path=${encodeURIComponent(targetPath)}`;
}

function formatOpenFailure(result: ExecResult) {
  if (result.timedOut === true) {
    return "timed out";
  }

  return result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
}
