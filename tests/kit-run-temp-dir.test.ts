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

// Node imports an absolute path on Windows only as a URL.
const RUN_TEMP_DIR_MODULE_URL = new URL(
  "../packages/kit/src/testing/run-temp-dir.ts",
  import.meta.url
).href;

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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

async function waitForFileContent(filePath: string, timeoutMs = 5000): Promise<string> {
  try {
    return await vi.waitUntil(
      () => {
        if (!existsSync(filePath)) {
          return false;
        }

        const text = readFileSync(filePath, "utf-8").trim();

        return text.length > 0 ? text : false;
      },
      { interval: 25, timeout: timeoutMs }
    );
  } catch {
    throw new Error(`Timed out waiting for non-empty file: ${filePath}`);
  }
}

async function waitForPidExit(pid: number, timeoutMs = 5000): Promise<boolean> {
  try {
    await vi.waitUntil(() => !isPidAlive(pid), { interval: 25, timeout: timeoutMs });

    return true;
  } catch {
    return !isPidAlive(pid);
  }
}

async function waitForRemoval(targetPath: string, timeoutMs = 8000): Promise<boolean> {
  try {
    await vi.waitUntil(() => !existsSync(targetPath), { interval: 25, timeout: timeoutMs });

    return true;
  } catch {
    return !existsSync(targetPath);
  }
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

    // Cleanup must unset the run marker and restore the inherited TMPDIR value.
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv(MONKE_TEST_RUN_DIR_ENV, undefined);
    const originalTmpdir = process.env.TMPDIR;

    let provisionedDir: string;

    {
      await using outer = provisionRunTempDir({ baseDir: base.path });
      provisionedDir = outer.dir;

      expect(outer.owned).toBe(true);
      expect(existsSync(outer.dir)).toBe(true);
      expect(process.env.TMPDIR).toBe(outer.dir);
      expect(process.env[MONKE_TEST_RUN_DIR_ENV]).toBe(outer.dir);

      // Spotlight opt-out marker exists only on macOS.
      expect(existsSync(path.join(base.path, ".metadata_never_index"))).toBe(
        process.platform === "darwin"
      );

      // A nested call without an explicit baseDir adopts the outer run and owns nothing.
      await using nested = provisionRunTempDir();
      expect(nested.owned).toBe(false);
      expect(nested.dir).toBe(outer.dir);

      await expect(nested.cleanup()).resolves.toStrictEqual({
        leakedProcesses: [],
        removed: false
      });
      expect(existsSync(outer.dir)).toBe(true);
    }

    expect(existsSync(provisionedDir)).toBe(false);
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

    expect(result.removed).toBe(true);
    expect(result.leakedProcesses.map((proc) => proc.pid)).toStrictEqual([leakedPid]);

    // Reported commands never carry the process environment, where secrets live.
    expect(result.leakedProcesses[0]?.command).toContain("leaked.pid");
    expect(result.leakedProcesses[0]?.command).not.toContain("SUPER_SECRET_API_KEY");
    expect(result.leakedProcesses[0]?.command).not.toContain("do-not-leak-this-secret");

    await expect(waitForPidExit(leakedPid, 3000)).resolves.toBe(true);
    expect(existsSync(run.dir)).toBe(false);
  });

  it("does not count another run's reaper or processes among its leftovers", async () => {
    await using base = await createTempDir("kit-two-runs");

    // The runs end out of order here, so restore the environment afterwards.
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv(MONKE_TEST_RUN_DIR_ENV, process.env[MONKE_TEST_RUN_DIR_ENV]);

    for (const name of ["TMPDIR", "TEMP", "TMP"]) {
      vi.stubEnv(name, process.env[name]);
    }

    await using first = provisionRunTempDir({ baseDir: base.path, gracefulTimeoutMs: 300 });
    await using second = provisionRunTempDir({ baseDir: base.path, gracefulTimeoutMs: 300 });

    // Starts in the second run's environment. Windows cannot tell whose it is.
    await using service = spawnManagedProcess(BUN_EXECUTABLE, ["-e", IDLE_SCRIPT], {
      stdio: "ignore"
    });

    await expect(first.cleanup()).resolves.toStrictEqual({ leakedProcesses: [], removed: true });
    expect(isPidAlive(service.pid ?? 0)).toBe(true);
    expect(existsSync(second.dir)).toBe(true);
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
import { provisionRunTempDir } from ${JSON.stringify(RUN_TEMP_DIR_MODULE_URL)};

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

      expect(existsSync(report.dir)).toBe(true);
      process.kill(owner.pid ?? 0, "SIGKILL");

      await expect(waitForPidExit(report.survivorPid, 8000)).resolves.toBe(true);
      await expect(waitForRemoval(report.dir)).resolves.toBe(true);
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
          `import { provisionRunTempDir } from ${JSON.stringify(RUN_TEMP_DIR_MODULE_URL)};
process.stdout.write(provisionRunTempDir({ baseDir: ${JSON.stringify(base.path)} }).dir);`
        ],
        { encoding: "utf-8", env: outsideAnyRun(), timeout: 10_000 }
      );

      expect(result.status).toBe(0);
      expect(result.stdout.startsWith(base.path)).toBe(true);
      await expect(waitForRemoval(result.stdout)).resolves.toBe(true);
    },
    REAPER_TEST_TIMEOUT_MS
  );

  it.skipIf(process.platform === "win32")(
    "mts-test-run cleans up runs whose owner is gone and leaves live runs alone",
    async () => {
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
      await expect(waitForPidExit(survivorPid, 3000)).resolves.toBe(true);
      expect(existsSync(abandonedDir)).toBe(false);
      expect(existsSync(liveDir)).toBe(true);
      expect(existsSync(unrelatedDir)).toBe(true);
    }
  );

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
          `import { provisionRunTempDir } from ${JSON.stringify(RUN_TEMP_DIR_MODULE_URL)};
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
      expect(existsSync(parsed.dir)).toBe(false);
      expect(existsSync(path.join(longCacheHome, "mts-tr"))).toBe(false);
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
const sub = Bun.spawnSync([process.execPath, "-e", "process.stdout.write(process.env.TMPDIR)"]);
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

    expect(observed.runDir.startsWith(base.path)).toBe(true);
    expect(observed.tmpdir).toBe(observed.runDir);
    expect(observed.bunSpawnTmpdir).toBe(observed.runDir);
    expect(existsSync(observed.runDir)).toBe(false);
    expect(
      readdirSync(base.path).filter(
        (entry) => entry !== ".metadata_never_index" && entry !== "observed.json"
      )
    ).toStrictEqual([]);
  });

  it.each(CLI_RUNTIMES)(
    "mts-test-run reaps detached and unmarked group leaks and applies the exit policy ($label)",
    async ({ cli, runtime }) => {
      await using base = await createTempDir("kit-cli-leak");

      // One child escapes the command group. The other has no environment marker. Windows ends an
      // attached child with its parent, so only a detached one can leak there.
      const unmarked =
        process.platform === "win32"
          ? { args: ["-e", IDLE_SCRIPT], command: runtime, detached: true, text: "setInterval" }
          : { args: ["300"], command: "/bin/sleep", detached: false, text: "sleep 300" };

      const leakScript = `const { spawn } = require("node:child_process");
const detached = spawn(process.execPath, ["-e", ${JSON.stringify(IDLE_SCRIPT)}], { detached: true, stdio: "ignore" });
const unmarked = spawn(${JSON.stringify(unmarked.command)}, ${JSON.stringify(unmarked.args)}, { detached: ${String(unmarked.detached)}, env: {}, stdio: "ignore" });
detached.unref();
unmarked.unref();
process.stdout.write(JSON.stringify([detached.pid, unmarked.pid]));`;

      const run = (options: string[]) => {
        const result = spawnSync(
          runtime,
          [
            cli,
            ...options,
            "--base-dir",
            base.path,
            "--graceful-timeout-ms=300",
            "--",
            runtime,
            "-e",
            leakScript
          ],
          { encoding: "utf-8", env: outsideAnyRun({ SECRET_CHECK_VALUE: "never-print-this" }) }
        );

        const pid = z.int32().positive();
        const pids = z.tuple([pid, pid]).parse(JSON.parse(result.stdout));

        onTestFinished(() => {
          for (const child of pids) {
            if (isPidAlive(child)) {
              process.kill(child, "SIGKILL");
            }
          }
        });

        return { pids, result };
      };

      const strict = run([]);
      expect(strict.result.status).toBe(1);
      expect(strict.result.stderr).toContain("detected 2 leaked process");
      expect(strict.result.stderr).toContain(unmarked.text);
      expect(strict.result.stderr).not.toContain("never-print-this");
      await expect(waitForPidExit(strict.pids[0], 3000)).resolves.toBe(true);
      await expect(waitForPidExit(strict.pids[1], 3000)).resolves.toBe(true);

      const allowed = run(["--allow-leaked-processes"]);
      expect(allowed.result.status).toBe(0);
      expect(allowed.result.stderr).toContain("detected 2 leaked process");
      await expect(waitForPidExit(allowed.pids[0], 3000)).resolves.toBe(true);
      await expect(waitForPidExit(allowed.pids[1], 3000)).resolves.toBe(true);
    },
    REAPER_TEST_TIMEOUT_MS
  );

  it.skipIf(process.platform === "win32").each(CLI_RUNTIMES)(
    "mts-test-run does not report an exited process that nothing collected ($label)",
    async ({ cli, runtime }) => {
      await using base = await createTempDir("kit-cli-zombie");

      // The helper forks a child that exits at once, then leaves the group without collecting it, so
      // the group holds only a zombie. `env -i` keeps the helper itself out of the run's environment scan.
      const helper = String.raw`my $pid = fork(); exit 0 if $pid == 0; POSIX::setpgid(0, 0); sleep 2;`;

      expect(existsSync("/usr/bin/perl")).toBe(true);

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

  it.skipIf(process.platform === "win32").each(CLI_RUNTIMES)(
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
          `sleep 300 >/dev/null 2>&1 & echo "$! $$" > ${JSON.stringify(pidFile)}; exit 0`
        ],
        {
          env: {
            ...process.env,
            [MONKE_TEST_RUN_DIR_ENV]: undefined
          },
          stdio: "ignore"
        }
      );

      const pid = z.coerce.number().int().positive();

      const report = await waitForFileContent(pidFile);
      const [sleepPid, commandPid] = z.tuple([pid, pid]).parse(report.split(" "));

      // The leaked sleep is outside the wrapper's own process group, so stop it if the wrapper fails to.
      onTestFinished(() => {
        if (isPidAlive(sleepPid)) {
          process.kill(sleepPid, "SIGKILL");
        }
      });

      // Let the command exit so the signal lands while the wrapper waits for the group to drain.
      await vi.waitUntil(() => !isPidAlive(commandPid), { interval: 10, timeout: 3000 });
      process.kill(pid.parse(wrapper.pid), "SIGTERM");
      await wrapper.exited;

      await expect(waitForPidExit(sleepPid, 3000)).resolves.toBe(true);
      expect(
        readdirSync(base.path).filter(
          (entry) => entry !== ".metadata_never_index" && entry !== "sleep.pid"
        )
      ).toStrictEqual([]);
    }
  );

  it.skipIf(process.platform === "win32").each(CLI_RUNTIMES)(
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

      expect(existsSync(runDir ?? "")).toBe(true);
      process.kill(wrapper.pid ?? 0, "SIGKILL");

      await expect(waitForPidExit(Number(commandPid), 8000)).resolves.toBe(true);
      await expect(waitForPidExit(Number(sleepPid), 8000)).resolves.toBe(true);
      await expect(waitForRemoval(runDir ?? "")).resolves.toBe(true);
    },
    REAPER_TEST_TIMEOUT_MS
  );

  describe.runIf(process.platform === "win32")("on Windows", () => {
    it(
      "reports an earlier run's leftover once the last overlapping run finishes",
      async () => {
        await using base = await createTempDir("kit-overlapping-leak");

        // The runs end out of order here, so restore the environment afterwards.
        onTestFinished(() => {
          vi.unstubAllEnvs();
        });

        for (const name of [MONKE_TEST_RUN_DIR_ENV, "TMPDIR", "TEMP", "TMP"]) {
          vi.stubEnv(name, process.env[name]);
        }

        await using first = provisionRunTempDir({ baseDir: base.path });

        await using leaked = spawnManagedProcess(BUN_EXECUTABLE, ["-e", IDLE_SCRIPT], {
          stdio: "ignore"
        });

        await using second = provisionRunTempDir({ baseDir: base.path });

        await expect(first.cleanup()).resolves.toMatchObject({ leakedProcesses: [] });
        expect(isPidAlive(leaked.pid ?? 0)).toBe(true);

        await expect(second.cleanup()).resolves.toMatchObject({
          leakedProcesses: [{ pid: leaked.pid }]
        });
      },
      REAPER_TEST_TIMEOUT_MS
    );

    it.each(CLI_RUNTIMES)(
      "mts-test-run starts a .cmd script with its arguments, exit status, and temp directory ($label)",
      async ({ cli, runtime }) => {
        await using base = await createTempDir("kit-cli-cmd");
        const script = path.join(base.path, "my tool.cmd");
        // The last ones once let an argument end its quotes and start another command.
        const args = ["a b", "c&d", String.raw`ends\\`, String.raw`x\\" & echo injected`, "%PATH%"];

        writeFileSync(
          script,
          `@"${process.execPath}" -e "console.log(JSON.stringify([require('os').tmpdir() === process.env.MONKE_TEST_RUN_DIR, ...process.argv.slice(1)]))" %*\r\n@exit /b 3\r\n`
        );

        const result = spawnSync(
          runtime,
          [cli, "--base-dir", path.join(base.path, "runs"), "--", script, ...args],
          { encoding: "utf-8", env: outsideAnyRun() }
        );

        expect(JSON.parse(result.stdout)).toStrictEqual([true, ...args]);
        expect(result.status).toBe(3);
        expect(readdirSync(path.join(base.path, "runs"))).toStrictEqual([]);
      },
      REAPER_TEST_TIMEOUT_MS
    );

    it.each(CLI_RUNTIMES)(
      "stops a script's process and removes the run when mts-test-run is killed ($label)",
      async ({ cli, runtime }) => {
        await using base = await createTempDir("kit-cli-windows-killed");
        const runs = path.join(base.path, "runs");
        const pidFile = path.join(base.path, "command.pid");
        const command = path.join(base.path, "command.cjs");
        const script = path.join(base.path, "command.cmd");

        writeFileSync(
          command,
          `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${IDLE_SCRIPT}`
        );
        // Windows ends attached children with their parent, but not those of a script's shell.
        writeFileSync(script, `@"${process.execPath}" "${command}"\r\n`);

        await using wrapper = spawnManagedProcess(
          runtime,
          [cli, "--base-dir", runs, "--", script],
          {
            env: outsideAnyRun(),
            stdio: "ignore"
          }
        );

        const pid = Number(await waitForFileContent(pidFile));

        onTestFinished(() => {
          if (isPidAlive(pid)) {
            process.kill(pid, "SIGKILL");
          }
        });

        process.kill(wrapper.pid ?? 0, "SIGKILL");

        await expect(waitForPidExit(pid, 8000)).resolves.toBe(true);
        await expect.poll(() => readdirSync(runs), { timeout: 8000 }).toStrictEqual([]);
      },
      REAPER_TEST_TIMEOUT_MS
    );
  });
});
