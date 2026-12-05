import { chmodSync, existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { createTempDir, createTempDirSync } from "../packages/kit/src/temp.ts";

describe("@monke-together-strong/kit/temp", () => {
  it("relaxes read-only files and directories during async and sync cleanup without following symlinks", async () => {
    await using externalTargetDir = await createTempDir("kit-symlink-target");
    const externalFile = path.join(externalTargetDir.path, "keep.txt");
    writeFileSync(externalFile, "untouched", "utf-8");
    chmodSync(externalFile, 0o444);

    let asyncDirPath: string;
    {
      await using dir = await createTempDir("kit-readonly-async");
      asyncDirPath = dir.path;
      const lockedSubdir = path.join(dir.path, "locked");
      const lockedFile = path.join(lockedSubdir, "secret.txt");
      mkdirSync(lockedSubdir);
      writeFileSync(lockedFile, "locked", "utf-8");
      symlinkSync(externalFile, path.join(lockedSubdir, "external-link"));
      chmodSync(lockedFile, 0o444);
      chmodSync(lockedSubdir, 0o555);
    }

    expect(existsSync(asyncDirPath)).toBeFalsy();

    let syncDirPath: string;
    {
      using dir = createTempDirSync("kit-readonly-sync");
      syncDirPath = dir.path;
      const lockedSubdir = path.join(dir.path, "locked");
      const lockedFile = path.join(lockedSubdir, "secret.txt");
      mkdirSync(lockedSubdir);
      writeFileSync(lockedFile, "locked", "utf-8");
      symlinkSync(externalFile, path.join(lockedSubdir, "external-link"));
      chmodSync(lockedFile, 0o444);
      chmodSync(lockedSubdir, 0o555);
    }

    expect(existsSync(syncDirPath)).toBeFalsy();
    expect(existsSync(externalFile)).toBeTruthy();
    expect(lstatSync(externalFile).mode % 0o1000).toBe(0o444);
  });

  it("supports idempotent remove and removeSync calls", async () => {
    await using dir = await createTempDir({ prefix: "kit-idempotent_" });
    const dirPath = dir.path;
    expect(path.basename(dirPath)).toMatch(/^kit-idempotent_[^_-]/u);

    await dir.remove();
    expect(existsSync(dirPath)).toBeFalsy();

    await expect(dir.remove()).resolves.toBeUndefined();
    expect(() => {
      dir.removeSync();
    }).not.toThrow();
  });

  it.each(["remove", "removeSync"] as const)(
    "preserves a replacement directory after %s releases its path",
    async (release) => {
      using parent = createTempDirSync();
      await using dir = await createTempDir({ parentDir: parent.path });
      await dir[release]();

      mkdirSync(dir.path);
      const replacementFile = path.join(dir.path, "replacement.txt");
      writeFileSync(replacementFile, "keep");

      await dir.remove();
      dir.removeSync();

      expect(existsSync(replacementFile)).toBeTruthy();
    }
  );
});
