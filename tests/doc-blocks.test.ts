import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { createRepo, git, makeTempDir, write } from "./helpers.ts";

const script = path.resolve(
  import.meta.dirname,
  "../skills/internal/documentation-standards/scripts/doc-blocks.ts"
);

function docBlocks(root: string, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, script, ...args], { cwd: root });

  return {
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    stdout: result.stdout.toString()
  };
}

describe("Doc block listing", () => {
  it.each(["plain.md", "my notes.md", "café.md", 'say "hi".md'])(
    "lists the changed block of a tracked file named %s",
    (name) => {
      const root = createRepo(makeTempDir("doc-blocks"), { [name]: "Kept.\n\nOld text.\n" });
      write(root, name, "Kept.\n\nNew text here.\n");

      const listed = {
        exitCode: 0,
        stderr: "",
        stdout: `    3  ${name}:3  New text here.\n1 blocks, 3 words\n`
      };

      expect(docBlocks(root, "HEAD")).toStrictEqual(listed);

      git(root, ["commit", "-am", "change"]);
      expect(docBlocks(root, "HEAD~1", "HEAD")).toStrictEqual(listed);
    }
  );

  it("reads an added line that starts with ++ as content, not as a file header", () => {
    const root = createRepo(makeTempDir("doc-blocks"), {
      "plain.md": "Old start.\n\nKept.\n\nOld end.\n"
    });

    write(root, "plain.md", "++ added start here\n\nKept.\n\nNew end.\n");

    expect(docBlocks(root, "HEAD")).toStrictEqual({
      exitCode: 0,
      stderr: "",
      stdout: [
        "    3  plain.md:1  ++ added start here",
        "    2  plain.md:5  New end.",
        "2 blocks, 5 words\n"
      ].join("\n")
    });
  });

  it("finds the docstring after a Python string that closes and reopens on one line", () => {
    const root = createRepo(makeTempDir("doc-blocks"), { "README.md": "Kept.\n" });

    write(
      root,
      "store.py",
      [
        'QUERY = """',
        "SELECT * FROM t",
        '""" + where + """',
        "ORDER BY dt",
        '"""',
        "",
        "def run():",
        '    """Run it."""',
        "    return QUERY",
        ""
      ].join("\n")
    );

    expect(docBlocks(root, "HEAD")).toStrictEqual({
      exitCode: 0,
      stderr: "",
      stdout: "    2  store.py:8  return QUERY\n1 blocks, 2 words\n"
    });
  });

  it("lists Python docstrings but not triple-quoted strings that start after code", () => {
    const root = createRepo(makeTempDir("doc-blocks"), { "README.md": "Kept.\n" });

    write(
      root,
      "queries.py",
      [
        'LABEL = """one line"""',
        'SQL = """',
        "SELECT 1",
        '"""',
        "",
        "def is_docstring(line):",
        '    """Check the first characters."""',
        `    return line.startswith('"""')  # not """`,
        "",
        "def run():",
        '    """',
        "    Run the query.",
        '    """',
        ""
      ].join("\n")
    );

    expect(docBlocks(root, "HEAD")).toStrictEqual({
      exitCode: 0,
      stderr: "",
      stdout: [
        '    4  queries.py:7  return line.startswith(\'"""\')  # not """',
        "    3  queries.py:11-13  ",
        "2 blocks, 7 words\n"
      ].join("\n")
    });
  });
});
