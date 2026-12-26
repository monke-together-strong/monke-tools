import { MonkeError } from "./errors.ts";
import { acquireGlobalLock } from "./runtime.ts";
import type { LockRelease, LockWait } from "./runtime.ts";
import type { Runtime } from "./types.ts";

/**
 * The Monke global lock as shared by the concurrent repo tasks of one Session materialization. It
 * is free only while every running task is inside `releaseDuring`, so each task can treat the rest
 * of its work as exclusive.
 */
export class MaterializationLock {
  #heldThroughout = false;
  #lock: LockRelease | undefined;
  #lost: Error | undefined;
  #regaining: Promise<void> | undefined;
  #tasksInside = 0;
  #tasksOutside = 0;

  /**
   * Runs after the lock is regained, before any task continues: other commands may have changed
   * state.
   */
  onRegained: (() => void) | undefined;

  private constructor(
    private readonly runtime: Runtime,
    private readonly home: string
  ) {}

  static async use<T>(
    runtime: Runtime,
    home: string,
    wait: LockWait,
    callback: (lock: MaterializationLock) => Promise<T>
  ) {
    const lock = new MaterializationLock(runtime, home);
    lock.#lock = await acquireGlobalLock(runtime, home, wait);

    try {
      return await callback(lock);
    } finally {
      lock.release();
    }
  }

  /** Throws why the lock could not be regained, or that another command took it. */
  assertHeld() {
    if (this.#lost) {
      throw this.#lost;
    }

    if (!this.#lock) {
      throw new MonkeError("Session materialization needs the global lock it released");
    }

    this.#lock.ownership.assertHeld();
  }

  /** Make `releaseDuring` keep the lock, for a Session that has no other protection. */
  holdThroughout() {
    this.#heldThroughout = true;
  }

  /** Run one task's work that needs the lock. */
  async hold<T>(task: () => T | Promise<T>) {
    this.#tasksInside += 1;

    try {
      await this.ensureHeld();

      return await task();
    } finally {
      this.#tasksInside -= 1;
      this.releaseWhenUnused();
    }
  }

  /** From inside `hold`, let other mt commands run until the callback settles. */
  async releaseDuring<T>(callback: () => Promise<T>) {
    this.#tasksInside -= 1;
    this.#tasksOutside += 1;
    this.releaseWhenUnused();

    try {
      return await callback();
    } finally {
      this.#tasksOutside -= 1;
      this.#tasksInside += 1;
      await this.ensureHeld();
    }
  }

  private releaseWhenUnused() {
    if (!this.#heldThroughout && this.#tasksInside === 0 && this.#tasksOutside > 0) {
      this.release();
    }
  }

  private release() {
    this.#lock?.();
    this.#lock = undefined;
  }

  private async ensureHeld() {
    if (this.#lost) {
      throw this.#lost;
    }

    if (!this.#lock) {
      this.#regaining ??= this.regain();
      await this.#regaining;
    }
  }

  private async regain() {
    try {
      this.#lock = await acquireGlobalLock(this.runtime, this.home, "patient");
      this.onRegained?.();
    } catch (cause) {
      this.#lost = cause instanceof Error ? cause : new Error(String(cause));
      throw cause;
    } finally {
      this.#regaining = undefined;
    }
  }
}
