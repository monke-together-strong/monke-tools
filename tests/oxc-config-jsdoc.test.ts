import { describe, expect, it } from "vite-plus/test";

import { lintFiles } from "./oxlint-fixtures.ts";

describe("oxc-config JSDoc rules", () => {
  it("reports undefined names in JSDoc tags and inline links", () => {
    const lint = lintFiles(
      {
        "src/link.ts": `/** Wraps {@link MissingLink}. */
export const link = 1;
`,
        "src/tag.ts": `/** @param {MissingTag} value */
export const tag = (value: number) => value;
`,
        "src/untagged.ts": `/** Wraps a MissingName. */
export const untagged = 1; // @MissingName
`
      },
      // The wrapped plugin still exposes the rules it does not replace.
      { rules: { "jsdoc-js/check-tag-names": "error" } }
    );

    const undefinedTypes = (file: string) =>
      lint
        .forFile(file)
        .filter(({ code }) => code === "jsdoc-js(no-undefined-types)")
        .map(({ message }) => message);

    expect(undefinedTypes("src/link.ts")).toStrictEqual(["The type 'MissingLink' is undefined."]);
    expect(undefinedTypes("src/tag.ts")).toStrictEqual(["The type 'MissingTag' is undefined."]);
    expect(undefinedTypes("src/untagged.ts")).toStrictEqual([]);
  });
});
