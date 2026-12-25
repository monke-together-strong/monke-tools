import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Atomically replace a file that only its owner can read, creating its directory if needed. */
export function replacePrivateFile(file: string, contents: string) {
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  mkdirSync(path.dirname(file), { recursive: true });

  try {
    writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}
