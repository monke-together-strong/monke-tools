import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  createRuntime,
  findExecutable,
  isProcessRunning,
  withGlobalLock,
  withGlobalLockAsync
} from "../src/runtime.ts";
import { makeTempDir, write, writeExecutable } from "./helpers.ts";

describe(findExecutable, () => {
  it("uses the supplied PATH in order", () => {
    const sandbox = makeTempDir("runtime-which-order");
    const firstBin = path.join(sandbox, "first");
    const secondBin = path.join(sandbox, "second");
    const firstExecutable = path.join(firstBin, "example");
    writeExecutable(firstExecutable, "#!/bin/sh\n");
    writeExecutable(path.join(secondBin, "example"), "#!/bin/sh\n");

    expect(findExecutable("example", { PATH: [firstBin, secondBin].join(path.delimiter) })).toBe(
      firstExecutable
    );
  });

  it.each([undefined, ""])("treats PATH %j as unavailable", (pathValue) => {
    expect(findExecutable("sh", { PATH: pathValue })).toBeNull();
  });

  it("returns null for a missing executable", () => {
    expect(findExecutable("missing", { PATH: makeTempDir("runtime-which-missing") })).toBeNull();
  });

  it.skipIf(process.platform === "win32")("rejects a non-executable file", () => {
    const sandbox = makeTempDir("runtime-which-permission");
    write(sandbox, "example", "#!/bin/sh\n");

    expect(findExecutable("example", { PATH: sandbox })).toBeNull();
  });
});

describe("runtime", () => {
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

  it("executes through createRuntime with its cwd, environment, and stdin", () => {
    const sandbox = makeTempDir("runtime-sync-input");

    const runtime = createRuntime({
      cwd: sandbox,
      env: { MONKE_SHELL_DIR_DIRECTIVE: "parent-only", MONKE_VALUE: "value" }
    });

    expect(
      runtime.exec(
        "sh",
        [
          "-c",
          `printf "%s|%s|" "$PWD" "$MONKE_VALUE"; if [ "\${MONKE_SHELL_DIR_DIRECTIVE+x}" = x ]; then printf set; else printf unset; fi; printf "|"; cat`
        ],
        { stdin: "input" }
      )
    ).toStrictEqual({
      exitCode: 0,
      stderr: "",
      stdout: `${sandbox}|value|unset|input`
    });
  });

  it("preserves output from allowed command failures in createRuntime", () => {
    const runtime = createRuntime();

    expect(
      runtime.exec("sh", ["-c", "printf output; printf error >&2; exit 7"], {
        allowFailure: true
      })
    ).toStrictEqual({ exitCode: 7, stderr: "error", stdout: "output" });
    expect(() => runtime.exec("sh", ["-c", "printf output; printf error >&2; exit 7"])).toThrow(
      /Command failed:.*error/u
    );
  });

  it("reports createRuntime commands that cannot be started", () => {
    expect(() => createRuntime().exec("definitely-missing-monke-command")).toThrow(
      /Failed to run definitely-missing-monke-command/u
    );
  });

  it("normalizes allowed synchronous timeouts in createRuntime", () => {
    expect(
      createRuntime().exec("sh", ["-c", "printf started; sleep 1"], {
        allowFailure: true,
        timeoutSeconds: 0.05
      })
    ).toStrictEqual({ exitCode: -1, stderr: "", stdout: "started", timedOut: true });
  });

  it("executes asynchronously through createRuntime with its cwd, environment, and stdin", async () => {
    const sandbox = makeTempDir("runtime-async-input");

    const runtime = createRuntime({
      cwd: sandbox,
      env: { MONKE_SHELL_DIR_DIRECTIVE: "parent-only", MONKE_VALUE: "value" }
    });

    await expect(
      runtime.execAsync(
        "sh",
        [
          "-c",
          `printf "%s|%s|%s|" "$PWD" "$MONKE_VALUE" "\${MONKE_SHELL_DIR_DIRECTIVE-unset}"; cat`
        ],
        {
          stdin: "input"
        }
      )
    ).resolves.toStrictEqual({
      exitCode: 0,
      stderr: "",
      stdout: `${sandbox}|value|unset|input`
    });
  });

  it("preserves output from allowed asynchronous failures in createRuntime", async () => {
    const runtime = createRuntime();

    await expect(
      runtime.execAsync("sh", ["-c", "printf output; printf error >&2; exit 7"], {
        allowFailure: true
      })
    ).resolves.toStrictEqual({ exitCode: 7, stderr: "error", stdout: "output" });
    await expect(
      runtime.execAsync("sh", ["-c", "printf output; printf error >&2; exit 7"])
    ).rejects.toThrow(/Command failed:.*error/u);
  });

  it("reports asynchronous createRuntime commands that cannot be started", async () => {
    const signalListenerCount = process.listenerCount("SIGTERM");
    await expect(createRuntime().execAsync("definitely-missing-monke-command")).rejects.toThrow(
      /Failed to run definitely-missing-monke-command/u
    );
    expect(process.listenerCount("SIGTERM")).toBe(signalListenerCount);
  });

  it("preserves output from allowed asynchronous timeouts in createRuntime", async () => {
    await expect(
      createRuntime().execAsync("sh", ["-c", "printf started; trap '' TERM; sleep 10"], {
        allowFailure: true,
        timeoutSeconds: 0.05
      })
    ).resolves.toStrictEqual({ exitCode: -1, stderr: "", stdout: "started", timedOut: true });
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

  it("surfaces signal-terminated createRuntime commands as failures", () => {
    const runtime = createRuntime();

    expect(() => runtime.exec("sh", ["-c", "kill -TERM $$"])).toThrow(
      /terminated by signal SIGTERM/u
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
        await expect.poll(() => processStopped(childPid)).toBeTruthy();
        await expect.poll(() => processStopped(descendantPid)).toBeTruthy();
        expect(existsSync(unexpectedCommandMarker)).toBeFalsy();
      } finally {
        worker.kill("SIGKILL");
        killRetainedDescendant(childPid, descendantPid);
      }
    }
  );

  it("kills createRuntime command descendants before a timeout settles", async () => {
    const sandbox = makeTempDir("runtime-timeout-descendant");
    const childPidPath = path.join(sandbox, "child.pid");
    const descendantPidPath = path.join(sandbox, "descendant.pid");
    const runtime = createRuntime();

    const resultPromise = runtime.execAsync(
      "sh",
      [
        "-c",
        `trap 'exit 0' TERM; sh -c 'trap "" TERM; printf "%s" "$$" > "${descendantPidPath}"; exec sleep 60' </dev/null >/dev/null 2>&1 & printf '%s' "$$" > "${childPidPath}"; wait`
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
      await expect(resultPromise).resolves.toMatchObject({ timedOut: true });
      await expect.poll(() => processStopped(descendantPid)).toBeTruthy();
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
      await expect.poll(() => processStopped(descendantPid)).toBeTruthy();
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
    expect(timedResultSettled).toBeFalsy();
    await runtime.execAsync("sh", ["-c", ":"]);
    await observedTimedResult;

    for (const signal of signals) {
      expect(process.listenerCount(signal)).toBe(baselineListeners.get(signal));
    }
  });

  it("falls through an empty GH_TOKEN to GITHUB_TOKEN for Release requests", async () => {
    let authorization = "";
    let signal: AbortSignal | null | undefined;

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      authorization = new Headers(init?.headers).get("Authorization") ?? "";
      signal = init?.signal;

      return new Response("[]", { status: 200 });
    });

    try {
      const runtime = createRuntime({ env: { GH_TOKEN: "", GITHUB_TOKEN: "fallback-token" } });
      await runtime.releaseDistribution.listReleases(1);
    } finally {
      fetchMock.mockRestore();
    }

    expect(authorization).toBe("Bearer fallback-token");
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("rejects unapproved Release asset download URLs before sending credentials", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");

    try {
      const runtime = createRuntime({ env: { GITHUB_TOKEN: "secret-token" } });
      await expect(
        runtime.releaseDistribution.downloadReleaseAsset("https://example.com/release.tar.gz")
      ).rejects.toThrow(/not an approved repository download/u);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("exposes the Release asset download response body without buffering it", async () => {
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

      // The download resolved while the body is still open, so nothing buffered it.
      body?.enqueue(new TextEncoder().encode("streamed asset"));
      body?.close();
      await expect(downloaded.text()).resolves.toBe("streamed asset");
    } finally {
      fetchMock.mockRestore();
    }
  });

  it("evicts stale locks left by dead processes in withGlobalLock", () => {
    const sandbox = makeTempDir("runtime-stale-lock");
    const home = path.join(sandbox, "home");
    const lockPath = path.join(home, "lock");

    mkdirSync(home, { recursive: true });
    writeFileSync(
      lockPath,
      JSON.stringify({ acquiredAt: Date.now() - 86_400_000, pid: 999_999 }),
      "utf-8"
    );

    const result = withGlobalLock(home, () => "acquired");

    expect(result).toBe("acquired");
    expect(existsSync(lockPath)).toBeFalsy();
    expect(existsSync(`${lockPath}.reclaim`)).toBeFalsy();
  });

  it("waits in withGlobalLock for an in-progress stale-lock reclaim", async () => {
    const sandbox = makeTempDir("runtime-lock-reclaim");
    const home = path.join(sandbox, "home");
    const reclaimPath = path.join(home, "lock.reclaim");
    mkdirSync(reclaimPath, { recursive: true });

    const reclaimer = Bun.spawn({
      cmd: ["sh", "-c", 'sleep 0.1; rmdir "$1"', "sh", reclaimPath],
      stderr: "pipe",
      stdout: "pipe"
    });

    expect(withGlobalLock(home, () => existsSync(reclaimPath))).toBeFalsy();
    await expect(reclaimer.exited).resolves.toBe(0);
    expect(existsSync(reclaimPath)).toBeFalsy();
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
    expect(existsSync(lockPath)).toBeFalsy();
  });

  it("does not evict stale locks held by a live process in withGlobalLock", () => {
    const sandbox = makeTempDir("runtime-live-stale-lock");
    const home = path.join(sandbox, "home");
    const lockPath = path.join(home, "lock");

    mkdirSync(home, { recursive: true });
    writeFileSync(
      lockPath,
      JSON.stringify({ acquiredAt: Date.now() - 86_400_000, pid: process.ppid }),
      "utf-8"
    );

    const started = Date.now();
    expect(() => withGlobalLock(home, () => "acquired")).toThrow(/Timed out waiting for lock/u);
    expect(Date.now() - started).toBeGreaterThanOrEqual(5000);
    expect(existsSync(lockPath)).toBeTruthy();
  }, 7000);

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
  const deadline = Date.now() + 3000;

  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for subprocess state");
    }

    await wait(10);
  }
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

async function wait(milliseconds: number) {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}
