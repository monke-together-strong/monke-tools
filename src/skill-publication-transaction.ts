import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, rmdirSync } from "node:fs";
import path from "node:path";

import { errorMessage, MonkeError, ThrownValueSchema } from "./errors.ts";
import { containsPath } from "./path-identity.ts";
import { getMonkeHome } from "./runtime.ts";
import type { Runtime } from "./types.ts";

/** Retain exact entries (including aliases) until registry and target publication finish. */
export async function withSkillPublicationTransaction<T>(
  runtime: Runtime,
  paths: string[],
  publish: () => Promise<T> | T,
  withSnapshotLocks?: (recover: () => Promise<void>) => Promise<void>
) {
  const recoveryRoot = getMonkeHome(runtime);
  mkdirSync(recoveryRoot, { recursive: true });
  const recovery = mkdtempSync(path.join(recoveryRoot, ".monke-adopt-recovery-"));

  // Two spellings of one path would each count as the other's parent, leaving it without a snapshot.
  const roots = [...new Set(paths.map((item) => path.resolve(item)))].filter(
    (item, index, all) =>
      !all.some((parent, parentIndex) => parentIndex !== index && containsPath(parent, item))
  );

  const missingParents = new Set<string>();
  const snapshots: { backup: string; original: string; present: boolean }[] = [];

  const capture = async () => {
    for (const [index, original] of roots.entries()) {
      let parent = path.dirname(original);

      while (!existsSync(parent)) {
        missingParents.add(parent);
        parent = path.dirname(parent);
      }

      const backup = path.join(recovery, String(index));
      const present = Boolean(lstatSync(original, { throwIfNoEntry: false }));

      if (present) {
        cpSync(original, backup, { recursive: true, verbatimSymlinks: true });
      }

      snapshots.push({ backup, original, present });
    }

    await Bun.write(path.join(recovery, "recovery.json"), JSON.stringify(snapshots, null, 2));
  };

  try {
    await (withSnapshotLocks ? withSnapshotLocks(capture) : capture());
  } catch (cause) {
    rmSync(recovery, { recursive: true });
    throw cause;
  }

  let result;

  try {
    result = await publish();
  } catch (cause) {
    const failures: string[] = [];

    const restore = () => {
      for (const { backup, original, present } of snapshots.toReversed()) {
        try {
          rmSync(original, { force: true, recursive: true });

          if (present) {
            mkdirSync(path.dirname(original), { recursive: true });
            cpSync(backup, original, { recursive: true, verbatimSymlinks: true });
          }
        } catch (restoreCause) {
          failures.push(`${original}: ${errorMessage(ThrownValueSchema.parse(restoreCause))}`);
        }
      }

      for (const parent of [...missingParents].toSorted((a, b) => b.length - a.length)) {
        try {
          rmdirSync(parent);
        } catch {
          // Keep nonempty parents, including anything created by another writer.
        }
      }
    };

    try {
      if (withSnapshotLocks) {
        await withSnapshotLocks(() => {
          restore();

          return Promise.resolve();
        });
      } else {
        restore();
      }
    } catch (restoreCause) {
      failures.push(errorMessage(ThrownValueSchema.parse(restoreCause)));
    }

    if (failures.length > 0) {
      throw new MonkeError(
        `${errorMessage(ThrownValueSchema.parse(cause))}\nRestoration failed:\n${failures.join("\n")}\nRecovery copies retained at ${recovery} (see recovery.json)`,
        { cause }
      );
    }

    rmSync(recovery, { recursive: true });
    throw cause;
  }

  try {
    rmSync(recovery, { recursive: true });
  } catch (cause) {
    runtime.writeStderr(
      `Skills published successfully; could not remove recovery files at ${recovery}: ${errorMessage(ThrownValueSchema.parse(cause))}\n`
    );
  }

  return result;
}
