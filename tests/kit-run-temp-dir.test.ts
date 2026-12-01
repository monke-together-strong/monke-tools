import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import * as z from "zod";

import { spawnManagedProcess } from "../packages/kit/src/process.ts";
import { createTempDir } from "../packages/kit/src/temp.ts";
import {
  LeakedTestProcessesError,
  MONKE_TEST_RUN_DIR_ENV,
  MONKE_TEST_RUN_TOKEN_ENV,
  provisionRunTempDir,
  sweepAbandonedRunDirs
} from "../packages/kit/src/testing/run-temp-dir.ts";

const CLI_TS_PATH = path.resolve(import.meta.dirname, "../packages/kit/src/cli/test-run.ts");

const RUN_TEMP_DIR_MODULE_PATH = path.resolve(
  import.meta.dirname,
  "../packages/kit/src/testing/run-temp-dir.ts"
);

const NODE_EXECUTABLE = Bun.which("node");
const BUN_EXECUTABLE = process.execPath;

const CLI_RUNTIMES = [
  { cli: CLI_TS_PATH, label: "Bun", runtime: BUN_EXECUTABLE },
  ...(NODE_EXECUTABLE ? [{ cli: CLI_TS_PATH, label: "Node", runtime: NODE_EXECUTABLE }] : [])
];

const sunLenResultSchema = z.object({
  baseDir: z.string(),
  dir: z.string()
});

const bunSpawnObservedSchema = z.object({
  bunSpawnTmpdir: z.string(),
  runDir: z.string(),
  tmpdir: z.string()
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

async function waitForFileContent(filePath: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const text = readFileSync(filePath, "utf-8").trim();

      if (text.length > 0) {
        return text;
      }
    }

    await delay(25);
  }

  throw new Error(`Timed out waiting for non-empty file: ${filePath}`);
}

async function waitForPidExit(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }

    await delay(25);
  }

  return !isPidAlive(pid);
}

describe("@monke-together-strong/kit/testing/run-temp-dir", () => {
  it("provisions an isolated run dir, keeps nested calls non-owning, and restores env on cleanup", async () => {
    await using base = await createTempDir("kit-run-base");

    // Start with the run markers unset and TMPDIR set, so cleanup must delete the markers and restore
    // TMPDIR.
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv(MONKE_TEST_RUN_DIR_ENV, undefined);
    vi.stubEnv(MONKE_TEST_RUN_TOKEN_ENV, undefined);
    const originalTmpdir = process.env.TMPDIR;

    let provisionedDir = "";

    {
      await using outer = provisionRunTempDir({ baseDir: base.path, sweepAbandoned: false });
      provisionedDir = outer.dir;

      expect(outer.owned).toBeTruthy();
      expect(existsSync(outer.dir)).toBeTruthy();
      expect(existsSync(path.join(outer.dir, ".mts-owner.json"))).toBeTruthy();
      expect(process.env.TMPDIR).toBe(outer.dir);
      expect(process.env[MONKE_TEST_RUN_DIR_ENV]).toBe(outer.dir);
      expect(process.env[MONKE_TEST_RUN_TOKEN_ENV]).toBe(outer.token);

      // Spotlight opt-out marker exists only on macOS.
      expect(existsSync(path.join(base.path, ".metadata_never_index"))).toBe(
        process.platform === "darwin"
      );

      // Nested call without explicit baseDir inherits the outer run dir and becomes a no-op handle.
      await using nested = provisionRunTempDir();
      expect(nested.owned).toBeFalsy();
      expect(nested.dir).toBe(outer.dir);
      expect(nested.token).toBe(outer.token);

      const nestedCleanup = await nested.cleanup();
      expect(nestedCleanup).toStrictEqual({ leakedProcesses: [], removed: false });
      expect(existsSync(outer.dir)).toBeTruthy();
    }

    expect(existsSync(provisionedDir)).toBeFalsy();
    expect(process.env.TMPDIR).toBe(originalTmpdir);
    expect(process.env[MONKE_TEST_RUN_DIR_ENV]).toBeUndefined();
    expect(process.env[MONKE_TEST_RUN_TOKEN_ENV]).toBeUndefined();
  });

  it("sweeps abandoned dead-owner run dirs and reaps their survivors without touching active or initializing runs", async () => {
    await using base = await createTempDir("kit-sweep-base");

    // 1. Obtain a guaranteed-dead PID by spawning and awaiting a short-lived process.
    const deadOwner = spawnSync("/bin/sh", ["-c", "exit 0"]);
    const deadPid = deadOwner.pid;
    expect(deadPid).toBeGreaterThan(0);

    const abandonedToken = "deadbeefcafebabe";
    const abandonedDir = path.join(base.path, `${String(deadPid)}-deadbeef`);
    mkdirSync(abandonedDir, { recursive: true });
    writeFileSync(
      path.join(abandonedDir, ".mts-owner.json"),
      JSON.stringify({
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        pid: deadPid,
        startTime: "Mon Jan  1 00:00:00 2020",
        token: abandonedToken
      }),
      "utf-8"
    );

    // 2. Launch a lingering detached user-space process targeting the abandoned run dir (with a secret in env).
    const survivorPidFile = path.join(base.path, "survivor.pid");

    // oxlint-disable-next-line mts/no-raw-detached-spawn -- Deliberately spawn an orphaned process to test abandoned-run reaping.
    const survivor = spawn(
      BUN_EXECUTABLE,
      [
        "-e",
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(survivorPidFile)}, String(process.pid)); setInterval(() => {}, 60_000);`
      ],
      {
        detached: true,
        env: {
          ...process.env,
          [MONKE_TEST_RUN_DIR_ENV]: abandonedDir,
          [MONKE_TEST_RUN_TOKEN_ENV]: abandonedToken,
          SUPER_SECRET_API_KEY: "do-not-leak-this-secret",
          TMPDIR: abandonedDir
        },
        stdio: "ignore"
      }
    );

    survivor.unref();

    const survivorPid = Number(await waitForFileContent(survivorPidFile));
    expect(isPidAlive(survivorPid)).toBeTruthy();

    // 3. Create active runs owned by this process and by another live process, and a brand-new
    // uninitialized dir.
    await using liveRun = provisionRunTempDir({ baseDir: base.path, sweepAbandoned: false });
    const otherRunFile = path.join(base.path, "other-run.txt");

    await using otherRunner = spawnManagedProcess(
      BUN_EXECUTABLE,
      [
        "-e",
        `import { writeFileSync } from "node:fs";
import { provisionRunTempDir } from ${JSON.stringify(RUN_TEMP_DIR_MODULE_PATH)};
const run = provisionRunTempDir({ baseDir: ${JSON.stringify(base.path)}, sweepAbandoned: false });
writeFileSync(${JSON.stringify(otherRunFile)}, run.dir);
setInterval(() => {}, 60_000);`
      ],
      { stdio: "ignore" }
    );

    const otherRunDir = await waitForFileContent(otherRunFile);
    expect(isPidAlive(Number(otherRunner.pid))).toBeTruthy();
    const freshUninitializedDir = path.join(base.path, "999999-12345678");
    mkdirSync(freshUninitializedDir, { recursive: true });

    const sweep = await sweepAbandonedRunDirs(base.path, {
      excludeRunDir: liveRun.dir,
      gracefulTimeoutMs: 500
    });

    expect(sweep.removedDirs).toContain(abandonedDir);
    expect(sweep.reapedProcesses.some((proc) => proc.pid === survivorPid)).toBeTruthy();

    // Reported commands never carry the process environment, where secrets live.
    for (const proc of sweep.reapedProcesses) {
      expect(proc.command).not.toContain("do-not-leak-this-secret");
      expect(proc.command).not.toContain("SUPER_SECRET_API_KEY");
    }

    await expect(waitForPidExit(survivorPid, 3000)).resolves.toBeTruthy();
    expect(existsSync(abandonedDir)).toBeFalsy();
    expect(existsSync(liveRun.dir)).toBeTruthy();
    expect(existsSync(otherRunDir)).toBeTruthy();
    expect(existsSync(freshUninitializedDir)).toBeTruthy();
  });

  it("removes run dirs a dead sweeper had claimed and leaves a live sweeper's claims alone", async () => {
    await using base = await createTempDir("kit-sweep-claims");
    const deadPid = spawnSync("/bin/sh", ["-c", "exit 0"]).pid;

    const claimRunDir = (claimantPid: number): string => {
      const claimedDir = path.join(
        base.path,
        `.reaping-${String(deadPid)}-deadbeef-${String(claimantPid)}-0a1b2c3d`
      );

      mkdirSync(claimedDir, { recursive: true });
      writeFileSync(
        path.join(claimedDir, ".mts-owner.json"),
        JSON.stringify({
          createdAt: new Date(Date.now() - 60_000).toISOString(),
          pid: deadPid,
          startTime: "Mon Jan  1 00:00:00 2020",
          token: "deadbeefcafebabe"
        }),
        "utf-8"
      );

      return claimedDir;
    };

    const strandedClaim = claimRunDir(deadPid);
    const liveClaim = claimRunDir(process.pid);

    const sweep = await sweepAbandonedRunDirs(base.path, { gracefulTimeoutMs: 100 });

    expect(sweep.removedDirs).toStrictEqual([path.join(base.path, `${String(deadPid)}-deadbeef`)]);
    expect(existsSync(strandedClaim)).toBeFalsy();
    expect(existsSync(liveClaim)).toBeTruthy();
  });

  it("throws LeakedTestProcessesError after reaping when failOnLeakedProcesses is true", async () => {
    await using base = await createTempDir("kit-leak-error");

    const run = provisionRunTempDir({
      baseDir: base.path,
      failOnLeakedProcesses: true,
      gracefulTimeoutMs: 300,
      sweepAbandoned: false
    });

    const leakedPidFile = path.join(base.path, "leaked.pid");

    // oxlint-disable-next-line mts/no-raw-detached-spawn -- Deliberately spawn an unmanaged process to verify leak detection throws.
    const leaked = spawn(
      BUN_EXECUTABLE,
      [
        "-e",
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(leakedPidFile)}, String(process.pid)); setInterval(() => {}, 60_000);`
      ],
      {
        detached: true,
        env: { ...process.env, ...run.env },
        stdio: "ignore"
      }
    );

    leaked.unref();

    const leakedPid = Number(await waitForFileContent(leakedPidFile));
    expect(isPidAlive(leakedPid)).toBeTruthy();

    let caughtError: unknown;

    try {
      await run.cleanup();
    } catch (cause) {
      caughtError = cause;
    }

    expect(caughtError).toBeInstanceOf(LeakedTestProcessesError);
    await expect(waitForPidExit(leakedPid, 3000)).resolves.toBeTruthy();
    expect(existsSync(run.dir)).toBeFalsy();
  });

  it.skipIf(process.platform !== "darwin")(
    "falls back to a short base dir on macOS when XDG_CACHE_HOME would risk the 104-byte socket cap, leaving nothing in the long path",
    async () => {
      await using cacheRoot = await createTempDir("kit-long-cache");

      const longCacheHome = path.join(
        cacheRoot.path,
        "very-long-xdg-cache-home-directory-exceeding-darwin-sun-len-budget"
      );

      const result = spawnSync(
        BUN_EXECUTABLE,
        [
          "-e",
          `import { provisionRunTempDir } from ${JSON.stringify(RUN_TEMP_DIR_MODULE_PATH)};
await using run = provisionRunTempDir({ sweepAbandoned: false });
process.stdout.write(JSON.stringify({ baseDir: run.baseDir, dir: run.dir }));`
        ],
        {
          encoding: "utf-8",
          env: {
            ...process.env,
            [MONKE_TEST_RUN_DIR_ENV]: undefined,
            [MONKE_TEST_RUN_TOKEN_ENV]: undefined,
            XDG_CACHE_HOME: longCacheHome
          }
        }
      );

      expect(result.status).toBe(0);
      const parsed = sunLenResultSchema.parse(JSON.parse(result.stdout));
      expect(Buffer.byteLength(parsed.dir, "utf-8")).toBeLessThanOrEqual(63);
      expect(parsed.baseDir).toMatch(/^\/private\/tmp\/mts-tr-/u);
      expect(existsSync(parsed.dir)).toBeFalsy();
      expect(existsSync(path.join(longCacheHome, "mts-tr"))).toBeFalsy();
    }
  );

  it("mts-test-run propagates TMPDIR to native Bun.spawn (without explicit env) and removes the run dir", async () => {
    await using base = await createTempDir("kit-cli-bun-spawn");
    const markerFile = path.join(base.path, "observed.json");

    const result = spawnSync(
      BUN_EXECUTABLE,
      [
        CLI_TS_PATH,
        "--base-dir",
        base.path,
        "--",
        BUN_EXECUTABLE,
        "-e",
        `import { writeFileSync } from "node:fs";
const sub = Bun.spawnSync(["/bin/sh", "-c", "printf '%s' \\"$TMPDIR\\""]);
writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({
  bunSpawnTmpdir: sub.stdout.toString(),
  runDir: process.env.MONKE_TEST_RUN_DIR,
  tmpdir: process.env.TMPDIR
}));`
      ],
      {
        encoding: "utf-8",
        env: {
          ...process.env,
          [MONKE_TEST_RUN_DIR_ENV]: undefined,
          [MONKE_TEST_RUN_TOKEN_ENV]: undefined
        }
      }
    );

    expect(result.status).toBe(0);
    const observed = bunSpawnObservedSchema.parse(JSON.parse(readFileSync(markerFile, "utf-8")));

    expect(observed.runDir.startsWith(base.path)).toBeTruthy();
    expect(observed.tmpdir).toBe(observed.runDir);
    expect(observed.bunSpawnTmpdir).toBe(observed.runDir);
    expect(existsSync(observed.runDir)).toBeFalsy();
    expect(
      readdirSync(base.path).filter(
        (entry) => entry !== ".metadata_never_index" && entry !== "observed.json"
      )
    ).toStrictEqual([]);
  });

  it.each(CLI_RUNTIMES)(
    "mts-test-run reaps leaked detached children and exits 1 unless --allow-leaked-processes is set ($label)",
    async ({ cli, runtime }) => {
      await using base = await createTempDir("kit-cli-leak");
      const pidFile = path.join(base.path, "leaked.pid");

      const leakScript = `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const childCode = "require('node:fs').writeFileSync(" + JSON.stringify(${JSON.stringify(pidFile)}) + ", String(process.pid)); setInterval(() => {}, 60000);";
const c = spawn(process.execPath, ["-e", childCode], { detached: true, stdio: "ignore" });
c.unref();
const deadline = Date.now() + 3000;
while (!fs.existsSync(${JSON.stringify(pidFile)}) && Date.now() < deadline) {}
process.exit(0);`;

      const strictResult = spawnSync(
        runtime,
        [
          cli,
          "--base-dir",
          base.path,
          "--graceful-timeout-ms=300",
          "--",
          runtime,
          "-e",
          leakScript
        ],
        {
          encoding: "utf-8",
          env: {
            ...process.env,
            [MONKE_TEST_RUN_DIR_ENV]: undefined,
            [MONKE_TEST_RUN_TOKEN_ENV]: undefined,
            SECRET_CHECK_VALUE: "never-print-this"
          }
        }
      );

      const leakedPid = Number(readFileSync(pidFile, "utf-8").trim());
      expect(strictResult.status).toBe(1);
      expect(strictResult.stderr).toContain("reaped 1 leaked process");
      expect(strictResult.stderr).not.toContain("never-print-this");
      await expect(waitForPidExit(leakedPid, 3000)).resolves.toBeTruthy();

      const pidFileAllowed = path.join(base.path, "leaked-allowed.pid");
      const allowScript = leakScript.replaceAll(pidFile, pidFileAllowed);

      const allowResult = spawnSync(
        runtime,
        [
          cli,
          "--allow-leaked-processes",
          "--base-dir",
          base.path,
          "--graceful-timeout-ms=300",
          "--",
          runtime,
          "-e",
          allowScript
        ],
        {
          encoding: "utf-8",
          env: {
            ...process.env,
            [MONKE_TEST_RUN_DIR_ENV]: undefined,
            [MONKE_TEST_RUN_TOKEN_ENV]: undefined
          }
        }
      );

      const allowedLeakedPid = Number(readFileSync(pidFileAllowed, "utf-8").trim());
      expect(allowResult.status).toBe(0);
      expect(allowResult.stderr).toContain("reaped 1 leaked process");
      await expect(waitForPidExit(allowedLeakedPid, 3000)).resolves.toBeTruthy();
    }
  );

  it.each(CLI_RUNTIMES)(
    "mts-test-run reaps a leaked system binary whose environment ps cannot read ($label)",
    async ({ cli, runtime }) => {
      await using base = await createTempDir("kit-cli-system-leak");
      const pidFile = path.join(base.path, "sleep.pid");

      const result = spawnSync(
        runtime,
        [
          cli,
          "--base-dir",
          base.path,
          "--graceful-timeout-ms=300",
          "--",
          "/bin/sh",
          "-c",
          `sleep 300 >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}; exit 0`
        ],
        {
          encoding: "utf-8",
          env: {
            ...process.env,
            [MONKE_TEST_RUN_DIR_ENV]: undefined,
            [MONKE_TEST_RUN_TOKEN_ENV]: undefined
          }
        }
      );

      const sleepPid = Number(readFileSync(pidFile, "utf-8").trim());
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("reaped 1 leaked process");
      expect(result.stderr).toContain("sleep 300");
      await expect(waitForPidExit(sleepPid, 3000)).resolves.toBeTruthy();
    }
  );

  it.each(CLI_RUNTIMES)(
    "mts-test-run does not report an exited process that nothing collected ($label)",
    async ({ cli, runtime }) => {
      await using base = await createTempDir("kit-cli-zombie");

      // The helper forks a child that exits at once, then leaves the group without collecting it, so
      // the group holds only a zombie. `env -i` keeps the helper itself out of the run's environment scan.
      const helper = String.raw`my $pid = fork(); exit 0 if $pid == 0; POSIX::setpgid(0, 0); sleep 2;`;

      const result = spawnSync(
        runtime,
        [
          cli,
          "--base-dir",
          base.path,
          "--graceful-timeout-ms=300",
          "--",
          "/bin/sh",
          "-c",
          `env -i /usr/bin/perl -MPOSIX -e '${helper}' >/dev/null 2>&1 & sleep 0.3`
        ],
        {
          encoding: "utf-8",
          env: {
            ...process.env,
            [MONKE_TEST_RUN_DIR_ENV]: undefined,
            [MONKE_TEST_RUN_TOKEN_ENV]: undefined
          }
        }
      );

      expect(result.stderr).not.toContain("leaked process");
      expect(result.status).toBe(0);
    }
  );

  it.each(CLI_RUNTIMES)(
    "mts-test-run finishes its teardown when signalled after the command exits ($label)",
    async ({ cli, runtime }) => {
      await using base = await createTempDir("kit-cli-teardown-signal");
      const pidFile = path.join(base.path, "sleep.pid");

      await using wrapper = spawnManagedProcess(
        runtime,
        [
          cli,
          "--base-dir",
          base.path,
          "--graceful-timeout-ms=300",
          "--",
          "/bin/sh",
          "-c",
          `sleep 300 >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}; exit 0`
        ],
        {
          env: {
            ...process.env,
            [MONKE_TEST_RUN_DIR_ENV]: undefined,
            [MONKE_TEST_RUN_TOKEN_ENV]: undefined
          },
          stdio: "ignore"
        }
      );

      const sleepPid = Number(await waitForFileContent(pidFile));

      // The leaked sleep is outside the wrapper's own process group, so stop it if the wrapper fails to.
      onTestFinished(() => {
        if (isPidAlive(sleepPid)) {
          process.kill(sleepPid, "SIGKILL");
        }
      });

      // Let the command exit so the signal lands while the wrapper waits for the group to drain.
      await delay(150);
      process.kill(wrapper.pid ?? 0, "SIGTERM");
      await wrapper.exited;

      await expect(waitForPidExit(sleepPid, 3000)).resolves.toBeTruthy();
      expect(
        readdirSync(base.path).filter(
          (entry) => entry !== ".metadata_never_index" && entry !== "sleep.pid"
        )
      ).toStrictEqual([]);
    }
  );
});
