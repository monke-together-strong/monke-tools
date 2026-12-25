import ts from "typescript";
import { describe, expect, it } from "vite-plus/test";

describe("TypeScript dev dependency", () => {
  it("installs the TypeScript 6 compiler API that typescript-eslint loads", () => {
    expect(ts.version).toMatch(/^6\./u);
  });
});
