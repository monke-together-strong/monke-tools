import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import { spawnManagedProcess } from "../packages/kit/src/process.ts";
import { createTempDir } from "../packages/kit/src/temp.ts";

// Node imports an absolute path on Windows only as a URL.
const PROCESS_MODULE_URL = new URL("../packages/kit/src/process.ts", import.meta.url).href;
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

describe("@monke-together-strong/kit/process", () => {
  it.skipIf(process.platform === "win32")(
    "terminates a surviving grandchild in the process group even after the direct child exits",
    async () => {
      await using dir = await createTempDir("kit-grandchild");
      const pidFile = path.join(dir.path, "grandchild.pid");

      let grandchildPid: number;

      {
        await using proc = spawnManagedProcess(
          "/bin/sh",
          ["-c", `sleep 60 & echo $! > "${pidFile}"; exit 0`],
          { stdio: "ignore" }
        );

        grandchildPid = Number(await waitForFileContent(pidFile));
        const directExit = await proc.exited;
        expect(directExit.code).toBe(0);
        expect(isPidAlive(grandchildPid)).toBe(true);
      }

      await expect(waitForPidExit(grandchildPid, 3000)).resolves.toBe(true);
    }
  );

  it.skipIf(process.platform !== "darwin")(
    "does not send termination signals to an inaccessible group after its leader exits",
    async () => {
      await using proc = spawnManagedProcess("/bin/sh", ["-c", "exit 0"], { stdio: "ignore" });
      await expect(proc.exited).resolves.toMatchObject({ code: 0 });

      // On Darwin a group containing only zombies can answer a signal probe with EPERM.
      const signals: (string | number | undefined)[] = [];

      const kill = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
        if (signal !== 0) {
          signals.push(signal);
        }

        throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
      });

      try {
        await proc.stop(0);
        expect(signals).toStrictEqual([]);
      } finally {
        kill.mockRestore();
      }
    }
  );

  it.skipIf(process.platform === "win32")(
    "escalates to SIGKILL when a child traps SIGTERM and cleans up on thrown errors",
    async () => {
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
          expect(isPidAlive(childPid)).toBe(true);
          throw new Error("test aborted");
        })()
      ).rejects.toThrow("test aborted");

      expect(childPid).toBeGreaterThan(0);
      await expect(waitForPidExit(childPid, 3000)).resolves.toBe(true);
    }
  );

  it("handles failed startup cleanly without unhandled error events", async () => {
    await using proc = spawnManagedProcess("/nonexistent/mts-kit-binary-does-not-exist", [], {
      stdio: "ignore"
    });

    const result = await proc.exited;
    expect(result.error).toBeInstanceOf(Error);
    expect(result.code).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "keeps exited pending while the child outlives an abort",
    async () => {
      await using dir = await createTempDir("kit-abort");
      const stateFile = path.join(dir.path, "state");
      const controller = new AbortController();

      await using proc = spawnManagedProcess(
        BUN_EXECUTABLE,
        [
          "-e",
          `import { writeFileSync } from "node:fs";
const state = process.argv[1];
process.on("SIGTERM", () => writeFileSync(state, "aborted"));
process.stdin.resume();
process.stdin.on("end", () => process.exit(23));
writeFileSync(state, "ready");`,
          stateFile
        ],
        { gracefulTimeoutMs: 150, signal: controller.signal, stdio: ["pipe", "ignore", "ignore"] }
      );

      await expect(waitForFileContent(stateFile)).resolves.toBe("ready");
      controller.abort();
      await expect.poll(() => readFileSync(stateFile, "utf-8")).toBe("aborted");
      await expect(Promise.race([proc.exited, Promise.resolve("running")])).resolves.toBe(
        "running"
      );

      proc.child.stdin?.end();
      await expect(proc.exited).resolves.toMatchObject({ code: 23, signal: null });
    }
  );

  it.each(RUNTIMES)(
    "exits a watchOwnerPipe child when the parent dies via SIGKILL ($label)",
    async ({ runtime }) => {
      await using dir = await createTempDir("kit-owner-pipe");
      const childPidFile = path.join(dir.path, "child.pid");
      const parentScriptPath = path.join(dir.path, "parent.mjs");
      const childScriptPath = path.join(dir.path, "child.mjs");

      writeFileSync(
        childScriptPath,
        `import { writeFileSync } from "node:fs";
import { watchOwnerPipe } from ${JSON.stringify(PROCESS_MODULE_URL)};

watchOwnerPipe();
writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid), "utf-8");
setInterval(() => {}, 60_000);
`,
        "utf-8"
      );

      writeFileSync(
        parentScriptPath,
        `import { spawnManagedProcess } from ${JSON.stringify(PROCESS_MODULE_URL)};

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
      expect(isPidAlive(childPid)).toBe(true);

      // Simulate hard SIGKILL of the parent process (bypasses exit handlers and JS disposal).
      if (parent.pid !== undefined) {
        process.kill(parent.pid, "SIGKILL");
      }

      await parent.exited;
      await expect(waitForPidExit(childPid, 3000)).resolves.toBe(true);
    }
  );

  it.each(RUNTIMES)(
    "lets a watchOwnerPipe child exit on its own once its work is done ($label)",
    async ({ runtime }) => {
      await using dir = await createTempDir("kit-owner-pipe-idle");
      const childScriptPath = path.join(dir.path, "child.mjs");

      writeFileSync(
        childScriptPath,
        `import { watchOwnerPipe } from ${JSON.stringify(PROCESS_MODULE_URL)};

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
    "exits a watchOwnerPipe child that its own group signal spares ($label)",
    async ({ runtime }) => {
      await using dir = await createTempDir("kit-owner-pipe-spared");
      const childScriptPath = path.join(dir.path, "child.mjs");

      // Leading its group as PID 1, a process signals group -1. Linux delivers that to every other
      // process and reports success, so the sender survives its own SIGKILL.
      writeFileSync(
        childScriptPath,
        `import { watchOwnerPipe } from ${JSON.stringify(PROCESS_MODULE_URL)};

process.kill = () => true;
watchOwnerPipe({ exitCode: 7 });
setInterval(() => {}, 60_000);
`,
        "utf-8"
      );

      await using child = spawnManagedProcess(runtime, [childScriptPath], {
        ownerPipe: true,
        stdio: "ignore"
      });

      child.child.stdio[3]?.destroy();

      const outcome = await Promise.race([
        child.exited.then((exit) => exit.code),
        delay(3000).then(() => "still running")
      ]);

      expect(outcome).toBe(7);
    }
  );

  it.each(RUNTIMES)(
    "signals no group from a watchOwnerPipe child that does not lead one ($label)",
    async ({ runtime }) => {
      await using dir = await createTempDir("kit-owner-pipe-member");
      const childScriptPath = path.join(dir.path, "child.mjs");

      // A process can leave the group it led. Members that stay behind keep its PID as their group ID.
      writeFileSync(
        childScriptPath,
        `import { watchOwnerPipe } from ${JSON.stringify(PROCESS_MODULE_URL)};

process.kill = (pid) => {
  process.stdout.write(String(pid));
  return true;
};
watchOwnerPipe({ exitCode: 7, fd: 0 });
setInterval(() => {}, 60_000);
`,
        "utf-8"
      );

      const child = spawn(runtime, [childScriptPath], {
        stdio: ["pipe", "pipe", "ignore"],
        timeout: 3000
      });

      const signaled: string[] = [];
      child.stdout.on("data", (chunk: Buffer) => {
        signaled.push(chunk.toString());
      });
      child.stdin.end();
      await once(child, "close");

      expect(child.exitCode).toBe(7);
      expect(signaled).toStrictEqual([]);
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
        `import { watchOwnerPipe } from ${JSON.stringify(PROCESS_MODULE_URL)};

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
