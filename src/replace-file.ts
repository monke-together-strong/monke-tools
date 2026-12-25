import { renameSync, rmSync, writeFileSync } from "node:fs";

/** Readers see either the previous file or the complete replacement. */
export function replaceFile(file: string, contents: string, mode?: number) {
  // An unpredictable name and an exclusive write never follow an existing link.
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;

  try {
    writeFileSync(temporary, contents, { flag: "wx", mode });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}
