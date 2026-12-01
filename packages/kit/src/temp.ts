import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync
} from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { getErrnoCode, isString } from "./internal.ts";

const DEFAULT_PREFIX = "mts-";
const RETRYABLE_RM_CODES = new Set(["EACCES", "EBUSY", "ENOTEMPTY", "EPERM"]);

export interface CreateTempDirOptions {
  /** Directory that holds the created temp directory. Defaults to `os.tmpdir()`. */
  readonly parentDir?: string;
  /** Prefix prepended to the randomized directory name. Defaults to `"mts-"`. */
  readonly prefix?: string;
  /** Resolve symlinks (for example `/var` -> `/private/var` on macOS). Defaults to `true`. */
  readonly realpath?: boolean;
}

export interface TempDir extends AsyncDisposable, Disposable {
  /** Absolute path to the temporary directory. */
  readonly path: string;
  readonly [Symbol.asyncDispose]: () => Promise<void>;
  readonly [Symbol.dispose]: () => void;
  /** Remove the directory and its contents, relaxing read-only permissions when needed. */
  readonly remove: () => Promise<void>;
  /**
   * Synchronously remove the directory and its contents, relaxing read-only permissions when
   * needed.
   */
  readonly removeSync: () => void;
}

interface NormalizedTempDirOptions {
  readonly parentDir: string;
  readonly prefix: string;
  readonly resolveRealpath: boolean;
}

function normalizeOptions(
  prefixOrOptions?: string | CreateTempDirOptions
): NormalizedTempDirOptions {
  const options: CreateTempDirOptions = isString(prefixOrOptions)
    ? { prefix: prefixOrOptions }
    : (prefixOrOptions ?? {});

  const rawPrefix = options.prefix ?? DEFAULT_PREFIX;

  const prefix =
    rawPrefix.length === 0
      ? DEFAULT_PREFIX
      : rawPrefix.endsWith("-") || rawPrefix.endsWith("_")
        ? rawPrefix
        : `${rawPrefix}-`;

  return {
    parentDir: options.parentDir ?? tmpdir(),
    prefix,
    resolveRealpath: options.realpath ?? true
  };
}

async function makeWritableRecursive(targetPath: string): Promise<void> {
  let stats;

  try {
    stats = await lstat(targetPath);
  } catch (cause) {
    if (getErrnoCode(cause) === "ENOENT") {
      return;
    }

    throw cause;
  }

  if (stats.isSymbolicLink()) {
    return;
  }

  if (stats.isDirectory()) {
    try {
      await chmod(targetPath, 0o700);
    } catch (cause) {
      if (getErrnoCode(cause) === "ENOENT") {
        return;
      }
    }

    let entries: string[];

    try {
      entries = await readdir(targetPath);
    } catch (cause) {
      if (getErrnoCode(cause) === "ENOENT") {
        return;
      }

      throw cause;
    }

    await Promise.all(entries.map((entry) => makeWritableRecursive(path.join(targetPath, entry))));

    return;
  }

  try {
    await chmod(targetPath, 0o600);
  } catch (cause) {
    if (getErrnoCode(cause) !== "ENOENT") {
      throw cause;
    }
  }
}

function makeWritableRecursiveSync(targetPath: string): void {
  let stats;

  try {
    stats = lstatSync(targetPath);
  } catch (cause) {
    if (getErrnoCode(cause) === "ENOENT") {
      return;
    }

    throw cause;
  }

  if (stats.isSymbolicLink()) {
    return;
  }

  if (stats.isDirectory()) {
    try {
      chmodSync(targetPath, 0o700);
    } catch (cause) {
      if (getErrnoCode(cause) === "ENOENT") {
        return;
      }
    }

    let entries: string[];

    try {
      entries = readdirSync(targetPath);
    } catch (cause) {
      if (getErrnoCode(cause) === "ENOENT") {
        return;
      }

      throw cause;
    }

    for (const entry of entries) {
      makeWritableRecursiveSync(path.join(targetPath, entry));
    }

    return;
  }

  try {
    chmodSync(targetPath, 0o600);
  } catch (cause) {
    if (getErrnoCode(cause) !== "ENOENT") {
      throw cause;
    }
  }
}

/** Remove a directory tree, relaxing read-only permissions and retrying transient filesystem errors. */
export async function removeDirWithRetry(targetPath: string): Promise<void> {
  try {
    await rm(targetPath, { force: true, maxRetries: 3, recursive: true, retryDelay: 50 });

    return;
  } catch (cause) {
    const code = getErrnoCode(cause);

    if (code === "ENOENT") {
      return;
    }

    if (code === undefined || !RETRYABLE_RM_CODES.has(code)) {
      throw cause;
    }
  }

  await makeWritableRecursive(targetPath);
  await rm(targetPath, { force: true, maxRetries: 5, recursive: true, retryDelay: 50 });
}

/**
 * Synchronously remove a directory tree, relaxing read-only permissions and retrying transient
 * errors.
 */
export function removeDirWithRetrySync(targetPath: string): void {
  try {
    rmSync(targetPath, { force: true, maxRetries: 3, recursive: true, retryDelay: 50 });

    return;
  } catch (cause) {
    const code = getErrnoCode(cause);

    if (code === "ENOENT") {
      return;
    }

    if (code === undefined || !RETRYABLE_RM_CODES.has(code)) {
      throw cause;
    }
  }

  makeWritableRecursiveSync(targetPath);
  rmSync(targetPath, { force: true, maxRetries: 5, recursive: true, retryDelay: 50 });
}

function createTempDirHandle(resolvedPath: string): TempDir {
  let removed = false;

  const remove = async (): Promise<void> => {
    if (removed) {
      return;
    }

    await removeDirWithRetry(resolvedPath);
    removed = true;
  };

  const removeSync = (): void => {
    if (removed) {
      return;
    }

    removeDirWithRetrySync(resolvedPath);
    removed = true;
  };

  return {
    path: resolvedPath,
    remove,
    removeSync,
    [Symbol.asyncDispose]: remove,
    [Symbol.dispose]: removeSync
  };
}

/**
 * Create a disposable temporary directory backed by `AsyncDisposable` and `Disposable`. Bind the
 * return value with `await using` or `using` so cleanup runs even on thrown errors.
 */
export async function createTempDir(
  prefixOrOptions?: string | CreateTempDirOptions
): Promise<TempDir> {
  const { parentDir, prefix, resolveRealpath } = normalizeOptions(prefixOrOptions);
  await mkdir(parentDir, { recursive: true });
  const createdPath = await mkdtemp(path.join(parentDir, prefix));
  const resolvedPath = resolveRealpath ? await realpath(createdPath) : createdPath;

  return createTempDirHandle(resolvedPath);
}

/**
 * Synchronously create a disposable temporary directory backed by `Disposable` and
 * `AsyncDisposable`. Bind the return value with `using` or `await using` so cleanup runs even on
 * thrown errors.
 */
export function createTempDirSync(prefixOrOptions?: string | CreateTempDirOptions): TempDir {
  const { parentDir, prefix, resolveRealpath } = normalizeOptions(prefixOrOptions);
  mkdirSync(parentDir, { recursive: true });
  const createdPath = mkdtempSync(path.join(parentDir, prefix));
  const resolvedPath = resolveRealpath ? realpathSync.native(createdPath) : createdPath;

  return createTempDirHandle(resolvedPath);
}
