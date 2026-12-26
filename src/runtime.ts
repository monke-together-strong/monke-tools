import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isatty } from "node:tty";

import { autocomplete, autocompleteMultiselect, isCancel } from "@clack/prompts";
import * as z from "zod";

import { DEFAULT_TOOL_BUILD_IDENTITY } from "./build-identity.ts";
import { errorMessage, MonkeError, ThrownValueSchema } from "./errors.ts";
import { prepareForegroundCommand } from "./foreground-command.ts";
import { ReleaseCatalogPageSchema } from "./release-catalog-schema.ts";
import { sha256 } from "./sha256.ts";
import type { ExecOptions, ExecResult, ReleaseDistribution, Runtime } from "./types.ts";

const GLOBAL_LOCK_TIMEOUT_MS = 5000;
const PATIENT_LOCK_TIMEOUT_MS = 10 * 60_000;
const ASYNC_TERMINATION_GRACE_MS = 250;
const LOCK_RETRY_INTERVAL_MS = 50;
const RELEASE_CATALOG_PAGE_SIZE = 100;
const RELEASE_REQUEST_TIMEOUT_MS = 30_000;
const STALE_LOCK_AGE_MS = 60_000;

type AsyncChildProcess = Bun.PipedSubprocess;

type ManagedChild = Pick<Bun.Subprocess, "pid" | "kill">;

const activeAsyncChildren = new Set<ManagedChild>();
const foregroundChildren = new Set<ManagedChild>();
const timedOutProcessGroups = new Map<number, ManagedChild>();
const PARENT_TERMINATION_SIGNALS = ["SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM"] as const;

// Stable handler identities, so detaching removes exactly what attaching added.
const PARENT_TERMINATION_HANDLERS = new Map<NodeJS.Signals, () => void>(
  PARENT_TERMINATION_SIGNALS.map((signal) => [
    signal,
    () => {
      forwardParentTermination(signal);
    }
  ])
);

let forwardedTerminationSignal: NodeJS.Signals | undefined;
let parentExitScheduled = false;
let terminationEscalated = false;
const LockPidSchema = z.number().int().positive();

const LockMetadataSchema = z.object({
  acquiredAt: z.unknown().optional(),
  materializing: z.boolean().optional(),
  pid: z.unknown().optional(),
  processGroup: z.boolean().optional(),
  protectedGroup: LockPidSchema.optional(),
  protectedPids: z.array(LockPidSchema).optional()
});

const LockTimestampSchema = z.number();

interface RuntimeOptions {
  cwd?: string;
  /** Environment overrides merged over the process environment. */
  env?: Record<string, string | undefined>;
}

export function createRuntime(options: RuntimeOptions = {}): Runtime {
  // oxlint-disable-next-line node/no-process-env -- This adapter centralizes access to the process environment.
  const runtimeEnv = { ...process.env, ...options.env };
  const runtimeCwd = options.cwd ?? process.cwd();
  let launchedGit: string | undefined;

  return {
    architecture: process.arch,
    cwd: runtimeCwd,
    env: runtimeEnv,
    exec(command: string, args: string[] = [], execOptions?: ExecOptions) {
      return executeCommand(runtimeEnv, runtimeCwd, command, args, execOptions);
    },
    execAsync(command: string, args: string[] = [], execOptions?: ExecOptions) {
      let executable = command;

      if (command === "git" && execOptions?.skipGitLauncher) {
        launchedGit ??= findLaunchedGit(runtimeEnv);
        executable = launchedGit;
      }

      return executeCommandAsync(runtimeEnv, runtimeCwd, command, args, execOptions, executable);
    },
    async multiSelect(prompt) {
      const selected = await autocompleteMultiselect({
        ...prompt,
        placeholder: "Type to search...",
        required: prompt.required ?? true
      });

      if (isCancel(selected)) {
        throw new MonkeError(`${prompt.message} cancelled`);
      }

      return selected;
    },
    platform: process.platform,
    readLine(prompt: string) {
      process.stdout.write(prompt);

      return readLineFromStdin();
    },
    releaseDistribution: createGitHubReleaseDistribution(runtimeEnv),
    async select(prompt) {
      const selected = await autocomplete({ ...prompt, placeholder: "Type to search..." });

      if (isCancel(selected)) {
        throw new MonkeError(`${prompt.message} cancelled`);
      }

      return selected;
    },
    stderrIsTTY: process.stderr.isTTY,
    stdinIsTTY: isatty(0),
    toolBuildIdentity: DEFAULT_TOOL_BUILD_IDENTITY,
    toolInstallRoot: resolveRunningToolInstallRoot(),
    writeStderr(text) {
      process.stderr.write(text);
    },
    writeStdout(text) {
      process.stdout.write(text);
    }
  };
}

const APPLE_GIT_LAUNCHER = "/usr/bin/git";

/**
 * Ask Apple's launcher which git it starts, so DEVELOPER_DIR, xcode-select, and license checks
 * still apply. Any other git, or any failure, keeps plain `git`, which reports its own error.
 */
function findLaunchedGit(env: Record<string, string | undefined>) {
  if (
    process.platform !== "darwin" ||
    env.GIT_EXEC_PATH !== undefined ||
    // A relative entry can select another git in each working directory.
    !(env.PATH ?? "").split(path.delimiter).every((entry) => path.isAbsolute(entry)) ||
    findExecutable("git", env) !== APPLE_GIT_LAUNCHER
  ) {
    return "git";
  }

  const result = executeCommand(env, "/", APPLE_GIT_LAUNCHER, ["--exec-path"], {
    allowFailure: true,
    timeoutSeconds: 10
  });

  const executable = path.join(result.stdout.trim(), "git");

  return result.exitCode === 0 && path.isAbsolute(executable) && existsSync(executable)
    ? executable
    : "git";
}

function createGitHubReleaseDistribution(
  env: Record<string, string | undefined>
): ReleaseDistribution {
  const repository = "monke-together-strong/monke-tools";

  const commonHeaders = {
    Accept: "application/vnd.github+json",
    "User-Agent": "monke-tools",
    "X-GitHub-Api-Version": "2022-11-28"
  };

  const token = env.GH_TOKEN || env.GITHUB_TOKEN;
  const headers = token ? { ...commonHeaders, Authorization: `Bearer ${token}` } : commonHeaders;

  const request = async (url: string) => {
    let response: Response;

    try {
      response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(RELEASE_REQUEST_TIMEOUT_MS)
      });
    } catch (cause) {
      throw new MonkeError(
        `GitHub Release request failed: ${errorMessage(ThrownValueSchema.parse(cause))}`
      );
    }

    if (!response.ok) {
      throw new MonkeError(`GitHub Release request failed with HTTP ${response.status}`);
    }

    return response;
  };

  return {
    async downloadReleaseAsset(url) {
      let parsedUrl: URL;

      try {
        parsedUrl = new URL(url);
      } catch {
        throw new MonkeError("GitHub Release asset URL is invalid");
      }

      if (
        parsedUrl.protocol !== "https:" ||
        parsedUrl.hostname !== "github.com" ||
        !parsedUrl.pathname.startsWith(`/${repository}/releases/download/`)
      ) {
        throw new MonkeError("GitHub Release asset URL is not an approved repository download");
      }

      return await request(url);
    },
    async listReleases(page) {
      try {
        const response = await request(
          `https://api.github.com/repos/${repository}/releases?per_page=${RELEASE_CATALOG_PAGE_SIZE}&page=${page}`
        );

        const body: unknown = await response.json();

        return ReleaseCatalogPageSchema.parse(body);
      } catch (cause) {
        if (cause instanceof MonkeError) {
          throw cause;
        }

        throw new MonkeError(
          `GitHub Release metadata is invalid: ${errorMessage(ThrownValueSchema.parse(cause))}`
        );
      }
    }
  };
}

function executeCommand(
  runtimeEnv: Record<string, string | undefined>,
  runtimeCwd: string,
  command: string,
  args: string[],
  options: ExecOptions | undefined
) {
  const childEnv = {
    ...runtimeEnv,
    ...options?.env,
    MONKE_SHELL_DIR_DIRECTIVE: undefined
  };

  let result: Bun.ReadableSyncSubprocess;

  try {
    result = Bun.spawnSync({
      cmd: [command, ...args],
      cwd: options?.cwd ?? runtimeCwd,
      env: childEnv,
      stderr: "pipe",
      stdin: options?.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
      stdout: "pipe",
      timeout: options?.timeoutSeconds === undefined ? undefined : options.timeoutSeconds * 1000
    });
  } catch (cause) {
    throw failedToRunError(command, args, cause);
  }

  return handleCompletedCommand(result, command, args, options?.allowFailure === true);
}

function executeCommandAsync(
  runtimeEnv: Record<string, string | undefined>,
  runtimeCwd: string,
  command: string,
  args: string[],
  options: ExecOptions | undefined,
  executable: string
): Promise<ExecResult> {
  if (forwardedTerminationSignal !== undefined) {
    return Promise.reject(
      new MonkeError("Cannot start a command while the process is terminating")
    );
  }

  const childEnv = {
    ...runtimeEnv,
    ...options?.env,
    MONKE_SHELL_DIR_DIRECTIVE: undefined
  };

  if (options?.inheritStdio) {
    return executeForeground(command, args, options, childEnv, runtimeCwd);
  }

  return new Promise((resolve, reject) => {
    // A detached child may run before spawn returns, so intercept signals first.
    if (activeAsyncChildren.size === 0 && timedOutProcessGroups.size === 0) {
      attachParentTerminationHandlers();
    }

    let child: AsyncChildProcess;

    try {
      child = Bun.spawn({
        cmd: [executable, ...args],
        cwd: options?.cwd ?? runtimeCwd,
        detached: process.platform !== "win32",
        env: childEnv,
        stderr: "pipe",
        stdin: "pipe",
        stdout: "pipe"
      });
    } catch (cause) {
      detachParentTerminationHandlersIfIdle();
      reject(failedToRunError(command, args, cause));

      return;
    }

    new AsyncCommandExecution(child, command, args, options, resolve, reject).start();
  });
}

async function executeForeground(
  command: string,
  args: string[],
  options: ExecOptions,
  env: Record<string, string | undefined>,
  cwd: string
): Promise<ExecResult> {
  if (activeAsyncChildren.size === 0) {
    attachParentTerminationHandlers();
  }

  let child: ManagedChild | undefined;
  const foreground = prepareForegroundCommand(command, args);

  try {
    const spawned = Bun.spawn({
      cmd: [foreground.command, ...foreground.args],
      cwd: options.cwd ?? cwd,
      env,
      ipc() {
        /* The launcher waits for our start acknowledgement. */
      },
      stderr: "inherit",
      stdin: "inherit",
      stdout: "inherit"
    });

    child = spawned;
    foregroundChildren.add(child);
    registerAsyncChild(child);

    try {
      options.protectProcessGroup?.(spawned.pid);
      spawned.send("start");
    } catch (cause) {
      spawned.kill("SIGKILL");
      await spawned.exited;
      throw cause;
    }

    const exitCode = await spawned.exited;
    // The leader can exit on a terminal signal while a descendant ignores it.
    terminateChildProcessTree(spawned.pid, "SIGKILL", () => {
      // The direct child has exited; only surviving group members need termination.
    });

    return { exitCode, stderr: "", stdout: "" };
  } finally {
    foreground.restore();

    if (child) {
      unregisterAsyncChild(child);
    }

    detachParentTerminationHandlersIfIdle();
  }
}

class AsyncCommandExecution {
  #forceKill: ReturnType<typeof setTimeout> | undefined;
  #input: Promise<void> | undefined;
  #output: Promise<void> | undefined;
  #stderr = "";
  #stdinError: Error | undefined;
  #stdout = "";
  #timedOut = false;
  #timeout: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly child: AsyncChildProcess,
    private readonly command: string,
    private readonly args: string[],
    private readonly options: ExecOptions | undefined,
    private readonly resolve: (result: ExecResult) => void,
    private readonly reject: (error: Error) => void
  ) {}

  start() {
    registerAsyncChild(this.child);
    this.#output = this.captureOutput();
    this.#input = this.writeInput();
    this.startTimeout();
    void this.complete();
  }

  private async complete() {
    try {
      const exitCode = await this.child.exited;
      await Promise.all([this.#output, this.#input]);
      this.handleExit(exitCode, this.child.signalCode);
    } catch (cause) {
      if (this.#timedOut) {
        return;
      }

      this.rejectOnce(failedToRunError(this.command, this.args, cause));
      unregisterAsyncChild(this.child);
    }
  }

  private async captureOutput() {
    const [stdout, stderr] = await Promise.all([
      new Response(this.child.stdout).text(),
      new Response(this.child.stderr).text()
    ]);

    this.#stdout = stdout;
    this.#stderr = stderr;
  }

  private clearTimers() {
    clearTimeout(this.#timeout);
    clearTimeout(this.#forceKill);
  }

  private async forceTimeoutCompletion() {
    terminateChildProcessTree(this.child.pid, "SIGKILL", () => {
      this.child.kill("SIGKILL");
    });
    await Promise.allSettled([this.child.exited, this.#output, this.#input]);

    timedOutProcessGroups.delete(this.child.pid);
    unregisterAsyncChild(this.child);
    this.settleTimeout();
    finishParentTerminationAfterEscalation();
    detachParentTerminationHandlersIfIdle();
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | number | null) {
    try {
      if (this.#timedOut) {
        return;
      }

      const exitCode = code ?? -1;

      if (code !== 0 && this.options?.allowFailure !== true) {
        const reason =
          this.#stderr.trim() ||
          this.#stdout.trim() ||
          (signal === null ? `exit code ${exitCode}` : `terminated by signal ${signal}`);

        this.rejectOnce(
          new MonkeError(`Command failed: ${formatCommand(this.command, this.args)}\n${reason}`)
        );

        return;
      }

      if (this.#stdinError !== undefined && code === 0) {
        // A successful exit cannot be trusted when the input was never fully delivered.
        this.rejectOnce(
          new MonkeError(
            `Command input was not fully written: ${formatCommand(this.command, this.args)}\n${this.#stdinError.message}`,
            { cause: this.#stdinError }
          )
        );

        return;
      }

      this.resolveOnce({ exitCode, stderr: this.#stderr, stdout: this.#stdout });
    } finally {
      unregisterAsyncChild(this.child);
    }
  }

  private rejectOnce(error: Error) {
    this.clearTimers();
    this.reject(error);
  }

  private resolveOnce(result: ExecResult) {
    this.clearTimers();
    this.resolve(result);
  }

  private settleTimeout() {
    if (this.options?.allowFailure === true) {
      this.resolveOnce({
        exitCode: -1,
        stderr: this.#stderr,
        stdout: this.#stdout,
        timedOut: true
      });

      return;
    }

    this.rejectOnce(new MonkeError(`Command timed out: ${formatCommand(this.command, this.args)}`));
  }

  private startTimeout() {
    if (this.options?.timeoutSeconds === undefined) {
      return;
    }

    this.#timeout = setTimeout(() => {
      this.#timedOut = true;
      timedOutProcessGroups.set(this.child.pid, this.child);
      terminateChildProcessTree(this.child.pid, "SIGTERM", () => {
        this.child.kill("SIGTERM");
      });
      this.#forceKill = setTimeout(() => {
        void this.forceTimeoutCompletion();
      }, ASYNC_TERMINATION_GRACE_MS);
    }, this.options.timeoutSeconds * 1000);
  }

  private async writeInput() {
    try {
      if (this.options?.stdin !== undefined) {
        await this.child.stdin.write(this.options.stdin);
      }

      await this.child.stdin.end();
    } catch (cause) {
      this.#stdinError = cause instanceof Error ? cause : new Error(String(cause));
    }
  }
}

function registerAsyncChild(child: ManagedChild) {
  activeAsyncChildren.add(child);
}

function unregisterAsyncChild(child: ManagedChild) {
  foregroundChildren.delete(child);

  if (!activeAsyncChildren.delete(child)) {
    return;
  }

  if (forwardedTerminationSignal !== undefined) {
    finishParentTerminationAfterEscalation();

    return;
  }

  detachParentTerminationHandlersIfIdle();
}

function detachParentTerminationHandlersIfIdle() {
  if (
    activeAsyncChildren.size === 0 &&
    timedOutProcessGroups.size === 0 &&
    forwardedTerminationSignal === undefined
  ) {
    detachParentTerminationHandlers();
  }
}

function attachParentTerminationHandlers() {
  for (const [signal, handler] of PARENT_TERMINATION_HANDLERS) {
    process.on(signal, handler);
  }
}

function detachParentTerminationHandlers() {
  for (const [signal, handler] of PARENT_TERMINATION_HANDLERS) {
    process.off(signal, handler);
  }
}

function finishParentTerminationAfterEscalation() {
  if (
    terminationEscalated &&
    activeAsyncChildren.size === 0 &&
    timedOutProcessGroups.size === 0 &&
    !parentExitScheduled
  ) {
    detachParentTerminationHandlers();
    parentExitScheduled = true;
    setImmediate(() => {
      const signal = forwardedTerminationSignal;
      forwardedTerminationSignal = undefined;
      parentExitScheduled = false;
      terminationEscalated = false;

      if (signal !== undefined) {
        process.kill(process.pid, signal);
      }
    });
  }
}

function forwardParentTermination(signal: NodeJS.Signals) {
  forwardedTerminationSignal ??= signal;
  terminationEscalated = true;

  for (const child of activeAsyncChildren) {
    terminateActiveChild(child.pid, child, signal);
  }

  for (const [pid, child] of timedOutProcessGroups) {
    terminateActiveChild(pid, child, signal);
  }

  finishParentTerminationAfterEscalation();
}

function terminateActiveChild(pid: number, child: ManagedChild, signal: NodeJS.Signals) {
  terminateChildProcessTree(pid, signal, () => {
    child.kill(signal);
  });

  if (!foregroundChildren.has(child)) {
    terminateChildProcessTree(pid, "SIGKILL", () => {
      child.kill("SIGKILL");
    });

    return;
  }

  const escalation = setTimeout(() => {
    if (activeAsyncChildren.has(child)) {
      terminateChildProcessTree(pid, "SIGKILL", () => {
        child.kill("SIGKILL");
      });
    }
  }, ASYNC_TERMINATION_GRACE_MS);

  escalation.unref();
}

function terminateChildProcessTree(pid: number, signal: NodeJS.Signals, fallback: () => void) {
  if (process.platform === "win32") {
    fallback();

    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    fallback();
  }
}

function handleCompletedCommand(
  result: Bun.ReadableSyncSubprocess,
  command: string,
  args: string[],
  allowFailure: boolean
) {
  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  // Bun 1.4.4 can return null on timeout or signal. Runtime.exec always returns a numeric exit code.
  const exitCode = result.exitCode ?? -1;

  if (result.exitedDueToTimeout === true) {
    if (allowFailure) {
      return { exitCode: -1, stderr, stdout, timedOut: true };
    }

    throw new MonkeError(`Command timed out: ${formatCommand(command, args)}`);
  }

  if (!allowFailure && result.signalCode !== undefined) {
    const reason = `terminated by signal ${result.signalCode}`;
    throw new MonkeError(`Command failed: ${formatCommand(command, args)}\n${reason}`);
  }

  if (!allowFailure && exitCode !== 0) {
    const reason = stderr.trim() || stdout.trim() || `exit code ${exitCode}`;
    throw new MonkeError(`Command failed: ${formatCommand(command, args)}\n${reason}`);
  }

  return { exitCode, stderr, stdout };
}

function failedToRunError(command: string, args: string[], cause: unknown) {
  return new MonkeError(
    `Failed to run ${formatCommand(command, args)}: ${errorMessage(ThrownValueSchema.parse(cause))}`,
    { cause }
  );
}

export function formatCommand(command: string, args: string[]) {
  return [command, ...args].join(" ");
}

export function getMonkeHome(runtime: Runtime) {
  const configuredHome = runtime.env.MONKE_HOME;

  return configuredHome === undefined
    ? path.join(homedir(), ".monke")
    : path.resolve(runtime.cwd, configuredHome);
}

export function getHomeDirectory(runtime: Runtime) {
  return runtime.env.HOME ?? homedir();
}

export function hashKey(value: string) {
  return sha256(value);
}

export function findExecutable(command: string, env: Record<string, string | undefined>) {
  const pathValue = env.PATH;

  if (!pathValue) {
    return null;
  }

  return Bun.which(command, { PATH: pathValue });
}

export function withGlobalLock<T>(home: string, callback: () => T) {
  return withLockPath(path.join(home, "lock"), callback);
}

export interface OperationLock {
  assertHeld: () => void;
  isHeld: () => boolean;
  path: string;
}

export type LockRelease = (() => void) & {
  ownership: OperationLock;
  protectProcessGroup: (pid: number) => void;
};

export async function withGlobalLockAsync<T>(
  home: string,
  callback: (lock: OperationLock) => Promise<T>
) {
  return await withLockPathAsync(path.join(home, "lock"), callback);
}

export async function withInstallationLockAsync<T>(home: string, callback: () => Promise<T>) {
  return await withLockPathAsync(path.join(home, "locks", "installation.lock"), callback);
}

/** `brief` gives up after 5 seconds; `patient` says what it waits for and gives up after 10 minutes. */
export type LockWait = "brief" | "patient";

/** Caller releases in finally. */
export async function acquireGlobalLock(runtime: Runtime, home: string, wait: LockWait) {
  const lockPath = path.join(home, "lock");

  if (wait === "brief") {
    return await acquireLockPathAsync(lockPath);
  }

  const notice = setTimeout(() => {
    runtime.writeStderr(`Waiting for another mt command to release ${lockPath}\n`);
  }, GLOBAL_LOCK_TIMEOUT_MS);

  try {
    return await acquireLockPathAsync(lockPath, PATIENT_LOCK_TIMEOUT_MS);
  } finally {
    clearTimeout(notice);
  }
}

function acquireLockPathAsync(lockPath: string, timeoutMs = GLOBAL_LOCK_TIMEOUT_MS) {
  const deadline = prepareLockAcquisition(lockPath, timeoutMs);

  return new Promise<LockRelease>((resolve, reject) => {
    const poll = () => {
      try {
        const attempt = tryAcquireLockBeforeDeadline(lockPath, deadline);

        if (attempt.release) {
          resolve(attempt.release);

          return;
        }

        setTimeout(poll, attempt.wait ? LOCK_RETRY_INTERVAL_MS : 0);
      } catch (cause) {
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    };

    poll();
  });
}

/**
 * Fail immediately when a checkout is running or mutating its resources. Caller releases in
 * finally.
 */
export function acquireCheckoutResourceLock(
  home: string,
  checkoutPath: string,
  options: { materializing?: true } = {}
) {
  const release = tryAcquireCheckoutResourceLock(home, checkoutPath, options);

  if (!release) {
    throw new MonkeError(
      `Resources are in use at ${checkoutPath}; wait for the running command to exit.`
    );
  }

  return release;
}

/** Return undefined when a checkout is running or mutating its resources. */
export function tryAcquireCheckoutResourceLock(
  home: string,
  checkoutPath: string,
  options: { materializing?: true } = {}
) {
  const lockPath = checkoutResourceLockPath(home, checkoutPath);
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const attempt = tryAcquireLockPath(lockPath, options);

  return (
    attempt.release ?? (!attempt.wait ? tryAcquireLockPath(lockPath, options).release : undefined)
  );
}

/**
 * Whether a running Session materialization holds this checkout, so its HEAD and files can be
 * temporary. `mt resources exec` holds the same lock but leaves them to the user.
 */
export function isCheckoutMaterializing(home: string, checkoutPath: string) {
  const lockPath = checkoutResourceLockPath(home, checkoutPath);

  return inspectLock(lockPath) === "held" && readLockMetadata(lockPath)?.materializing === true;
}

function checkoutResourceLockPath(home: string, checkoutPath: string) {
  return path.join(
    home,
    "locks",
    `${hashKey(`checkout-resources\u0000${path.normalize(checkoutPath)}`)}.lock`
  );
}

export async function withScopedLockAsync<T>(
  home: string,
  namespace: string,
  callback: () => T | Promise<T>
) {
  return await withLockPathAsync(
    path.join(home, "locks", `${hashKey(namespace)}.lock`),
    async () => await callback()
  );
}

async function withLockPathAsync<T>(
  lockPath: string,
  callback: (lock: OperationLock) => Promise<T>
) {
  const release = await acquireLockPathAsync(lockPath);

  try {
    return await callback(release.ownership);
  } finally {
    release();
  }
}

function withLockPath<T>(lockPath: string, callback: () => T) {
  const release = acquireLockPath(lockPath);

  try {
    return callback();
  } finally {
    release();
  }
}

function acquireLockPath(lockPath: string) {
  const deadline = prepareLockAcquisition(lockPath);

  while (true) {
    const attempt = tryAcquireLockBeforeDeadline(lockPath, deadline);

    if (attempt.release) {
      return attempt.release;
    }

    if (attempt.wait) {
      sleep(LOCK_RETRY_INTERVAL_MS);
    }
  }
}

function tryAcquireLockBeforeDeadline(lockPath: string, deadline: number) {
  const attempt = tryAcquireLockPath(lockPath);

  if (!attempt.release) {
    assertLockDeadline(lockPath, deadline);
  }

  return attempt;
}

function prepareLockAcquisition(lockPath: string, timeoutMs = GLOBAL_LOCK_TIMEOUT_MS) {
  mkdirSync(path.dirname(lockPath), { recursive: true });

  return Date.now() + timeoutMs;
}

function tryAcquireLockPath(lockPath: string, details: { materializing?: true } = {}) {
  if (existsSync(reclaimPathFor(lockPath))) {
    return { wait: true };
  }

  let fileDescriptor: number | null = null;
  let protectedGroup: number | undefined;

  let contents = JSON.stringify({
    ...details,
    acquiredAt: Date.now(),
    pid: process.pid
  });

  try {
    fileDescriptor = openSync(lockPath, "wx");
    writeFileSync(fileDescriptor, contents, "utf-8");
  } catch (cause) {
    if (fileDescriptor !== null) {
      closeSync(fileDescriptor);
      rmSync(lockPath, { force: true });
    }

    if (!errorMessage(ThrownValueSchema.parse(cause)).includes("EEXIST")) {
      throw cause;
    }

    return { wait: !tryEvictStaleLock(lockPath) };
  }

  const identity = fstatSync(fileDescriptor);

  const ownership: OperationLock = {
    assertHeld() {
      if (!ownership.isHeld()) {
        throw new MonkeError(`Operation lock ownership lost at ${lockPath}`);
      }
    },
    isHeld() {
      try {
        const current = lstatSync(lockPath);

        return (
          fileDescriptor !== null &&
          current.dev === identity.dev &&
          current.ino === identity.ino &&
          readFileSync(lockPath, "utf-8") === contents
        );
      } catch {
        return false;
      }
    },
    path: lockPath
  };

  const release = Object.assign(
    () => {
      const held = ownership.isHeld();

      if (fileDescriptor !== null) {
        closeSync(fileDescriptor);
        fileDescriptor = null;
      }

      if (
        held &&
        (protectedGroup === undefined ||
          (!isProcessRunning(protectedGroup) && !isProcessRunning(-protectedGroup)))
      ) {
        rmSync(lockPath, { force: true });
      }
    },
    {
      ownership,
      protectProcessGroup(pid: number) {
        ownership.assertHeld();
        protectedGroup = pid;
        contents = JSON.stringify({
          acquiredAt: Date.now(),
          pid: process.pid,
          protectedGroup: pid,
          protectedPids: [pid]
        });
        writeFileSync(lockPath, contents, "utf-8");
      }
    }
  );

  return { release, wait: false };
}

function assertLockDeadline(lockPath: string, deadline: number) {
  if (Date.now() >= deadline) {
    throw new MonkeError(
      `Timed out waiting for lock at ${lockPath}. Wait for the operation to finish and retry. If timeouts persist, leave the lock in place and report its path and any recorded process IDs to a maintainer.`
    );
  }
}

export function isPortAvailable(port: number) {
  let server: { stop: (closeActiveConnections?: boolean) => void } | null = null;

  try {
    server = Bun.listen({
      hostname: "127.0.0.1",
      port,
      socket: {
        data() {
          // Port probing never consumes socket data.
        }
      }
    });

    return true;
  } catch {
    return false;
  } finally {
    server?.stop(true);
  }
}

function sleep(milliseconds: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function readLineFromStdin() {
  const bytes: number[] = [];
  const buffer = Buffer.alloc(1);

  while (true) {
    const bytesRead = readSync(0, buffer, 0, 1, null);

    if (bytesRead === 0) {
      break;
    }

    const byte = buffer.readUInt8(0);

    if (byte === 10) {
      break;
    }

    if (byte !== 13) {
      bytes.push(byte);
    }
  }

  return Buffer.from(bytes).toString("utf-8");
}

function tryEvictStaleLock(lockPath: string) {
  // A waiter killed while it holds the claim blocks every later command, so a waiter polling a
  // live lock must not claim it.
  const condition = inspectLock(lockPath);

  if (condition !== "stale") {
    return condition === "missing";
  }

  const reclaimPath = reclaimPathFor(lockPath);

  try {
    mkdirSync(reclaimPath);
  } catch (cause) {
    if (errorMessage(ThrownValueSchema.parse(cause)).includes("EEXIST")) {
      return false;
    }

    throw cause;
  }

  try {
    return evictStaleLockUnderClaim(lockPath);
  } finally {
    rmdirSync(reclaimPath);
  }
}

function reclaimPathFor(lockPath: string) {
  return `${lockPath}.reclaim`;
}

function evictStaleLockUnderClaim(lockPath: string) {
  // Another command may have evicted the stale lock and taken a new one before this claim.
  const condition = inspectLock(lockPath);

  if (condition !== "stale") {
    return condition === "missing";
  }

  try {
    rmSync(lockPath, { force: true });
  } catch {
    return false;
  }

  return true;
}

function inspectLock(lockPath: string): "held" | "missing" | "stale" {
  const staleSince = Date.now() - STALE_LOCK_AGE_MS;

  let fileTimestamp: number;

  try {
    fileTimestamp = statSync(lockPath).mtimeMs;
  } catch {
    return "missing";
  }

  let isStale = fileTimestamp <= staleSince;

  // Fall back to the lock file timestamp when metadata is unreadable.
  const metadata = readLockMetadata(lockPath);

  if (metadata) {
    const acquiredAt = LockTimestampSchema.safeParse(metadata.acquiredAt);
    const pid = LockPidSchema.safeParse(metadata.pid);

    if (acquiredAt.success) {
      isStale = acquiredAt.data <= staleSince;
    }

    if (pid.success) {
      isStale =
        !isProcessRunning(metadata.processGroup === true ? -pid.data : pid.data) &&
        !(metadata.protectedPids ?? []).some(isProcessRunning) &&
        !(metadata.protectedGroup !== undefined && isProcessRunning(-metadata.protectedGroup));
    }
  }

  return isStale ? "stale" : "held";
}

function readLockMetadata(lockPath: string) {
  try {
    return LockMetadataSchema.safeParse(JSON.parse(readFileSync(lockPath, "utf-8"))).data;
  } catch {
    return undefined;
  }
}

export function isProcessRunning(pid: number) {
  try {
    process.kill(pid, 0);

    return true;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause) {
      if (cause.code === "EPERM") {
        return true;
      }

      if (cause.code === "ESRCH") {
        return false;
      }
    }

    return true;
  }
}

function resolveRunningToolInstallRoot() {
  try {
    return path.dirname(realpathSync.native(process.execPath));
  } catch {
    return path.dirname(process.execPath);
  }
}
