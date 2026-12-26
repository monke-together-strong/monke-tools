import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  acquireCheckoutResourceLock,
  createRuntime,
  findExecutable,
  isProcessRunning,
  withGlobalLock,
  withGlobalLockAsync
} from "../src/runtime.ts";
import { makeTempDir, write, writeExecutable } from "./helpers.ts";

describe(findExecutable, () => {
  it("looks up available commands only in the supplied PATH, in order", () => {
    const sandbox = makeTempDir("runtime-which-order");
    const firstBin = path.join(sandbox, "first");
    const secondBin = path.join(sandbox, "second");
    const firstExecutable = path.join(firstBin, "example");
    writeExecutable(firstExecutable, "#!/bin/sh\n");
    writeExecutable(path.join(secondBin, "example"), "#!/bin/sh\n");

    const env = { PATH: [firstBin, secondBin].join(path.delimiter) };
    expect(findExecutable("example", env)).toBe(firstExecutable);
    expect(findExecutable("sh", env)).toBeNull();
  });

  it("never falls back to the host PATH when PATH is empty or absent", () => {
    expect(findExecutable("sh", { PATH: "" })).toBeNull();
    expect(findExecutable("sh", {})).toBeNull();
  });

  it.skipIf(process.platform === "win32")("rejects a non-executable file", () => {
    const sandbox = makeTempDir("runtime-which-permission");
    write(sandbox, "example", "#!/bin/sh\n");

    expect(findExecutable("example", { PATH: sandbox })).toBeNull();
  });
});

describe("runtime", () => {
  it("keeps the git that PATH selects when a read skips Apple's launcher", async () => {
    const bin = makeTempDir("runtime-path-git");
    writeExecutable(path.join(bin, "git"), "#!/bin/sh\necho selected\n");
    const runtime = createRuntime({ env: { PATH: `${bin}${path.delimiter}/usr/bin:/bin` } });

    const result = await runtime.execAsync("git", ["--version"], { skipGitLauncher: true });
    expect(result.stdout).toBe("selected\n");
  });

  it("keeps the git that a relative PATH entry selects in the command's directory", async () => {
    const checkout = makeTempDir("runtime-relative-git");
    writeExecutable(path.join(checkout, "bin", "git"), "#!/bin/sh\necho selected\n");
    const runtime = createRuntime({ env: { PATH: `bin${path.delimiter}/usr/bin:/bin` } });

    const result = await runtime.execAsync("git", ["--version"], {
      cwd: checkout,
      skipGitLauncher: true
    });

    expect(result.stdout).toBe("selected\n");
  });

  it.runIf(process.platform === "darwin")(
    "reports Apple's launcher error when it cannot find developer tools",
    async () => {
      const env = { DEVELOPER_DIR: "/missing", PATH: "/usr/bin:/bin" };

      await expect(
        createRuntime({ env }).execAsync("git", ["--version"], { skipGitLauncher: true })
      ).rejects.toThrow(/^Command failed: git --version\nxcrun: error: .*\/missing/u);
    }
  );

  it("prints prompts and preserves UTF-8 in interactive lines across CRLF and final EOF", () => {
    const runtimeUrl = new URL("../src/runtime.ts", import.meta.url).href;

    const result = Bun.spawnSync(
      [
        process.execPath,
        "--eval",
        `
      import { createRuntime } from ${JSON.stringify(runtimeUrl)};
      const runtime = createRuntime();
      console.log(JSON.stringify([runtime.readLine("First: "), runtime.readLine("Next: "), runtime.readLine("")]));
    `
      ],
      { stdin: Buffer.from("café/日本語\r\nsecond/🍌") }
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe('First: Next: ["café/日本語","second/🍌",""]\n');
  });

  it.each(["exec", "execAsync"] as const)(
    "%s delivers input and preserves command output on success and allowed failure",
    async (method) => {
      const sandbox = makeTempDir("runtime-command");

      const runtime = createRuntime({
        cwd: sandbox,
        env: { MONKE_SHELL_DIR_DIRECTIVE: "parent-only", MONKE_VALUE: "value" }
      });

      const command = `printf "%s|%s|%s|" "$PWD" "$MONKE_VALUE" "\${MONKE_SHELL_DIR_DIRECTIVE-unset}"; cat`;
      const stdout = `${sandbox}|value|unset|input`;
      await expect(
        Promise.try(runtime[method], "sh", ["-c", command], { stdin: "input" })
      ).resolves.toStrictEqual({
        exitCode: 0,
        stderr: "",
        stdout
      });

      const args = ["-c", "printf output; printf error >&2; exit 7"];
      await expect(
        Promise.try(runtime[method], "sh", args, { allowFailure: true })
      ).resolves.toStrictEqual({
        exitCode: 7,
        stderr: "error",
        stdout: "output"
      });
      await expect(Promise.try(runtime[method], "sh", args)).rejects.toThrow(
        /^Command failed:.*\nerror$/u
      );
    }
  );

  it.each(["exec", "execAsync"] as const)(
    "%s reports launch failures without leaking a termination listener",
    async (method) => {
      const signalListenerCount = process.listenerCount("SIGTERM");
      await expect(
        Promise.try(createRuntime()[method], "definitely-missing-monke-command")
      ).rejects.toThrow(/Failed to run definitely-missing-monke-command/u);
      expect(process.listenerCount("SIGTERM")).toBe(signalListenerCount);
    }
  );

  it("normalizes allowed synchronous timeouts in createRuntime", () => {
    expect(
      createRuntime().exec("sh", ["-c", "printf started; sleep 1"], {
        allowFailure: true,
        timeoutSeconds: 0.05
      })
    ).toStrictEqual({ exitCode: -1, stderr: "", stdout: "started", timedOut: true });
  });

  it("rejects successful createRuntime commands that did not consume stdin", async () => {
    await expect(
      createRuntime().execAsync("sh", ["-c", "exec 0<&-; sleep 0.1"], {
        stdin: "input".repeat(1_000_000)
      })
    ).rejects.toThrow(/Command input was not fully written/u);
  });

  it.each([
    ["EPERM", true],
    ["ESRCH", false],
    ["EIO", true]
  ])("treats %s conservatively for process liveness", (code, expected) => {
    const killMock = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error(code), { code });
    });

    try {
      expect(isProcessRunning(1234)).toBe(expected);
    } finally {
      killMock.mockRestore();
    }
  });

  it.each([
    ["exec", "exit 7", "exit code 7"],
    ["execAsync", "exit 7", "exit code 7"],
    ["exec", "kill -TERM $$", "terminated by signal SIGTERM"],
    ["execAsync", "kill -TERM $$", "terminated by signal SIGTERM"]
  ] as const)("%s reports silent failure of `%s` as %s", async (method, script, reason) => {
    await expect(Promise.try(createRuntime()[method], "sh", ["-c", script])).rejects.toThrow(
      `Command failed: sh -c ${script}\n${reason}`
    );
  });

  it.each(["SIGHUP", "SIGQUIT", "SIGTERM"] as const)(
    "forwards %s to detached async createRuntime command groups",
    async (signal) => {
      const sandbox = makeTempDir("runtime-parent-termination");
      const workerPath = path.join(sandbox, "worker.ts");
      const childPidPath = path.join(sandbox, "child.pid");
      const descendantPidPath = path.join(sandbox, "descendant.pid");
      const signalSentMarker = path.join(sandbox, "signal-sent");
      const unexpectedCommandMarker = path.join(sandbox, "unexpected-command");
      const runtimeUrl = pathToFileURL(path.resolve("src/runtime.ts")).href;
      write(
        sandbox,
        "worker.ts",
        `import { existsSync } from "node:fs";
import { createRuntime } from ${JSON.stringify(runtimeUrl)};

// Hold spawn's return so termination happens before the child can be registered.
const spawn = Bun.spawn;
Bun.spawn = (...args) => {
  const child = spawn(...args);
  while (!existsSync(${JSON.stringify(signalSentMarker)})) Bun.sleepSync(1);
  return child;
};

const runtime = createRuntime();
try {
  await runtime.execAsync("sh", ["-c", ${JSON.stringify(`trap 'exit 0' HUP INT QUIT TERM; sh -c 'trap "" HUP INT QUIT TERM; printf "%s" "$$" > "${descendantPidPath}"; exec sleep 60' </dev/null >/dev/null 2>&1 & printf '%s' "$$" > "${childPidPath}"; wait`)}]);
} catch {}
await runtime.execAsync("sh", ["-c", ${JSON.stringify(`touch "${unexpectedCommandMarker}"`)}]);
`
      );

      const worker = Bun.spawn({
        cmd: [process.execPath, workerPath],
        stderr: "pipe",
        stdout: "pipe"
      });

      let childPid: number | undefined;
      let descendantPid: number | undefined;

      try {
        await waitFor(() => {
          childPid = readPublishedPid(childPidPath);
          descendantPid = readPublishedPid(descendantPidPath);

          return childPid !== undefined && descendantPid !== undefined;
        });
        worker.kill(signal);
        writeFileSync(signalSentMarker, "");
        await worker.exited;
        await expect.poll(() => processStopped(childPid)).toBe(true);
        await expect.poll(() => processStopped(descendantPid)).toBe(true);
        expect(existsSync(unexpectedCommandMarker)).toBe(false);
      } finally {
        worker.kill("SIGKILL");
        killRetainedDescendant(childPid, descendantPid);
      }
    }
  );

  it("preserves output and kills command descendants on timeout", async () => {
    const sandbox = makeTempDir("runtime-timeout-descendant");
    const childPidPath = path.join(sandbox, "child.pid");
    const descendantPidPath = path.join(sandbox, "descendant.pid");
    const runtime = createRuntime();

    const resultPromise = runtime.execAsync(
      "sh",
      [
        "-c",
        `printf started; trap 'exit 0' TERM; sh -c 'trap "" TERM; printf "%s" "$$" > "${descendantPidPath}"; exec sleep 60' </dev/null >/dev/null 2>&1 & printf '%s' "$$" > "${childPidPath}"; wait`
      ],
      { allowFailure: true, timeoutSeconds: 0.5 }
    );

    let childPid: number | undefined;
    let descendantPid: number | undefined;

    try {
      await waitFor(() => {
        childPid = readPublishedPid(childPidPath);
        descendantPid = readPublishedPid(descendantPidPath);

        return childPid !== undefined && descendantPid !== undefined;
      });
      await expect(resultPromise).resolves.toStrictEqual({
        exitCode: -1,
        stderr: "",
        stdout: "started",
        timedOut: true
      });
      await expect.poll(() => processStopped(descendantPid)).toBe(true);
    } finally {
      killRetainedDescendant(childPid, descendantPid);
    }
  });

  it("still kills command descendants when the parent terminates during timeout grace", async () => {
    const sandbox = makeTempDir("runtime-timeout-timeout-parent-termination");
    const workerPath = path.join(sandbox, "worker.ts");
    const childPidPath = path.join(sandbox, "child.pid");
    const descendantPidPath = path.join(sandbox, "descendant.pid");
    const timeoutStartedMarker = path.join(sandbox, "timeout-started");
    const runtimeUrl = pathToFileURL(path.resolve("src/runtime.ts")).href;
    write(
      sandbox,
      "worker.ts",
      `import { createRuntime } from ${JSON.stringify(runtimeUrl)};

const runtime = createRuntime();
await runtime.execAsync(
  "sh",
  ["-c", ${JSON.stringify(`trap 'touch "${timeoutStartedMarker}"; exit 0' TERM; sh -c 'trap "" TERM; printf "%s" "$$" > "${descendantPidPath}"; exec sleep 60' </dev/null >/dev/null 2>&1 & printf '%s' "$$" > "${childPidPath}"; wait`)}],
  { allowFailure: true, timeoutSeconds: 0.5 }
);
`
    );

    const worker = Bun.spawn({
      cmd: [process.execPath, workerPath],
      stderr: "pipe",
      stdout: "pipe"
    });

    let childPid: number | undefined;
    let descendantPid: number | undefined;

    try {
      await waitFor(
        () =>
          existsSync(childPidPath) &&
          existsSync(descendantPidPath) &&
          existsSync(timeoutStartedMarker)
      );
      childPid = Number(readFileSync(childPidPath, "utf-8"));
      descendantPid = Number(readFileSync(descendantPidPath, "utf-8"));
      await waitFor(() => childPid !== undefined && !isProcessRunning(childPid));
      worker.kill("SIGTERM");
      await worker.exited;
      await expect.poll(() => processStopped(descendantPid)).toBe(true);
    } finally {
      worker.kill("SIGKILL");
      killRetainedDescendant(childPid, descendantPid);
    }
  });

  it("does not duplicate termination listeners for commands started during timeout grace", async () => {
    const sandbox = makeTempDir("runtime-timeout-listener-overlap");
    const childPidPath = path.join(sandbox, "child.pid");
    const timeoutStartedMarker = path.join(sandbox, "timeout-started");
    const signals = ["SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM"] as const;

    const baselineListeners = new Map(
      signals.map((signal) => [signal, process.listenerCount(signal)])
    );

    const runtime = createRuntime();

    const timedResult = runtime.execAsync(
      "sh",
      [
        "-c",
        `trap 'touch "${timeoutStartedMarker}"; exit 0' TERM; printf '%s' "$$" > "${childPidPath}"; while :; do sleep 1; done`
      ],
      { allowFailure: true, timeoutSeconds: 0.5 }
    );

    let timedResultSettled = false;

    const observedTimedResult = (async () => {
      const result = await timedResult;
      timedResultSettled = true;

      return result;
    })();

    await waitFor(() => existsSync(childPidPath) && existsSync(timeoutStartedMarker));
    const childPid = Number(readFileSync(childPidPath, "utf-8"));
    await waitFor(() => !isProcessRunning(childPid));
    expect(timedResultSettled).toBe(false);
    await runtime.execAsync("sh", ["-c", ":"]);
    await observedTimedResult;

    for (const signal of signals) {
      expect(process.listenerCount(signal)).toBe(baselineListeners.get(signal));
    }
  });

  it.each([
    "http://github.com/monke-together-strong/monke-tools/releases/download/v1/asset",
    "https://example.com/monke-together-strong/monke-tools/releases/download/v1/asset",
    "https://github.com/other/repository/releases/download/v1/asset"
  ])("rejects unapproved Release asset download URL %s before sending credentials", async (url) => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());

    try {
      const runtime = createRuntime({ env: { GITHUB_TOKEN: "secret-token" } });
      await expect(runtime.releaseDistribution.downloadReleaseAsset(url)).rejects.toThrow(
        /not an approved repository download/u
      );
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("returns a Release asset response before the first body chunk arrives", async () => {
    let body: ReadableStreamDefaultController<Uint8Array> | undefined;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
      }
    });

    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(stream));

    try {
      const runtime = createRuntime();

      const downloaded = await runtime.releaseDistribution.downloadReleaseAsset(
        "https://github.com/monke-together-strong/monke-tools/releases/download/monke-tools-v1.2.3/monke-tools-v1.2.3-linux-x64.tar.gz"
      );

      body?.enqueue(new TextEncoder().encode("streamed asset"));
      body?.close();
      await expect(downloaded.text()).resolves.toBe("streamed asset");
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("waits for an in-progress reclaim before evicting a dead lock and releases its claim", () => {
    const home = makeTempDir("runtime-stale-lock");
    const lockPath = path.join(home, "lock");
    const reclaimPath = `${lockPath}.reclaim`;
    const contents = JSON.stringify({ acquiredAt: Date.now() - 86_400_000, pid: 999_999 });
    mkdirSync(reclaimPath);

    // Finish the other reclaim while the caller is blocked.
    const wait = vi.spyOn(Atomics, "wait").mockImplementationOnce(() => {
      writeFileSync(lockPath, contents);
      rmdirSync(reclaimPath);

      return "timed-out";
    });

    try {
      expect(withGlobalLock(home, () => existsSync(reclaimPath))).toBe(false);
    } finally {
      wait.mockRestore();
    }

    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(reclaimPath)).toBe(false);
  });

  it("does not claim a live lock for reclaim, since a waiter killed with the claim blocks everyone", () => {
    const home = makeTempDir("runtime-live-lock");
    const checkout = path.join(home, "checkout");
    const unlock = acquireCheckoutResourceLock(home, checkout);
    const lockDirectory = path.join(home, "locks");

    try {
      // Creating and removing a claim beside the lock would change the directory.
      utimesSync(lockDirectory, 0, 0);
      expect(() => acquireCheckoutResourceLock(home, checkout)).toThrow(/in use/u);
      expect(statSync(lockDirectory).mtimeMs).toBe(0);
    } finally {
      unlock();
    }
  });

  it("keeps a lock that another command took over while this one was about to evict it", () => {
    const home = makeTempDir("runtime-evicted-lock");
    const checkout = path.join(home, "checkout");
    const unlock = acquireCheckoutResourceLock(home, checkout);
    const [lockName = ""] = readdirSync(path.join(home, "locks"));
    const lockPath = path.join(home, "locks", lockName);
    unlock();
    const live = JSON.stringify({ acquiredAt: Date.now(), pid: process.pid });
    writeFileSync(lockPath, JSON.stringify({ acquiredAt: Date.now(), pid: 999_999 }));

    // The owner is found dead, and then the other command replaces its lock.
    const probe = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      writeFileSync(lockPath, live);
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });

    try {
      expect(() => acquireCheckoutResourceLock(home, checkout)).toThrow(/in use/u);
    } finally {
      probe.mockRestore();
    }

    expect(readFileSync(lockPath, "utf-8")).toBe(live);
    expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
  });

  it("falls back to the file timestamp in withGlobalLock for invalid lock metadata", () => {
    const sandbox = makeTempDir("runtime-invalid-lock");
    const home = path.join(sandbox, "home");
    const lockPath = path.join(home, "lock");
    const staleTime = new Date(Date.now() - 86_400_000);

    mkdirSync(home, { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ pid: "not-a-number" }), "utf-8");
    utimesSync(lockPath, staleTime, staleTime);

    expect(withGlobalLock(home, () => "acquired")).toBe("acquired");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("does not evict stale locks held by a live process in withGlobalLock", () => {
    const home = makeTempDir("runtime-live-stale-lock");
    const lockPath = path.join(home, "lock");
    const contents = JSON.stringify({ acquiredAt: Date.now() - 86_400_000, pid: process.ppid });
    writeFileSync(lockPath, contents);

    // The sync API blocks the event loop. Advance the clock by the requested wait instead.
    const started = Date.now();
    const realNow = Date.now;
    let elapsed = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + elapsed);

    const wait = vi.spyOn(Atomics, "wait").mockImplementation((_buffer, _index, _value, ms) => {
      elapsed += ms ?? 0;

      return "timed-out";
    });

    try {
      expect(() => withGlobalLock(home, () => "acquired")).toThrow(/Timed out waiting for lock/u);
      expect(Date.now() - started).toBeGreaterThanOrEqual(5000);
      expect(readFileSync(lockPath, "utf-8")).toBe(contents);
    } finally {
      wait.mockRestore();
      clock.mockRestore();
    }
  });

  it("withGlobalLockAsync preserves a live process's lock when acquiredAt is invalid", async () => {
    const sandbox = makeTempDir("runtime-live-mixed-lock");
    const home = path.join(sandbox, "home");
    const lockPath = path.join(home, "lock");
    const staleTime = new Date(Date.now() - 86_400_000);

    mkdirSync(home, { recursive: true });
    const contents = JSON.stringify({ acquiredAt: "invalid", pid: process.ppid });
    writeFileSync(lockPath, contents, "utf-8");
    utimesSync(lockPath, staleTime, staleTime);

    vi.useFakeTimers({ toFake: ["Date", "setTimeout"] }).setTimerTickMode("nextTimerAsync");

    try {
      const started = Date.now();
      await expect(withGlobalLockAsync(home, async () => "acquired")).rejects.toThrow(
        /Timed out waiting for lock/u
      );
      expect(Date.now() - started).toBeGreaterThanOrEqual(5000);
    } finally {
      vi.useRealTimers();
    }

    expect(readFileSync(lockPath, "utf-8")).toBe(contents);
  });
});

function readPublishedPid(filePath: string) {
  const value = existsSync(filePath) ? readFileSync(filePath, "utf-8").trim() : "";

  return /^[1-9]\d*$/u.test(value) ? Number(value) : undefined;
}

function processStopped(pid: number | undefined) {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid < 1) {
    throw new Error("Missing subprocess PID");
  }

  const status = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]);
  expect(status.stderr.toString()).toBe("");

  // Linux may retain an exited child as a zombie until its parent reaps it.
  return /^(?:Z.*)?$/u.test(status.stdout.toString().trim());
}

async function waitFor(predicate: () => boolean) {
  await vi.waitUntil(predicate, { interval: 10, timeout: 3000 });
}

function killRetainedDescendant(
  groupLeaderPid: number | undefined,
  descendantPid: number | undefined
) {
  if (descendantPid === undefined || descendantPid <= 0 || !isProcessRunning(descendantPid)) {
    return;
  }

  if (groupLeaderPid !== undefined && groupLeaderPid > 0) {
    try {
      process.kill(-groupLeaderPid, "SIGKILL");
    } catch {
      // Fall through to exact-PID cleanup.
    }
  }

  if (isProcessRunning(descendantPid)) {
    try {
      process.kill(descendantPid, "SIGKILL");
    } catch {
      // The descendant exited between the liveness check and cleanup.
    }
  }
}
