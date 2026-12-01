let sharedSleepArray: Int32Array | undefined;

export function isString(value: unknown): value is string {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Zero-dependency primitive check for string overloads and I/O boundaries.
  return typeof value === "string";
}

export function getErrnoCode(cause: unknown): string | undefined {
  if (cause instanceof Error && "code" in cause && isString(cause.code)) {
    return cause.code;
  }

  return undefined;
}

export function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function sleepSync(ms: number): void {
  if (ms <= 0) {
    return;
  }

  sharedSleepArray ??= new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(sharedSleepArray, 0, 0, ms);
}

export async function waitUntil(
  predicate: () => boolean,
  deadlineMs: number,
  intervalMs: number
): Promise<boolean> {
  if (predicate()) {
    return true;
  }

  const remainingMs = deadlineMs - Date.now();

  if (remainingMs <= 0) {
    return false;
  }

  await sleepAsync(Math.min(intervalMs, remainingMs));

  return await waitUntil(predicate, deadlineMs, intervalMs);
}
