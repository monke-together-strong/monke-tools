import { ok, strictEqual } from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  inspectDefaultTree,
  inspectPendingWork,
  provePendingWork,
  readDefaultHistory
} from "../src/cleanup-pending-work.ts";
import { isPnpmBootstrapDeletion } from "../src/cleanup-pnpm-bootstrap.ts";
import { readOnlyCleanupRuntime } from "../src/cleanup-reads.ts";
import type { Runtime } from "../src/types.ts";
import { createRepo, git, makeTempDir, write } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

// Raw text fixtures preserve the exact pnpm bytes required by this recognizer.
const before = readFileSync(
  new URL("fixtures/cleanup-pnpm-bootstrap-before.txt", import.meta.url),
  "utf-8"
);

const after = readFileSync(
  new URL("fixtures/cleanup-pnpm-bootstrap-after.txt", import.meta.url),
  "utf-8"
);

const manifest = { packageManager: "pnpm@12.1.0" };

function fixture(files: Record<string, string> = { "a.txt": "old a\n", "b.txt": "old b\n" }) {
  const sandbox = makeTempDir("cleanup-pending", {
    parentDir: path.resolve("tmp"),
    realpath: false
  });

  const source = createRepo(path.join(sandbox, "source"), files);
  const head = git(source, ["rev-parse", "HEAD"]);
  const root = path.join(sandbox, "member");
  git(source, ["worktree", "add", "-b", "member", root, head]);
  const runtime = readOnlyCleanupRuntime(createTestRuntime({ cwd: source }));

  const commit = () => {
    git(source, ["add", "."]);
    git(source, ["commit", "-m", "advance default"]);

    return git(source, ["rev-parse", "HEAD"]);
  };

  const proof = () => {
    const pending = inspectPendingWork(runtime, root, head);
    ok(pending, "Expected supported pending work");

    return provePendingWork(
      runtime,
      source,
      root,
      head,
      git(source, ["rev-parse", "HEAD"]),
      pending
    );
  };

  return { commit, head, proof, root, runtime, source };
}

function looseObject(source: string, id: string) {
  return path.join(source, ".git", "objects", id.slice(0, 2), id.slice(2));
}

describe("cleanup preservation proofs", () => {
  describe("pending work preservation", () => {
    it("finds one forward commit preserving the complete bundle, including deleted directories, renames, modes and symlinks", () => {
      const f = fixture({
        "a.txt": "old a\n",
        "b.txt": "old b\n",
        "nested/deleted.txt": "gone\n",
        "run.sh": "exit 0\n"
      });

      for (const root of [f.source, f.root]) {
        write(root, "a.txt", "new a\n");
        write(root, "renamed.txt", "old b\n");
        rmSync(path.join(root, "b.txt"));
        rmSync(path.join(root, "nested"), { recursive: true });
        write(root, "run.sh", "exit 1\n");
        chmodSync(path.join(root, "run.sh"), 0o755);
        symlinkSync("a.txt", path.join(root, "link"));
      }

      const witness = f.commit();
      git(f.root, ["add", "a.txt", "renamed.txt", "b.txt"]);
      expect(f.proof()).toMatchObject({ kind: "forward-bundle", witness });
      const link = path.join(f.root, "link");
      rmSync(link);
      symlinkSync("renamed.txt", link);
      expect(f.proof()).toBe(false);
      rmSync(link);
      symlinkSync("a.txt", link);
      chmodSync(path.join(f.root, "run.sh"), 0o644);
      expect(f.proof()).toBe(false);
    });

    it("treats witness paths literally, including names that look like exclusion pathspecs", () => {
      const name = ":(exclude)a.txt";
      const f = fixture({ "a.txt": "old\n", [name]: "keep this file\n" });
      rmSync(path.join(f.root, name));
      write(f.source, "a.txt", "advance default\n");
      f.commit();
      expect(f.proof()).toBe(false);
      rmSync(path.join(f.source, name));
      const witness = f.commit();
      expect(f.proof()).toMatchObject({ kind: "forward-bundle", witness });
    });

    it("rejects separate witnesses and content found only before HEAD", () => {
      const f = fixture();
      write(f.source, "a.txt", "new a\n");
      f.commit();
      write(f.source, "a.txt", "old a\n");
      write(f.source, "b.txt", "new b\n");
      f.commit();
      write(f.root, "a.txt", "new a\n");
      write(f.root, "b.txt", "new b\n");
      expect(f.proof()).toBe(false);
      git(f.root, ["reset", "--hard", "main"]);
      write(f.root, "a.txt", "new a\n");
      const head = git(f.root, ["rev-parse", "HEAD"]);
      const pending = inspectPendingWork(f.runtime, f.root, head);
      ok(pending);
      expect(provePendingWork(f.runtime, f.source, f.root, head, head, pending)).toBe(false);
    });

    it("records the newest preserving commit without a Git process per commit", () => {
      const f = fixture();
      write(f.root, "a.txt", "pending\n");
      const pending = inspectPendingWork(f.runtime, f.root, f.head);
      ok(pending);
      let processes = 0;

      const counted: Runtime = {
        ...f.runtime,
        exec(...args) {
          processes += 1;

          return f.runtime.exec(...args);
        }
      };

      const prove = () => {
        processes = 0;
        const defaultHead = git(f.source, ["rev-parse", "HEAD"]);
        const result = provePendingWork(counted, f.source, f.root, f.head, defaultHead, pending);

        return { processes, result };
      };

      write(f.source, "a.txt", "pending\n");
      f.commit();
      const near = prove();
      write(f.source, "b.txt", "new b\n");
      const witness = f.commit();

      // Same content under another mode must not cost an exact check per commit.
      chmodSync(path.join(f.source, "a.txt"), 0o755);

      for (let i = 0; i < 8; i += 1) {
        write(f.source, "b.txt", `later ${i}\n`);
        f.commit();
      }

      const far = prove();
      expect(far.result).toMatchObject({ kind: "forward-bundle", witness });
      expect(far.processes).toBe(near.processes);
    });

    it("does not trust a commit that only appears to preserve pending work", () => {
      const f = fixture();
      write(f.root, "a.txt", "pending\n");
      const pending = inspectPendingWork(f.runtime, f.root, f.head);
      const [entry] = pending?.paths ?? [];
      ok(pending && entry?.head && entry.disk);
      const change = `:100644 100644 ${entry.head.oid} ${entry.disk.oid} M`;
      write(f.source, "b.txt", "unrelated\n");
      const commit = f.commit();
      let forged = 0;

      const misleading: Runtime = {
        ...f.runtime,
        exec(command, args, options) {
          if (!args?.includes("diff-tree")) {
            return f.runtime.exec(command, args, options);
          }

          forged += 1;

          return { exitCode: 0, stderr: "", stdout: `${commit}\0${change}\0a.txt\0` };
        }
      };

      expect(provePendingWork(misleading, f.source, f.root, f.head, commit, pending)).toBe(false);
      expect(forged).toBe(1);
    });

    it("matches unusual names and paths that were a directory or submodule in other commits", () => {
      const names = [" lead", "-dash", "co:lon", "new\nline", 'quo"te', "tab\there", "ünï/ç.txt"];
      const f = fixture({ "a.txt": "old\n", swap: "file\n" });

      for (const name of names) {
        write(f.source, name, `${name}\n`);
        write(f.root, name, `${name}\n`);
      }

      rmSync(path.join(f.root, "swap"));
      rmSync(path.join(f.source, "swap"));
      write(f.source, "swap/inner.txt", "directory\n");
      const witness = f.commit();
      rmSync(path.join(f.source, "swap"), { recursive: true });
      git(f.source, ["rm", "--cached", "swap/inner.txt"]);
      git(f.source, ["update-index", "--add", "--cacheinfo", `160000,${f.head},swap`]);
      git(f.source, ["commit", "-m", "submodule"]);
      expect(f.proof()).toMatchObject({ kind: "forward-bundle", witness });
    });

    it("proves without reading blobs that a partial clone lacks", () => {
      const f = fixture();
      write(f.root, "a.txt", "pending\n");
      write(f.source, "a.txt", "pending\n");
      const witness = f.commit();
      write(f.source, "a.txt", "later\n");
      f.commit();

      for (const spec of [`${witness}:a.txt`, "HEAD:a.txt"]) {
        rmSync(looseObject(f.source, git(f.source, ["rev-parse", spec])));
      }

      expect(f.proof()).toMatchObject({ kind: "forward-bundle", witness });
    });

    it("reports unavailable evidence when a commit between HEAD and the default branch is unreadable", () => {
      const f = fixture();
      write(f.root, "a.txt", "pending\n");
      write(f.source, "b.txt", "first\n");
      f.commit();
      write(f.source, "b.txt", "second\n");
      const unreadable = f.commit();
      write(f.source, "b.txt", "third\n");
      f.commit();
      expect(f.proof()).toBe(false);
      // The commit-graph lets Git list the commit without its object.
      git(f.source, ["commit-graph", "write", "--reachable"]);
      rmSync(looseObject(f.source, unreadable));
      expect(f.proof()).toBeNull();
    });

    it("rejects staged content distinct from both HEAD and disk, intent-to-add, and hidden index entries", () => {
      const f = fixture();
      write(f.root, "a.txt", "staged\n");
      git(f.root, ["add", "a.txt"]);
      write(f.root, "a.txt", "unstaged\n");
      expect(inspectPendingWork(f.runtime, f.root, f.head)).toBeNull();
      git(f.root, ["reset", "--hard"]);
      write(f.root, "intent.txt", "intent\n");
      git(f.root, ["add", "--intent-to-add", "intent.txt"]);
      expect(inspectPendingWork(f.runtime, f.root, f.head)).toBeNull();
      git(f.root, ["reset", "--hard"]);
      git(f.root, ["update-index", "--assume-unchanged", "a.txt"]);
      write(f.root, "b.txt", "visible change\n");
      expect(inspectPendingWork(f.runtime, f.root, f.head)).toBeNull();
    });

    it("fingerprints changes with the same porcelain status and detects executable changes despite local config", () => {
      const f = fixture();
      write(f.root, "a.txt", "first\n");
      const first = inspectPendingWork(f.runtime, f.root, f.head);
      write(f.root, "a.txt", "second\n");
      const second = inspectPendingWork(f.runtime, f.root, f.head);
      ok(first && second);
      expect(first.fingerprint).not.toBe(second.fingerprint);
      git(f.root, ["config", "core.fileMode", "false"]);
      chmodSync(path.join(f.root, "b.txt"), 0o755);
      expect(
        inspectPendingWork(f.runtime, f.root, f.head)?.paths.find((entry) => entry.path === "b.txt")
          ?.disk?.mode
      ).toBe("100755");
    });

    it("rejects paths beneath symlinks and invalid UTF-8 filenames", () => {
      const f = fixture({ "a.txt": "old\n", "nested/file": "data\n" });
      rmSync(path.join(f.root, "nested"), { recursive: true });
      symlinkSync(f.source, path.join(f.root, "nested"));
      expect(inspectPendingWork(f.runtime, f.root, f.head)).toBeNull();
      git(f.root, ["reset", "--hard"]);
      // macOS rejects invalid UTF-8 disk names; put the actual raw filename in a Git tree.
      const blob = git(f.source, ["rev-parse", "HEAD:a.txt"]);

      const invalidTree = Bun.spawnSync(["git", "mktree", "-z"], {
        cwd: f.source,
        stdin: Buffer.concat([Buffer.from(`100644 blob ${blob}\tbad-`), Buffer.from([255, 0])])
      });

      expect(invalidTree.exitCode).toBe(0);

      const invalidHead = git(f.source, [
        "commit-tree",
        invalidTree.stdout.toString().trim(),
        "-m",
        "raw invalid filename"
      ]);

      write(f.root, "a.txt", "pending\n");
      expect(inspectPendingWork(f.runtime, f.root, invalidHead)).toBeNull();
    });

    it("rejects an unresolved merge index", () => {
      const f = fixture();
      write(f.root, "a.txt", "member edit\n");
      git(f.root, ["add", "."]);
      git(f.root, ["commit", "-m", "member edit"]);
      write(f.source, "a.txt", "default edit\n");
      f.commit();
      expect(() => git(f.root, ["merge", "main"])).toThrow(/CONFLICT/u);
      expect(inspectPendingWork(f.runtime, f.root, git(f.root, ["rev-parse", "HEAD"]))).toBeNull();
    });

    it("requires pnpm to be the only dirty path and rejects staged/disk disagreement", () => {
      const f = fixture({ "package.json": JSON.stringify(manifest), "pnpm-lock.yaml": before });
      write(f.root, "pnpm-lock.yaml", after);
      expect(f.proof()).toMatchObject({ kind: "pnpm-bootstrap", witness: null });
      write(f.root, "work.txt", "unpreserved work\n");
      strictEqual(f.proof(), false);
      rmSync(path.join(f.root, "work.txt"));
      write(f.root, "pnpm-lock.yaml", `${before}\n`);
      git(f.root, ["add", "pnpm-lock.yaml"]);
      write(f.root, "pnpm-lock.yaml", after);
      expect(inspectPendingWork(f.runtime, f.root, f.head)).toBeNull();
    });
  });

  describe("exact pnpm bootstrap deletion", () => {
    it.each([
      [after, before, manifest],
      [before, `${after}\n`, manifest],
      [before, after.replace("specifier: 1.0.0", "specifier: 2.0.0"), manifest],
      [before, after, { packageManager: "pnpm@12.0.0" }],
      [
        before.replace("packageManagerDependencies:", "dependencies:"),
        after.replace("packageManagerDependencies:", "dependencies:"),
        manifest
      ],
      [before.replace("---\n", ""), after.replace("---\n", ""), manifest],
      [
        `---\nlockfileVersion: '9.0'\n\nimporters: {}\n${before}`,
        `---\nlockfileVersion: '9.0'\n\nimporters: {}\n${after}`,
        manifest
      ]
    ])("rejects reverse, application, version, importer, and document changes", (a, b, pin) => {
      expect(isPnpmBootstrapDeletion(a, b, pin)).toBe(false);
    });
  });

  it("prevents replacement objects from making a unique HEAD tree equal default history", async () => {
    const f = fixture();
    write(f.root, "a.txt", "unique committed work\n");
    git(f.root, ["add", "."]);
    git(f.root, ["commit", "-m", "unique"]);
    const head = git(f.root, ["rev-parse", "HEAD"]);
    git(f.source, ["replace", head, f.head]);
    expect(git(f.source, ["rev-parse", `${head}^{tree}`])).toBe(
      git(f.source, ["rev-parse", `${f.head}^{tree}`])
    );
    const history = await readDefaultHistory(f.runtime, f.source, f.head);
    expect(history).not.toBeNull();
    await expect(inspectDefaultTree(f.runtime, f.source, head, history)).resolves.toBe(false);
  });

  it("includes path and mode in whole tree equality and records the historical witness", async () => {
    const f = fixture();
    git(f.root, ["commit", "--allow-empty", "-m", "different commit same tree"]);
    const head = git(f.root, ["rev-parse", "HEAD"]);
    write(f.source, "a.txt", "later change\n");
    const latest = f.commit();
    const history = await readDefaultHistory(f.runtime, f.source, latest);
    await expect(inspectDefaultTree(f.runtime, f.source, head, history)).resolves.toStrictEqual({
      tree: git(f.root, ["rev-parse", "HEAD^{tree}"]),
      witness: f.head
    });
    chmodSync(path.join(f.root, "b.txt"), 0o755);
    git(f.root, ["add", "."]);
    git(f.root, ["commit", "-m", "unique mode"]);
    await expect(
      inspectDefaultTree(f.runtime, f.source, git(f.root, ["rev-parse", "HEAD"]), history)
    ).resolves.toBe(false);
  });
});
