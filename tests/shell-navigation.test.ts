import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { getExpectedWorktreePath } from "../src/git.ts";
import { createRepo, makeTempDir, read, runMonke, write, writeExecutable } from "./helpers.ts";

type SupportedShell = "bash" | "zsh";

function isShellAvailable(shell: SupportedShell) {
  return spawnSync(shell, ["-c", "exit 0"], { stdio: "ignore" }).error === undefined;
}

function runInstalledAdapter(shell: SupportedShell, mtStatus: number, targetExists: boolean) {
  const sandbox = makeTempDir(`shell-adapter-${shell}-${mtStatus}-${targetExists}`);
  const targetPath = path.join(sandbox, targetExists ? "target" : "missing");
  const binaryPath = path.join(sandbox, "custom bin", "mt");
  const shellHome = path.join(sandbox, "home");
  const startupFile = path.join(shellHome, shell === "bash" ? ".bashrc" : ".zshrc");

  if (targetExists) {
    mkdirSync(targetPath);
  }

  writeExecutable(
    binaryPath,
    `#!/bin/sh
if [ "$1" != adapter-probe ]; then
  exec "$MONKE_TEST_BUN" "$MONKE_TEST_CLI" "$@"
fi
printf '%s' "$MONKE_TEST_TARGET" > "$MONKE_SHELL_DIR_DIRECTIVE"
exit ${mtStatus}
`
  );

  runMonke({
    args: ["shell", "install", "--binary", binaryPath],
    cwd: sandbox,
    extraEnv: { HOME: shellHome, SHELL: `/bin/${shell}`, ZDOTDIR: shellHome },
    monkeHome: path.join(sandbox, "monke-home")
  });

  const result = spawnSync(
    shell,
    [
      "-c",
      `. "$1"
monke adapter-probe 2>/dev/null
mt_status=$?
printf '%s\\n%s\\n' "$PWD" "$mt_status"
`,
      "shell-test",
      startupFile
    ],
    {
      cwd: sandbox,
      encoding: "utf-8",
      env: {
        HOME: shellHome,
        MONKE_TEST_BUN: process.execPath,
        MONKE_TEST_CLI: path.resolve(import.meta.dirname, "../src/index.ts"),
        MONKE_TEST_TARGET: targetPath,
        PATH: "/usr/bin:/bin",
        ZDOTDIR: shellHome
      }
    }
  );

  if (result.error !== undefined || result.stdout === null) {
    throw new Error(`Could not run ${shell}: ${String(result.error ?? "no output")}`);
  }

  const [reportedPath = "", reportedStatus = ""] = result.stdout.trim().split("\n");

  return {
    processStatus: result.status,
    reportedPath,
    reportedStatus,
    sandbox,
    targetPath
  };
}

describe("shell navigation", () => {
  it("writes an active shell directory directive on spawn", () => {
    const sandbox = makeTempDir("shell-spawn-active");
    const home = path.join(sandbox, "home");
    const directivePath = path.join(sandbox, "directive");
    writeFileSync(directivePath, "", "utf-8");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "apps: {}\n",
      "README.md": "hello\n"
    });

    const result = runMonke({
      args: ["spawn", "banana"],
      cwd: repoRoot,
      extraEnv: {
        MONKE_SHELL_DIR_DIRECTIVE: directivePath
      },
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "banana");
    expect(readFileSync(directivePath, "utf-8")).toBe(worktreeRoot);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      `Spawned or updated Session banana\nRequested shell switch to ${worktreeRoot}`
    );
  });

  it("distinguishes configured but inactive shell integration on spawn", () => {
    const sandbox = makeTempDir("shell-spawn-configured-inactive");
    const monkeHome = path.join(sandbox, "monke-home");
    const shellHome = path.join(sandbox, "shell-home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "monke.yml": "apps: {}\n",
      "README.md": "hello\n"
    });

    runMonke({
      args: ["shell", "install", "--binary", "/opt/mt"],
      cwd: repoRoot,
      extraEnv: {
        HOME: shellHome,
        SHELL: "/bin/zsh"
      },
      monkeHome
    });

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
      "Automatic switching was unavailable. In Bash or Zsh, restart your shell and run mt through the shell integration."
    );
  });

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

    runMonke({
      args: ["spawn", "banana"],
      cwd: repoRoot,
      extraEnv: { MONKE_SHELL_DIR_DIRECTIVE: directivePath },
      monkeHome: path.join(sandbox, "home")
    });

    const worktreeRoot = readFileSync(directivePath, "utf-8");
    expect(read(worktreeRoot, "bootstrap-directive")).toBe("");

    writeFileSync(directivePath, "", "utf-8");
    write(worktreeRoot, "bootstrap-directive", "waiting for materialize");
    runMonke({
      args: ["materialize"],
      cwd: worktreeRoot,
      extraEnv: { MONKE_SHELL_DIR_DIRECTIVE: directivePath },
      monkeHome: path.join(sandbox, "home")
    });

    expect(read(worktreeRoot, "bootstrap-directive")).toBe("");
    expect(readFileSync(directivePath, "utf-8")).toBe("");
  });

  describe.each(["bash", "zsh"] as const)("%s adapter", (shell) => {
    const available = isShellAvailable(shell);
    const availability = available ? "" : " (shell unavailable)";

    it.skipIf(!available)(
      `honors a directory request and preserves a nonzero mt status${availability}`,
      () => {
        const result = runInstalledAdapter(shell, 23, true);

        expect(result.processStatus).toBe(0);
        expect(result.reportedPath).toBe(result.targetPath);
        expect(result.reportedStatus).toBe("23");
      }
    );

    it.skipIf(!available)(
      `handles a failed directory request after mt status 0${availability}`,
      () => {
        const result = runInstalledAdapter(shell, 0, false);

        expect(result.processStatus).toBe(0);
        expect(result.reportedPath).toBe(result.sandbox);
        expect(result.reportedStatus).toBe("1");
      }
    );

    it.skipIf(!available)(
      `handles a failed directory request after mt status 23${availability}`,
      () => {
        const result = runInstalledAdapter(shell, 23, false);

        expect(result.processStatus).toBe(0);
        expect(result.reportedPath).toBe(result.sandbox);
        expect(result.reportedStatus).toBe("23");
      }
    );
  });

  it.each([
    ["bash", ".bashrc", ".zshrc"],
    ["zsh", ".zshrc", ".bashrc"]
  ] as const)(
    "reports and idempotently refreshes only the startup file for %s shell install",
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
      expect(first.startsWith(before)).toBeTruthy();
      write(shellHome, startupFile, first + after);
      const refreshed = install(stableBinary);
      expect(refreshed).not.toBe(first + after);
      expect(refreshed.startsWith(before)).toBeTruthy();
      expect(refreshed.endsWith(after)).toBeTruthy();
      expect(install(stableBinary)).toBe(refreshed);
      expect(existsSync(path.join(shellHome, otherStartupFile))).toBeFalsy();

      if (!isShellAvailable(shell)) {
        return;
      }

      writeExecutable(stableBinary, '#!/bin/sh\nexec "$MONKE_TEST_BUN" "$MONKE_TEST_CLI" "$@"\n');

      const result = spawnSync(
        shell,
        ["-c", '. "$1" && monke home', "shell-test", path.join(shellHome, startupFile)],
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
      expect(result.stdout).toBe(`${monkeHome}\n`);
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
    expect(existsSync(path.join(shellHome, ".zshrc"))).toBeFalsy();
    expect(result.stderr).toContain(
      "Automatic switching was unavailable. In Bash or Zsh, restart your shell"
    );
  });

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

    expect(existsSync(path.join(shellHome, ".bashrc"))).toBeFalsy();
    expect(existsSync(path.join(shellHome, ".zshrc"))).toBeFalsy();
    expect(result.stderr).toContain("Shell integration is not available for /usr/local/bin/fish");
    expect(result.stderr).toContain("No startup file was changed");
  });
});
