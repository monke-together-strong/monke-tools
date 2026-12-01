import { spawnSync } from "node:child_process";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { createOxlintConfig } from "../packages/oxc-config/src/oxlint.ts";
import { makeTempDir, write } from "./helpers.ts";

const oxlint = path.resolve(import.meta.dirname, "../packages/oxc-config/node_modules/.bin/oxlint");

const oxlintReportSchema = z.object({
  diagnostics: z.array(z.object({ code: z.string(), filename: z.string() }))
});

// `vp test` sets VP_VERSION, which makes Oxlint expect a Vite+ config with a `lint` field.
const oxlintEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => key !== "VP_VERSION")
);

/**
 * Lint `source` as `relativePath` and return its `mts` and `no-abusive-eslint-disable` diagnostic
 * codes.
 */
function lintCodes(relativePath: string, source: string) {
  const root = makeTempDir("oxc-cleanup-rules");
  write(root, relativePath, source);

  const config = createOxlintConfig({
    options: { typeAware: false, typeCheck: false },
    root
  });

  write(root, "oxlint.config.mjs", `export default ${JSON.stringify(config)};\n`);

  const result = spawnSync(oxlint, ["-c", "oxlint.config.mjs", "-f", "json", relativePath], {
    cwd: root,
    encoding: "utf-8",
    env: oxlintEnv,
    timeout: 20_000
  });

  return oxlintReportSchema
    .parse(JSON.parse(result.stdout))
    .diagnostics.map(({ code }) => code)
    .filter((code) => code.startsWith("mts(") || code.includes("no-abusive-eslint-disable"));
}

function countOf(codes: readonly string[], code: string) {
  return codes.filter((candidate) => candidate === code).length;
}

describe("oxc-config test cleanup rules", () => {
  it.each([
    ["named fs import", `import { mkdtempSync } from "node:fs";\nmkdtempSync("/tmp/x-");\n`],
    ["promises import", `import { mkdtemp } from "fs/promises";\nawait mkdtemp("/tmp/x-");\n`],
    ["default fs import", `import fs from "node:fs";\nfs.mkdtempSync("/tmp/x-");\n`],
    ["namespace fs import", `import * as fs from "fs";\nfs.mkdtemp("/tmp/x-", () => {});\n`],
    ["fs.promises member", `import fs from "node:fs";\nawait fs.promises.mkdtemp("/tmp/x-");\n`],
    ["Effect non-scoped temp dir", `declare const fs: any;\nfs.makeTempDirectory();\n`]
  ])("reports raw temp dirs in tests: %s", (_label, source) => {
    expect(countOf(lintCodes("tests/input.test.ts", source), "mts(no-raw-temp-dir)")).toBe(1);
  });

  it("accepts scoped and disposable temp dirs and ignores production code", () => {
    const testCodes = lintCodes(
      "tests/input.test.ts",
      `import { mkdtempDisposableSync } from "node:fs";
declare const fs: any;
fs.makeTempDirectoryScoped();
using dir = mkdtempDisposableSync("/tmp/x-");
const mkdtempSync = (prefix: string) => prefix;
mkdtempSync("not-fs");
`
    );

    expect(countOf(testCodes, "mts(no-raw-temp-dir)")).toBe(0);
    expect(countOf(testCodes, "mts(require-disposable-using)")).toBe(0);

    const productionCodes = lintCodes(
      "src/cache.ts",
      `import { mkdtempSync } from "node:fs";\nexport const dir = mkdtempSync("/tmp/x-");\n`
    );

    expect(countOf(productionCodes, "mts(no-raw-temp-dir)")).toBe(0);
  });

  it("requires disposable resources to be owned by using, a wrapper return, or a DisposableStack", () => {
    const codes = lintCodes(
      "tests/input.test.ts",
      `import { mkdtempDisposableSync } from "node:fs";
import { createTempDir, createTempDirSync } from "@monke-together-strong/kit/temp";
import { spawnManagedProcess } from "@monke-together-strong/kit/process";

declare function track(value: unknown): void;

await using owned = await createTempDir("a");
using ownedSync = createTempDirSync("b");
using proc = spawnManagedProcess("sleep", ["1"]);
export function wrapper() {
  return createTempDirSync("c");
}
export const arrowWrapper = () => spawnManagedProcess("sleep", ["1"]);
const stack = new DisposableStack();
stack.use(mkdtempDisposableSync("/tmp/d-"));

const leakedAsync = await createTempDir("e");
const leakedSync = createTempDirSync("f");
const leakedProc = spawnManagedProcess("sleep", ["1"]);
const leakedNative = mkdtempDisposableSync("/tmp/g-");
track(createTempDirSync("h"));
export { leakedAsync, leakedNative, leakedProc, leakedSync, owned, ownedSync, proc };
`
    );

    expect(countOf(codes, "mts(require-disposable-using)")).toBe(5);
  });

  it("ignores same-named functions from other modules unless the functions option names them", () => {
    const source = `import { spawnManagedProcess } from "./process-runner.ts";
const managed = spawnManagedProcess({ args: [] });
const fixture = makeFixture();
export { fixture, managed };
`;

    expect(countOf(lintCodes("tests/input.test.ts", source), "mts(require-disposable-using)")).toBe(
      0
    );

    const root = makeTempDir("oxc-cleanup-rules");
    write(root, "tests/input.test.ts", source);

    const config = createOxlintConfig({
      options: { typeAware: false, typeCheck: false },
      overrides: [
        {
          files: ["tests/**"],
          rules: { "mts/require-disposable-using": ["error", { functions: ["makeFixture"] }] }
        }
      ],
      root
    });

    write(root, "oxlint.config.mjs", `export default ${JSON.stringify(config)};\n`);

    const result = spawnSync(oxlint, ["-c", "oxlint.config.mjs", "-f", "json", "tests"], {
      cwd: root,
      encoding: "utf-8",
      env: oxlintEnv
    });

    const codes = oxlintReportSchema
      .parse(JSON.parse(result.stdout))
      .diagnostics.map(({ code }) => code);

    expect(countOf(codes, "mts(require-disposable-using)")).toBe(1);
  });

  it("reports detached options only on recognized spawn calls in tests", () => {
    const codes = lintCodes(
      "tests/input.test.ts",
      `import { spawn, fork } from "node:child_process";
import * as childProcess from "child_process";
import crossSpawn from "cross-spawn";

declare function fixture(options: { detached: boolean }): void;

spawn("sleep", ["1"], { detached: true });
fork("worker.js", [], { detached: true });
childProcess.execFile("sleep", ["1"], { detached: true });
crossSpawn("sleep", ["1"], { detached: true });
Bun.spawn(["sleep", "1"], { detached: true });
spawn("sleep", ["1"], { detached: process.platform !== "win32" });

spawn("sleep", ["1"], { detached: false });
spawn("sleep", ["1"], { stdio: "ignore" });
fixture({ detached: true });
`
    );

    expect(countOf(codes, "mts(no-raw-detached-spawn)")).toBe(6);

    const productionCodes = lintCodes(
      "src/server.ts",
      `import { spawn } from "node:child_process";\nspawn("sleep", ["1"], { detached: true }).unref();\n`
    );

    expect(countOf(productionCodes, "mts(no-raw-detached-spawn)")).toBe(0);
  });

  it("applies cleanup rules to Playwright configs", () => {
    const codes = lintCodes(
      "playwright.config.ts",
      `import { mkdtempSync } from "node:fs";\nexport const dir = mkdtempSync("/tmp/pw-");\n`
    );

    expect(countOf(codes, "mts(no-raw-temp-dir)")).toBe(1);
  });

  it("requires a reason on eslint and oxlint suppressions anywhere", () => {
    const codes = lintCodes(
      "src/suppressions.ts",
      `// oxlint-disable-next-line no-console
console.log("a");
/* eslint-disable no-console */
console.log("b");
console.log("c"); // oxlint-disable-line no-console
// oxlint-disable-next-line no-console -- CLI entry point prints usage.
console.log("d");
/* eslint-disable-next-line no-console -- Same reason in a block comment. */
console.log("e");
`
    );

    expect(countOf(codes, "mts(require-suppression-reason)")).toBe(3);
  });

  it("rejects blanket disables that would hide the reason check", () => {
    const codes = lintCodes(
      "src/blanket.ts",
      `/* oxlint-disable */
// eslint-disable-next-line no-console
console.log("hidden");
`
    );

    expect(codes.some((code) => code.includes("no-abusive-eslint-disable"))).toBeTruthy();
  });
});
