import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { spawnManagedProcess } from "../packages/kit/src/process.ts";
import { createTempDir } from "../packages/kit/src/temp.ts";

const PROCESS_MODULE_PATH = path.resolve(import.meta.dirname, "../packages/kit/src/process.ts");
const NODE_EXECUTABLE = Bun.which("node");
const BUN_EXECUTABLE = process.execPath;

const RUNTIMES = [
  { label: "Bun", runtime: BUN_EXECUTABLE },
  ...(NODE_EXECUTABLE ? [{ label: "Node", runtime: NODE_EXECUTABLE }] : [])
];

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

describe("@monke-together-strong/kit/process", () => {
  it("terminates a surviving grandchild in the process group even after the direct child exits", async () => {
    await using dir = await createTempDir("kit-grandchild");
    const pidFile = path.join(dir.path, "grandchild.pid");

    let grandchildPid = 0;

    {
      await using proc = spawnManagedProcess(
        "/bin/sh",
        ["-c", `sleep 60 & echo $! > "${pidFile}"; exit 0`],
        { stdio: "ignore" }
      );

      grandchildPid = Number(await waitForFileContent(pidFile));
      const directExit = await proc.exited;
      expect(directExit.code).toBe(0);
      expect(isPidAlive(grandchildPid)).toBeTruthy();
    }

    await expect(waitForPidExit(grandchildPid, 3000)).resolves.toBeTruthy();
  });

  it("escalates to SIGKILL when a child traps SIGTERM and cleans up on thrown errors", async () => {
    await using dir = await createTempDir("kit-stubborn");
    const readyFile = path.join(dir.path, "ready");
    let childPid = 0;

    await expect(
      (async () => {
        await using proc = spawnManagedProcess(
          "/bin/sh",
          ["-c", `trap '' TERM; echo ready > "${readyFile}"; while true; do sleep 1; done`],
          { gracefulTimeoutMs: 150, stdio: "ignore" }
        );

        childPid = proc.pid ?? 0;
        await waitForFileContent(readyFile);
        expect(isPidAlive(childPid)).toBeTruthy();
        throw new Error("test aborted");
      })()
    ).rejects.toThrow("test aborted");

    expect(childPid).toBeGreaterThan(0);
    await expect(waitForPidExit(childPid, 3000)).resolves.toBeTruthy();
  });

  it("handles failed startup cleanly without unhandled error events", async () => {
    await using proc = spawnManagedProcess("/nonexistent/mts-kit-binary-does-not-exist", [], {
      stdio: "ignore"
    });

    const result = await proc.exited;
    expect(result.error).toBeInstanceOf(Error);
    expect(result.code).toBeNull();
  });

  it("keeps exited pending while the child outlives an abort", async () => {
    await using dir = await createTempDir("kit-abort");
    const readyFile = path.join(dir.path, "ready");
    const controller = new AbortController();

    await using proc = spawnManagedProcess(
      "/bin/sh",
      ["-c", `trap '' TERM; echo ready > "${readyFile}"; while true; do sleep 1; done`],
      { gracefulTimeoutMs: 150, signal: controller.signal, stdio: "ignore" }
    );

    await waitForFileContent(readyFile);
    controller.abort();

    const outcome = await Promise.race([
      proc.exited.then(() => "exited"),
      delay(300).then(() => "still running")
    ]);

    expect(outcome).toBe("still running");
    expect(isPidAlive(proc.pid ?? 0)).toBeTruthy();
  });

  it("supports synchronous disposal via using", async () => {
    await using dir = await createTempDir("kit-sync-proc");
    const readyFile = path.join(dir.path, "ready");
    let childPid = 0;

    {
      using proc = spawnManagedProcess(
        "/bin/sh",
        ["-c", `echo ready > "${readyFile}"; exec sleep 60`],
        { stdio: "ignore" }
      );

      childPid = proc.pid ?? 0;
      await waitForFileContent(readyFile);
      expect(isPidAlive(childPid)).toBeTruthy();
    }

    await expect(waitForPidExit(childPid, 3000)).resolves.toBeTruthy();
  });

  it.each(RUNTIMES)(
    "exits a watchOwnerPipe child immediately when the parent dies via SIGKILL ($label)",
    async ({ runtime }) => {
      await using dir = await createTempDir("kit-owner-pipe");
      const childPidFile = path.join(dir.path, "child.pid");
      const parentScriptPath = path.join(dir.path, "parent.mjs");
      const childScriptPath = path.join(dir.path, "child.mjs");
      const processImportUrl = new URL("../packages/kit/src/process.ts", import.meta.url).href;

      writeFileSync(
        childScriptPath,
        `import { writeFileSync } from "node:fs";
import { watchOwnerPipe } from ${JSON.stringify(processImportUrl)};

watchOwnerPipe();
writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid), "utf-8");
setInterval(() => {}, 60_000);
`,
        "utf-8"
      );

      writeFileSync(
        parentScriptPath,
        `import { spawnManagedProcess } from ${JSON.stringify(processImportUrl)};

const managed = spawnManagedProcess(${JSON.stringify(runtime)}, [${JSON.stringify(childScriptPath)}], {
  ownerPipe: true,
  stdio: "ignore"
});
setInterval(() => {
  void managed.pid;
}, 60_000);
`,
        "utf-8"
      );

      await using parent = spawnManagedProcess(runtime, [parentScriptPath], { stdio: "ignore" });
      const childPid = Number(await waitForFileContent(childPidFile));
      expect(isPidAlive(childPid)).toBeTruthy();

      // Simulate hard SIGKILL of the parent process (bypasses exit handlers and JS disposal).
      if (parent.pid !== undefined) {
        process.kill(parent.pid, "SIGKILL");
      }

      await parent.exited;
      await expect(waitForPidExit(childPid, 3000)).resolves.toBeTruthy();
    }
  );

  it.each(RUNTIMES)(
    "lets a watchOwnerPipe child exit on its own once its work is done ($label)",
    async ({ runtime }) => {
      await using dir = await createTempDir("kit-owner-pipe-idle");
      const childScriptPath = path.join(dir.path, "child.mjs");

      writeFileSync(
        childScriptPath,
        `import { watchOwnerPipe } from ${JSON.stringify(PROCESS_MODULE_PATH)};

watchOwnerPipe();
setTimeout(() => {}, 100);
`,
        "utf-8"
      );

      await using child = spawnManagedProcess(runtime, [childScriptPath], {
        ownerPipe: true,
        stdio: "ignore"
      });

      const outcome = await Promise.race([
        child.exited.then((exit) => exit.code),
        delay(3000).then(() => "still running")
      ]);

      expect(outcome).toBe(0);
    }
  );

  it.each(RUNTIMES)(
    "leaves FD 3 alone when no owner pipe was attached ($label)",
    async ({ runtime }) => {
      await using dir = await createTempDir("kit-owner-pipe-none");
      const childScriptPath = path.join(dir.path, "child.mjs");

      // Without an owner pipe, FD 3 can be the runtime's own descriptor, such as libuv's kqueue on
      // macOS. Reading it aborts the process.
      writeFileSync(
        childScriptPath,
        `import { watchOwnerPipe } from ${JSON.stringify(PROCESS_MODULE_PATH)};

watchOwnerPipe();
setTimeout(() => process.stdout.write("ok"), 200);
`,
        "utf-8"
      );

      // Descendants of an owner-pipe child can inherit the marker without the pipe.
      const result = spawnSync(runtime, [childScriptPath], {
        encoding: "utf-8",
        env: { ...process.env, MONKE_OWNER_PIPE_FD: "3" }
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toBe("ok");

      // A socket on FD 3 that no owner marked is not read either, even once it closes.
      await using unmarked = spawnManagedProcess(runtime, [childScriptPath], {
        stdio: ["ignore", "ignore", "ignore", "pipe"]
      });

      unmarked.child.stdio[3]?.destroy();
      await expect(unmarked.exited).resolves.toMatchObject({ code: 0 });
    }
  );
});
