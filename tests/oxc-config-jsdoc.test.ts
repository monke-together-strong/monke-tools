import { describe, expect, it } from "vite-plus/test";

import { lintFiles } from "./oxlint-fixtures.ts";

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
});
