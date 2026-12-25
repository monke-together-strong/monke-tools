import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { getExpectedWorktreePath } from "../src/git.ts";
import {
  createRepo,
  makeTempDir,
  read,
  runMonke,
  runMonkeCapturingFailure,
  write,
  writeExecutable
} from "./helpers.ts";

type SupportedShell = "bash" | "zsh";

function isShellAvailable(shell: SupportedShell) {
  return spawnSync(shell, ["-c", "exit 0"], { stdio: "ignore" }).error === undefined;
}

describe("shell navigation", () => {
  it("treats unreadable shell startup files as inactive integration on spawn", () => {
    const sandbox = makeTempDir("shell-spawn-unreadable-startup");
    const monkeHome = path.join(sandbox, "monke-home");
    const shellHome = path.join(sandbox, "shell-home");
    const startupFile = path.join(shellHome, ".zshrc");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "apps: {}\n",
      "README.md": "hello\n"
    });

    mkdirSync(shellHome, { recursive: true });
    writeFileSync(startupFile, "# >>> monke-tools shell integration >>>\n", "utf-8");
    chmodSync(startupFile, 0o000);

    try {
      const result = runMonke({
        args: ["spawn", "banana"],
        cwd: repoRoot,
        extraEnv: {
          HOME: shellHome,
          SHELL: "/bin/zsh"
        },
        monkeHome
      });

      const worktreeRoot = getExpectedWorktreePath(monkeHome, repoRoot, "banana");
      expect(result.stdout).toBe(`${worktreeRoot}\n`);
      expect(result.stderr).toContain(`Switch to ${worktreeRoot}`);
      expect(result.stderr).toContain(
        "To enable automatic switching in Bash or Zsh, run mt shell install and restart your shell."
      );
    } finally {
      chmodSync(startupFile, 0o600);
    }
  });

  it("keeps the active shell directory directive out of the bootstrap environment", () => {
    const sandbox = makeTempDir("shell-directive-child-env");
    const directivePath = path.join(sandbox, "directive");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": `apps: {}
bootstrapCommand: |
  printf '%s' "\${MONKE_SHELL_DIR_DIRECTIVE:-}" > bootstrap-directive
`
    });

    const monkeHome = path.join(sandbox, "home");

    const result = runMonke({
      args: ["spawn", "banana"],
      cwd: repoRoot,
      extraEnv: { MONKE_SHELL_DIR_DIRECTIVE: directivePath },
      monkeHome
    });

    const worktreeRoot = getExpectedWorktreePath(monkeHome, repoRoot, "banana");
    expect(readFileSync(directivePath, "utf-8")).toBe(worktreeRoot);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      `Spawned or updated Session banana\nRequested shell switch to ${worktreeRoot}`
    );
    expect(read(worktreeRoot, "bootstrap-directive")).toBe("");

    writeFileSync(directivePath, "", "utf-8");
    write(worktreeRoot, "bootstrap-directive", "waiting for materialize");
    runMonke({
      args: ["materialize"],
      cwd: worktreeRoot,
      extraEnv: { MONKE_SHELL_DIR_DIRECTIVE: directivePath },
      monkeHome
    });

    expect(read(worktreeRoot, "bootstrap-directive")).toBe("");
    expect(readFileSync(directivePath, "utf-8")).toBe("");
  });

  it.each([
    ["bash", ".bashrc", ".zshrc"],
    ["zsh", ".zshrc", ".bashrc"]
  ] as const)(
    "refreshes only the %s startup file and preserves mt status across directory switches",
    (shell, startupFile, otherStartupFile) => {
      const sandbox = makeTempDir(`shell-install-${shell}`);
      const monkeHome = path.join(sandbox, "monke-home");
      const shellHome = path.join(sandbox, "shell-home");
      const stableBinary = path.join(shellHome, "custom bin", "mt");
      const oldBinary = path.join(shellHome, "old-mt");
      const before = "# user settings before Monke\n";
      const after = "# user settings after Monke\n";
      write(shellHome, startupFile, before);

      function install(binary: string) {
        const result = runMonke({
          args: ["shell", "install", "--binary", binary],
          cwd: sandbox,
          extraEnv: { HOME: shellHome, SHELL: `/bin/${shell}` },
          monkeHome
        });

        expect(result.stderr).toContain(
          `Installed shell integration in ${path.join(shellHome, startupFile)}`
        );
        expect(result.stderr).toContain("Restart your shell");

        return read(shellHome, startupFile);
      }

      const first = install(oldBinary);
      expect(first.startsWith(before)).toBe(true);
      write(shellHome, startupFile, first + after);
      const refreshed = install(stableBinary);
      expect(refreshed).not.toBe(first + after);
      expect(refreshed.startsWith(before)).toBe(true);
      expect(refreshed.endsWith(after)).toBe(true);
      expect(install(stableBinary)).toBe(refreshed);
      expect(existsSync(path.join(shellHome, otherStartupFile))).toBe(false);

      if (!isShellAvailable(shell)) {
        return;
      }

      const target = path.join(shellHome, "target");
      mkdirSync(target);
      writeExecutable(
        stableBinary,
        `#!/bin/sh
if [ "$1" = adapter-probe ]; then
  printf '%s' "$2" > "$MONKE_SHELL_DIR_DIRECTIVE"
  exit "$3"
fi
exec "$MONKE_TEST_BUN" "$MONKE_TEST_CLI" "$@"
`
      );

      const result = spawnSync(
        shell,
        [
          "-c",
          `. "$1" && monke home || exit 1
monke adapter-probe "$2" 23
printf '%s %s\\n' "$?" "$PWD"
monke adapter-probe "$2/missing" 0 2>/dev/null
printf '%s %s\\n' "$?" "$PWD"
monke adapter-probe "$2/missing" 23 2>/dev/null
printf '%s %s\\n' "$?" "$PWD"`,
          "shell-test",
          path.join(shellHome, startupFile),
          target
        ],
        {
          cwd: shellHome,
          encoding: "utf-8",
          env: {
            HOME: shellHome,
            MONKE_HOME: monkeHome,
            MONKE_TEST_BUN: process.execPath,
            MONKE_TEST_CLI: path.resolve(import.meta.dirname, "../src/index.ts"),
            PATH: "/usr/bin:/bin",
            ZDOTDIR: shellHome
          }
        }
      );

      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(`${monkeHome}\n23 ${target}\n1 ${target}\n23 ${target}\n`);
    }
  );

  it("honors relative ZDOTDIR for zsh install and configured-state detection", () => {
    const sandbox = makeTempDir("shell-install-zdotdir");
    const monkeHome = path.join(sandbox, "monke-home");
    const shellHome = path.join(sandbox, "shell-home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "apps: {}\n",
      "README.md": "hello\n"
    });

    const startupFile = path.join(repoRoot, "config", "zsh", ".zshrc");

    const shellEnvironment = {
      HOME: shellHome,
      SHELL: "/bin/zsh",
      ZDOTDIR: "config/zsh"
    };

    runMonke({
      args: ["shell", "install", "--binary", "/opt/mt"],
      cwd: repoRoot,
      extraEnv: shellEnvironment,
      monkeHome
    });

    const result = runMonke({
      args: ["spawn", "banana"],
      cwd: repoRoot,
      extraEnv: shellEnvironment,
      monkeHome
    });

    expect(readFileSync(startupFile, "utf-8")).toContain("monke-tools shell integration");
    expect(existsSync(path.join(shellHome, ".zshrc"))).toBe(false);
    const worktreeRoot = getExpectedWorktreePath(monkeHome, repoRoot, "banana");
    expect(result.stdout).toBe(`${worktreeRoot}\n`);
    expect(result.stderr).toContain(`Switch to ${worktreeRoot}`);
    expect(result.stderr).toContain(
      "Automatic switching was unavailable. In Bash or Zsh, restart your shell and run mt through the shell integration."
    );
  });

  it.each([["install"], ["init", "bash"]])(
    "requires --binary for shell %s when mt is not on PATH",
    (...shellArgs) => {
      const sandbox = makeTempDir("shell-without-mt");
      const shellHome = path.join(sandbox, "shell-home");
      const emptyPath = path.join(sandbox, "empty-path");
      const startupContents = "# user settings\n";
      mkdirSync(emptyPath);
      write(shellHome, ".bashrc", startupContents);

      const result = runMonkeCapturingFailure({
        args: ["shell", ...shellArgs],
        cwd: sandbox,
        extraEnv: {
          HOME: shellHome,
          MONKE_TOOLS_BINARY: undefined,
          PATH: emptyPath,
          SHELL: "/bin/bash"
        },
        monkeHome: path.join(sandbox, "monke-home")
      });

      expect(read(shellHome, ".bashrc")).toBe(startupContents);
      expect(result.stdout).toBe("");
      expect(result.error?.message).toContain("mt was not found on PATH");
      expect(result.error?.message).toContain("--binary");
    }
  );

  it("leaves startup files untouched on shell install for an unsupported current shell", () => {
    const sandbox = makeTempDir("shell-install-unsupported");
    const shellHome = path.join(sandbox, "shell-home");

    const result = runMonke({
      args: ["shell", "install", "--binary", "/opt/mt"],
      cwd: sandbox,
      extraEnv: {
        HOME: shellHome,
        SHELL: "/usr/local/bin/fish"
      },
      monkeHome: path.join(sandbox, "monke-home")
    });

    expect(existsSync(path.join(shellHome, ".bashrc"))).toBe(false);
    expect(existsSync(path.join(shellHome, ".zshrc"))).toBe(false);
    expect(result.stderr).toContain("Shell integration is not available for /usr/local/bin/fish");
    expect(result.stderr).toContain("No startup file was changed");
  });
});
