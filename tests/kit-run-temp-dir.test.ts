import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import * as z from "zod";

import { spawnManagedProcess } from "../packages/kit/src/process.ts";
import { createTempDir } from "../packages/kit/src/temp.ts";
import {
  MONKE_TEST_RUN_DIR_ENV,
  provisionRunTempDir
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
  dir: z.string()
});

const ownedRunReportSchema = z.object({
  dir: z.string(),
  survivorPid: z.number()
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

async function waitForRemoval(targetPath: string, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (!existsSync(targetPath)) {
      return true;
    }

    await delay(25);
  }

  return !existsSync(targetPath);
}

/** Environment with `MONKE_TEST_RUN_DIR` cleared so a child does not adopt the outer test run. */
function outsideAnyRun(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, [MONKE_TEST_RUN_DIR_ENV]: undefined, ...extra };
}

const IDLE_SCRIPT = "setInterval(() => {}, 60_000);";

// The reaper waits for its owner to exit, then starts a runtime to do the cleanup.
const REAPER_TEST_TIMEOUT_MS = 20_000;

describe("@monke-together-strong/kit/testing/run-temp-dir", () => {
  it("provisions an isolated run dir, adopts it in nested calls, and restores env on cleanup", async () => {
    await using base = await createTempDir("kit-run-base");

    // Start with the run marker unset and TMPDIR set, so cleanup must delete the marker and restore
    // TMPDIR.
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv(MONKE_TEST_RUN_DIR_ENV, undefined);
    const originalTmpdir = process.env.TMPDIR;

    let provisionedDir: string;

    {
      await using outer = provisionRunTempDir({ baseDir: base.path });
      provisionedDir = outer.dir;

      expect(outer.owned).toBeTruthy();
      expect(existsSync(outer.dir)).toBeTruthy();
      expect(process.env.TMPDIR).toBe(outer.dir);
      expect(process.env[MONKE_TEST_RUN_DIR_ENV]).toBe(outer.dir);

      // Spotlight opt-out marker exists only on macOS.
      expect(existsSync(path.join(base.path, ".metadata_never_index"))).toBe(
        process.platform === "darwin"
      );

      // A nested call without an explicit baseDir adopts the outer run and owns nothing.
      await using nested = provisionRunTempDir();
      expect(nested.owned).toBeFalsy();
      expect(nested.dir).toBe(outer.dir);

      await expect(nested.cleanup()).resolves.toStrictEqual({
        leakedProcesses: [],
        removed: false
      });
      expect(existsSync(outer.dir)).toBeTruthy();
    }

    expect(existsSync(provisionedDir)).toBeFalsy();
    expect(process.env.TMPDIR).toBe(originalTmpdir);
    expect(process.env[MONKE_TEST_RUN_DIR_ENV]).toBeUndefined();
  });

  it("stops a leftover process on cleanup and reports it without its environment", async () => {
    await using base = await createTempDir("kit-leak-report");
    await using run = provisionRunTempDir({ baseDir: base.path, gracefulTimeoutMs: 300 });
    const leakedPidFile = path.join(base.path, "leaked.pid");

    // oxlint-disable-next-line mts/no-raw-detached-spawn -- Deliberately spawn an unmanaged process for cleanup to find.
    const leaked = spawn(
      BUN_EXECUTABLE,
      [
        "-e",
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(leakedPidFile)}, String(process.pid)); ${IDLE_SCRIPT}`
      ],
      {
        detached: true,
        env: { ...process.env, SUPER_SECRET_API_KEY: "do-not-leak-this-secret" },
        stdio: "ignore"
      }
    );

    leaked.unref();

    const leakedPid = Number(await waitForFileContent(leakedPidFile));

    onTestFinished(() => {
      if (isPidAlive(leakedPid)) {
        process.kill(leakedPid, "SIGKILL");
      }
    });

    const result = await run.cleanup();

    expect(result.removed).toBeTruthy();
    expect(result.leakedProcesses.map((proc) => proc.pid)).toStrictEqual([leakedPid]);

    // Reported commands never carry the process environment, where secrets live.
    expect(result.leakedProcesses[0]?.command).toContain("leaked.pid");
    expect(result.leakedProcesses[0]?.command).not.toContain("SUPER_SECRET_API_KEY");
    expect(result.leakedProcesses[0]?.command).not.toContain("do-not-leak-this-secret");

    await expect(waitForPidExit(leakedPid, 3000)).resolves.toBeTruthy();
    expect(existsSync(run.dir)).toBeFalsy();
  });

  it("does not count another run's reaper among its leftover processes", async () => {
    await using base = await createTempDir("kit-two-runs");

    // The runs end out of order here, so restore the environment afterwards.
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv(MONKE_TEST_RUN_DIR_ENV, process.env[MONKE_TEST_RUN_DIR_ENV]);
    vi.stubEnv("TMPDIR", process.env.TMPDIR);

    await using first = provisionRunTempDir({ baseDir: base.path, gracefulTimeoutMs: 300 });
    await using second = provisionRunTempDir({ baseDir: base.path, gracefulTimeoutMs: 300 });

    await expect(first.cleanup()).resolves.toStrictEqual({ leakedProcesses: [], removed: true });
    expect(existsSync(second.dir)).toBeTruthy();
  });

  it.each(CLI_RUNTIMES)(
    "cleans up an owned run when its owner is killed ($label)",
    async ({ runtime }) => {
      await using base = await createTempDir("kit-owner-killed");
      const reportFile = path.join(base.path, "report.json");
      const ownerScript = path.join(base.path, "owner.mjs");

      writeFileSync(
        ownerScript,
        `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { provisionRunTempDir } from ${JSON.stringify(RUN_TEMP_DIR_MODULE_PATH)};

const run = provisionRunTempDir({ baseDir: ${JSON.stringify(base.path)}, gracefulTimeoutMs: 300 });
const survivor = spawn(process.execPath, ["-e", ${JSON.stringify(IDLE_SCRIPT)}], { detached: true, stdio: "ignore" });
survivor.unref();
writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({ dir: run.dir, survivorPid: survivor.pid }));
${IDLE_SCRIPT}
`,
        "utf-8"
      );

      await using owner = spawnManagedProcess(runtime, [ownerScript], {
        env: outsideAnyRun(),
        stdio: "ignore"
      });

      const report = ownedRunReportSchema.parse(JSON.parse(await waitForFileContent(reportFile)));

      onTestFinished(() => {
        if (isPidAlive(report.survivorPid)) {
          process.kill(report.survivorPid, "SIGKILL");
        }
      });

      expect(existsSync(report.dir)).toBeTruthy();
      process.kill(owner.pid ?? 0, "SIGKILL");

      await expect(waitForPidExit(report.survivorPid, 8000)).resolves.toBeTruthy();
      await expect(waitForRemoval(report.dir)).resolves.toBeTruthy();
    },
    REAPER_TEST_TIMEOUT_MS
  );

  it.each(CLI_RUNTIMES)(
    "lets an owner that never calls cleanup exit on its own, then removes its run dir ($label)",
    async ({ runtime }) => {
      await using base = await createTempDir("kit-owner-exits");

      const result = spawnSync(
        runtime,
        [
          "-e",
          `import { provisionRunTempDir } from ${JSON.stringify(RUN_TEMP_DIR_MODULE_PATH)};
process.stdout.write(provisionRunTempDir({ baseDir: ${JSON.stringify(base.path)} }).dir);`
        ],
        { encoding: "utf-8", env: outsideAnyRun(), timeout: 10_000 }
      );

      expect(result.status).toBe(0);
      expect(result.stdout.startsWith(base.path)).toBeTruthy();
      await expect(waitForRemoval(result.stdout)).resolves.toBeTruthy();
    },
    REAPER_TEST_TIMEOUT_MS
  );

  it("mts-test-run cleans up runs whose owner is gone and leaves live runs alone", async () => {
    await using base = await createTempDir("kit-sweep-base");
    const deadPid = spawnSync("/bin/sh", ["-c", "exit 0"]).pid;
    const abandonedDir = path.join(base.path, `${String(deadPid)}-deadbeef`);
    const liveDir = path.join(base.path, `${String(process.pid)}-0a1b2c3d`);
    const unrelatedDir = path.join(base.path, "not-a-run");
    mkdirSync(abandonedDir);
    mkdirSync(liveDir);
    mkdirSync(unrelatedDir);

    const survivorPidFile = path.join(base.path, "survivor.pid");

    // oxlint-disable-next-line mts/no-raw-detached-spawn -- Deliberately spawn an orphan of the abandoned run for the sweep to find.
    const survivor = spawn(
      BUN_EXECUTABLE,
      [
        "-e",
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(survivorPidFile)}, String(process.pid)); ${IDLE_SCRIPT}`
      ],
      {
        detached: true,
        env: outsideAnyRun({ [MONKE_TEST_RUN_DIR_ENV]: abandonedDir, TMPDIR: abandonedDir }),
        stdio: "ignore"
      }
    );

    survivor.unref();

    const survivorPid = Number(await waitForFileContent(survivorPidFile));

    onTestFinished(() => {
      if (isPidAlive(survivorPid)) {
        process.kill(survivorPid, "SIGKILL");
      }
    });

    const result = spawnSync(
      BUN_EXECUTABLE,
      [
        CLI_TS_PATH,
        "--base-dir",
        base.path,
        "--graceful-timeout-ms=300",
        "--",
        "/bin/sh",
        "-c",
        "exit 0"
      ],
      { encoding: "utf-8", env: outsideAnyRun() }
    );

    // The orphan belongs to the abandoned run, so it is not a leak of this one.
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    await expect(waitForPidExit(survivorPid, 3000)).resolves.toBeTruthy();
    expect(existsSync(abandonedDir)).toBeFalsy();
    expect(existsSync(liveDir)).toBeTruthy();
    expect(existsSync(unrelatedDir)).toBeTruthy();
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
await using run = provisionRunTempDir();
process.stdout.write(JSON.stringify({ dir: run.dir }));`
        ],
        {
          encoding: "utf-8",
          env: {
            ...process.env,
            [MONKE_TEST_RUN_DIR_ENV]: undefined,
            XDG_CACHE_HOME: longCacheHome
          }
        }
      );

      expect(result.status).toBe(0);
      const parsed = sunLenResultSchema.parse(JSON.parse(result.stdout));
      expect(Buffer.byteLength(parsed.dir, "utf-8")).toBeLessThanOrEqual(63);
      expect(parsed.dir).toMatch(/^\/private\/tmp\/mts-tr-/u);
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
          [MONKE_TEST_RUN_DIR_ENV]: undefined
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
            [MONKE_TEST_RUN_DIR_ENV]: undefined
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
    "mts-test-run reaps a leaked system binary without the run environment marker ($label)",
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
          `env -i /bin/sleep 300 >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}; exit 0`
        ],
        {
          encoding: "utf-8",
          env: {
            ...process.env,
            [MONKE_TEST_RUN_DIR_ENV]: undefined
          }
        }
      );

      const sleepPid = z
        .int32()
        .positive()
        .parse(Number(readFileSync(pidFile, "utf-8").trim()));

      onTestFinished(() => {
        if (isPidAlive(sleepPid)) {
          process.kill(sleepPid, "SIGKILL");
        }
      });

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

      expect(existsSync("/usr/bin/perl")).toBeTruthy();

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
            [MONKE_TEST_RUN_DIR_ENV]: undefined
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
            [MONKE_TEST_RUN_DIR_ENV]: undefined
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

  it.each(CLI_RUNTIMES)(
    "cleans up the run when mts-test-run itself is killed ($label)",
    async ({ cli, runtime }) => {
      await using base = await createTempDir("kit-cli-killed");
      const reportFile = path.join(base.path, "report");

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
          `sleep 300 >/dev/null 2>&1 & echo "$! $$ $TMPDIR" > ${JSON.stringify(reportFile)}; wait`
        ],
        { env: outsideAnyRun(), stdio: "ignore" }
      );

      const report = await waitForFileContent(reportFile);
      const [sleepPid, commandPid, runDir] = report.split(" ");

      onTestFinished(() => {
        for (const pid of [Number(sleepPid), Number(commandPid)]) {
          if (isPidAlive(pid)) {
            process.kill(pid, "SIGKILL");
          }
        }
      });

      expect(existsSync(runDir ?? "")).toBeTruthy();
      process.kill(wrapper.pid ?? 0, "SIGKILL");

      await expect(waitForPidExit(Number(commandPid), 8000)).resolves.toBeTruthy();
      await expect(waitForPidExit(Number(sleepPid), 8000)).resolves.toBeTruthy();
      await expect(waitForRemoval(runDir ?? "")).resolves.toBeTruthy();
    },
    REAPER_TEST_TIMEOUT_MS
  );
});
