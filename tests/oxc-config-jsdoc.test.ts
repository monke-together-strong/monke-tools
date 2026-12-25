import { createRequire } from "node:module";
import path from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import { lintFiles } from "./oxlint-fixtures.ts";

interface EslintConfig {
  readonly plugins: { readonly "jsdoc-js": { readonly rules: object } };
  readonly rules: { readonly "jsdoc-js/no-undefined-types": "error" };
}

interface EslintLinter {
  readonly verify: (source: string, config: EslintConfig) => readonly object[];
}

function undefinedTypes(lint: ReturnType<typeof lintFiles>, file: string) {
  return lint
    .forFile(file)
    .filter(({ code }) => code === "jsdoc-js(no-undefined-types)")
    .map(({ message }) => message);
}

describe("oxc-config JSDoc rules", () => {
  it("reports undefined names in JSDoc tags and inline links", () => {
    const lint = lintFiles(
      {
        "src/link.ts": `/** Wraps {@link MissingLink}. */
export const link = 1;
`,
        "src/tag.ts": `/** @param {MissingTag} value */
export const tag = (value: number) => value;
`
      },
      // The wrapped plugin still exposes the rules it does not replace.
      { rules: { "jsdoc-js/check-tag-names": "error" } }
    );

    expect(undefinedTypes(lint, "src/link.ts")).toStrictEqual([
      "The type 'MissingLink' is undefined."
    ]);
    expect(undefinedTypes(lint, "src/tag.ts")).toStrictEqual([
      "The type 'MissingTag' is undefined."
    ]);
  });

  it("does not carry a typedef from one file into the next", () => {
    const lint = lintFiles({
      "src/first.ts": `/** @typedef {number} Shared */

/** @param {Shared} value */
export const first = (value: number) => value;
`,
      "src/second.ts": `/** @typedef {number} Other */

/** @param {Shared} value */
export const second = (value: number) => value;
`
    });

    expect(undefinedTypes(lint, "src/first.ts")).toStrictEqual([]);
    expect(undefinedTypes(lint, "src/second.ts")).toStrictEqual([
      "The type 'Shared' is undefined."
    ]);
  });

  it("reports an unused typedef in a line comment", () => {
    const lint = lintFiles(
      {
        "src/typedef.ts": `/** Has no tag. */
export const typedef = 1;
//* @typedef {number} Unused
`
      },
      { rules: { "jsdoc-js/no-undefined-types": ["error", { checkUsedTypedefs: true }] } }
    );

    expect(undefinedTypes(lint, "src/typedef.ts")).toStrictEqual([
      "This typedef was not used within the file"
    ]);
  });

  it("skips files where no JSDoc comment has a tag or link", () => {
    // Upstream reports an invalid preferred type in every file it checks.
    const lint = lintFiles(
      {
        "src/plain.ts": `/** Has no tag. */
export const plain = 1;
`,
        "src/tagged.ts": `/** @see plain */
export const tagged = 1;
`
      },
      { settings: { jsdoc: { preferredTypes: { Foo: 123 } } } }
    );

    expect(undefinedTypes(lint, "src/plain.ts")).toStrictEqual([]);
    expect(undefinedTypes(lint, "src/tagged.ts")).not.toStrictEqual([]);
  });

  it("knows each file's own names when several files are linted", () => {
    // Oxlint reuses one rule context for every file, which breaks plugin versions that cache names by context.
    const names = ["First", "Second", "Third"];

    const lint = lintFiles(
      Object.fromEntries(
        names.map((name) => [
          `src/${name.toLowerCase()}.ts`,
          `interface ${name} {
  value: number;
}

/** Reads {@link ${name}}. */
export const read = (input: ${name}) => input.value;
`
        ])
      )
    );

    for (const name of names) {
      expect(undefinedTypes(lint, `src/${name.toLowerCase()}.ts`)).toStrictEqual([]);
    }
  });

  it("does not share parsed comments with other rules", () => {
    // The `require-example` fixer edits a parsed comment in a way that crashes `prefer-import-tag`.
    const lint = lintFiles(
      {
        "src/shared.ts": `/** @param {MissingFirst} value - First input. */
export function first(value: number) {
  return value;
}

/** @param {MissingSecond} value - Second input. */
export function second(value: number) {
  return value;
}
`
      },
      { rules: { "jsdoc-js/prefer-import-tag": "error", "jsdoc-js/require-example": "error" } }
    );

    expect(undefinedTypes(lint, "src/shared.ts")).toStrictEqual([
      "The type 'MissingFirst' is undefined.",
      "The type 'MissingSecond' is undefined."
    ]);
  });

  it("parses each JSDoc comment once per file", async () => {
    const presetRequire = createRequire(
      path.resolve(import.meta.dirname, "../packages/oxc-config/package.json")
    );

    const pluginRequire = createRequire(presetRequire.resolve("eslint-plugin-jsdoc"));

    const requireParser: (id: "@es-joy/jsdoccomment") => { parseComment: () => object } =
      pluginRequire;

    const requireEslint: (id: "eslint") => { Linter: new () => EslintLinter } = pluginRequire;

    // Spy before the wrapper loads, so that it wraps the spy.
    const parseComment = vi.spyOn(requireParser("@es-joy/jsdoccomment"), "parseComment");
    const { default: plugin } = await import("../packages/oxc-config/src/jsdoc-plugin.ts");
    const { Linter } = requireEslint("eslint");

    const source = [1, 2, 3, 4]
      .map((id) => `/** @param {Missing${id}} value */\nfunction read${id}(value) {}\n`)
      .join("");

    const messages = new Linter().verify(source, {
      plugins: { "jsdoc-js": plugin },
      rules: { "jsdoc-js/no-undefined-types": "error" }
    });

    expect(messages).toHaveLength(4);
    expect(parseComment).toHaveBeenCalledTimes(4);
  });
});
