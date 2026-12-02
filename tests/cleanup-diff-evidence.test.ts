import { ok } from "node:assert/strict";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { inspectMatchingMergeDiff } from "../src/cleanup-diff-evidence.ts";
import { readOnlyCleanupRuntime } from "../src/cleanup-eligibility.ts";
import { createRepo, git, makeTempDir, write } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

const MISMATCH = false;

function fixture(text = "new text\n") {
  const sandbox = makeTempDir("cleanup-diff", { parentDir: path.resolve("tmp"), realpath: false });

  const source = createRepo(path.join(sandbox, "source"), {
    "delete.txt": "delete me\n",
    "file.txt": "old text\n",
    "old-name.txt": "rename me\n",
    "run.sh": "exit 0\n"
  });

  const base = git(source, ["rev-parse", "HEAD"]);

  const applyChange = () => {
    write(source, "file.txt", text);
    writeFileSync(path.join(source, "binary.bin"), Buffer.from([0, 255, 1, 0]));
    write(source, "odd\npath.txt", "unusual path\n");
    write(source, "new-name.txt", "rename me\n");
    rmSync(path.join(source, "old-name.txt"));
    rmSync(path.join(source, "delete.txt"));
    chmodSync(path.join(source, "run.sh"), 0o755);
    git(source, ["add", "."]);
  };

  git(source, ["switch", "-c", "original"]);
  applyChange();
  git(source, ["commit", "-m", "original feature"]);
  const head = git(source, ["rev-parse", "HEAD"]);
  git(source, ["switch", "main"]);
  write(source, "base-only.txt", "unrelated main advancement\n");
  git(source, ["add", "."]);
  git(source, ["commit", "-m", "advance main"]);
  applyChange();
  git(source, ["commit", "-m", "land amended feature"]);
  const merge = git(source, ["rev-parse", "HEAD"]);
  const runtime = readOnlyCleanupRuntime(createTestRuntime({ cwd: source }));

  return { base, head, merge, runtime, source };
}

describe("complete merged change evidence", () => {
  it("matches complete path/object/mode changes despite unrelated base advancement and diff configuration", () => {
    const f = fixture();
    git(f.source, ["config", "diff.renames", "copies"]);
    git(f.source, ["config", "diff.relative", "true"]);
    git(f.source, ["config", "diff.external", "false"]);
    git(f.source, ["config", "diff.ignoreSubmodules", "all"]);
    const diff = inspectMatchingMergeDiff(f.runtime, f.source, f.head, f.merge, f.merge);
    ok(diff !== undefined && diff !== null && diff !== false, "Expected a matching complete diff");
    expect(diff.changeHash).toMatch(/^[\da-f]{64}$/u);

    const rewriteMessage = (commit: string) =>
      git(f.source, ["commit-tree", `${commit}^{tree}`, "-p", `${commit}^1`, "-m", "new message"]);

    const rewrittenMerge = rewriteMessage(f.merge);
    expect(
      inspectMatchingMergeDiff(
        f.runtime,
        f.source,
        rewriteMessage(f.head),
        rewrittenMerge,
        rewrittenMerge
      )
    ).toStrictEqual(diff);
    const other = fixture("different landed bytes\n");

    const distinct = inspectMatchingMergeDiff(
      other.runtime,
      other.source,
      other.head,
      other.merge,
      other.merge
    );

    ok(distinct !== null && distinct !== false);
    expect(distinct.changeHash).not.toBe(diff.changeHash);
    expect(diff).toMatchObject({
      mergeBase: f.base,
      mergeParent: git(f.source, ["rev-parse", `${f.merge}^1`])
    });
  });

  it.each(["whitespace", "binary", "mode", "path", "extra-change", "starting bytes"] as const)(
    "rejects a landed %s difference",
    (kind) => {
      const f = fixture();
      let parent = `${f.merge}^1`;

      switch (kind) {
        case "starting bytes": {
          git(f.source, ["switch", "--detach", parent]);
          write(f.source, "file.txt", "different starting bytes\n");
          git(f.source, ["commit", "-am", "change the landing base"]);
          parent = git(f.source, ["rev-parse", "HEAD"]);
          git(f.source, ["switch", "--detach", f.merge]);
          break;
        }

        case "whitespace": {
          write(f.source, "file.txt", "new  text\n");
          break;
        }

        case "binary": {
          writeFileSync(path.join(f.source, "binary.bin"), Buffer.from([0, 254, 1, 0]));
          break;
        }

        case "mode": {
          chmodSync(path.join(f.source, "run.sh"), 0o644);
          break;
        }

        case "path": {
          git(f.source, ["mv", "new-name.txt", "different-name.txt"]);
          break;
        }

        case "extra-change": {
          write(f.source, "extra.txt", "additional landed work\n");
          break;
        }

        default: {
          throw new Error("Unexpected diff variant");
        }
      }

      git(f.source, ["add", "."]);
      const tree = git(f.source, ["write-tree"]);
      const merge = git(f.source, ["commit-tree", tree, "-p", parent, "-m", "land the change"]);
      expect(inspectMatchingMergeDiff(f.runtime, f.source, f.head, merge, merge)).toBe(MISMATCH);
    }
  );

  it("distinguishes paths with different non-UTF-8 bytes", () => {
    const f = fixture();
    const blob = git(f.source, ["rev-parse", `${f.head}:file.txt`]);

    const addPath = (commit: string, byte: number) => {
      git(f.source, ["read-tree", commit]);

      const result = Bun.spawnSync(["git", "update-index", "-z", "--index-info"], {
        cwd: f.source,
        stdin: Buffer.concat([
          Buffer.from(`100644 ${blob}\t`),
          Buffer.from([byte]),
          Buffer.from(".txt\0")
        ])
      });

      expect(result.exitCode).toBe(0);
      const tree = git(f.source, ["write-tree"]);

      return git(f.source, ["commit-tree", tree, "-p", `${commit}^1`, "-m", "raw filename"]);
    };

    const merge = addPath(f.merge, 255);
    const head = addPath(f.head, 254);
    expect(inspectMatchingMergeDiff(f.runtime, f.source, head, merge, merge)).toBe(MISMATCH);
  });

  it("rejects a divergent merge even when its net change matches the landed change", () => {
    const f = fixture();
    git(f.source, ["switch", "-c", "side", f.base]);
    write(f.source, "side.txt", "side work\n");
    git(f.source, ["add", "."]);
    git(f.source, ["commit", "-m", "side"]);
    git(f.source, ["switch", "original"]);
    git(f.source, ["merge", "--no-ff", "-s", "ours", "side", "-m", "divergent merge"]);
    const head = git(f.source, ["rev-parse", "HEAD"]);
    expect(inspectMatchingMergeDiff(f.runtime, f.source, head, f.merge, f.merge)).toBe(MISMATCH);
  });

  it("does not accept two empty changes as completion proof", () => {
    const f = fixture();
    git(f.source, ["switch", "-c", "empty", f.base]);
    git(f.source, ["commit", "--allow-empty", "-m", "no work yet"]);
    const head = git(f.source, ["rev-parse", "HEAD"]);
    git(f.source, ["switch", "main"]);
    git(f.source, ["commit", "--allow-empty", "-m", "empty merge"]);
    const merge = git(f.source, ["rev-parse", "HEAD"]);
    expect(inspectMatchingMergeDiff(f.runtime, f.source, head, merge, merge)).toBe(MISMATCH);
  });

  it("remains unavailable for missing objects and shallow history", () => {
    const f = fixture();
    expect(
      inspectMatchingMergeDiff(f.runtime, f.source, f.head, f.merge, "a".repeat(40))
    ).toBeNull();
    writeFileSync(path.join(f.source, ".git/shallow"), `${f.base}\n`);
    expect(inspectMatchingMergeDiff(f.runtime, f.source, f.head, f.merge, f.merge)).toBeNull();
  });

  it("includes changed submodule commit IDs even when config hides submodule changes", () => {
    const f = fixture();
    git(f.source, ["config", "diff.ignoreSubmodules", "all"]);
    git(f.source, ["update-index", "--add", "--cacheinfo", `160000,${f.base},dependency`]);
    git(f.source, ["commit", "--amend", "--no-edit"]);
    const merge = git(f.source, ["rev-parse", "HEAD"]);
    expect(inspectMatchingMergeDiff(f.runtime, f.source, f.head, merge, merge)).toBe(MISMATCH);

    git(f.source, ["switch", "--detach", f.head]);

    const comparePin = (pin: string) => {
      git(f.source, ["update-index", "--add", "--cacheinfo", `160000,${pin},dependency`]);
      git(f.source, ["commit", "--amend", "--no-edit"]);
      const head = git(f.source, ["rev-parse", "HEAD"]);

      return inspectMatchingMergeDiff(f.runtime, f.source, head, merge, merge);
    };

    expect(comparePin(f.head)).toBe(MISMATCH);
    expect(comparePin(f.base)).toMatchObject({ mergeBase: f.base });
  });
});
