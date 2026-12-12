import { spawnSync } from "node:child_process";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import type { CreateOxlintConfigOptions } from "../packages/oxc-config/src/oxlint.ts";
import { createOxlintConfig } from "../packages/oxc-config/src/oxlint.ts";
import { makeTempDir, write } from "./helpers.ts";

const oxlint = path.resolve(import.meta.dirname, "../packages/oxc-config/node_modules/.bin/oxlint");

const oxlintReportSchema = z.object({
  diagnostics: z.array(
    z.object({
      code: z.string(),
      labels: z.tuple([z.object({ span: z.object({ line: z.number() }) })]).rest(z.unknown())
    })
  )
});

// `vp test` sets VP_VERSION, which makes Oxlint expect a Vite+ config with a `lint` field.
const oxlintEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => key !== "VP_VERSION")
);

function lintDiagnostics(
  relativePath: string,
  source: string,
  overrides: CreateOxlintConfigOptions["overrides"] = []
) {
  const root = makeTempDir("oxc-cleanup-rules");
  write(root, relativePath, source);

  const config = createOxlintConfig({
    options: { typeAware: false, typeCheck: false },
    overrides,
    root
  });

  write(root, "oxlint.config.mjs", `export default ${JSON.stringify(config)};\n`);

  const result = spawnSync(oxlint, ["-c", "oxlint.config.mjs", "-f", "json", relativePath], {
    cwd: root,
    encoding: "utf-8",
    env: oxlintEnv,
    timeout: 20_000
  });

  const lines = source.split("\n");

  return oxlintReportSchema
    .parse(JSON.parse(result.stdout))
    .diagnostics.map(({ code, labels }) => ({
      code,
      line: labels[0].span.line,
      source: lines[labels[0].span.line - 1]?.trim()
    }));
}

function reportedLines(diagnostics: ReturnType<typeof lintDiagnostics>, code: string) {
  return diagnostics
    .filter((diagnostic) => diagnostic.code === code)
    .toSorted((left, right) => left.line - right.line)
    .map((diagnostic) => diagnostic.source);
}

describe("oxc-config test cleanup rules", () => {
  it.each([
    ["named fs import", 'import { mkdtempSync } from "node:fs";', 'mkdtempSync("/tmp/x-");'],
    ["promises import", 'import { mkdtemp } from "fs/promises";', 'await mkdtemp("/tmp/x-");'],
    ["default fs import", 'import fs from "node:fs";', 'fs.mkdtempSync("/tmp/x-");'],
    ["namespace fs import", 'import * as fs from "fs";', 'fs.mkdtemp("/tmp/x-", () => {});'],
    ["fs.promises member", 'import fs from "node:fs";', 'await fs.promises.mkdtemp("/tmp/x-");'],
    ["Effect non-scoped temp dir", "declare const fs: any;", "fs.makeTempDirectory();"]
  ])("reports raw temp dirs in tests: %s", (_label, setup, call) => {
    const diagnostics = lintDiagnostics("tests/input.test.ts", `${setup}\n${call}\n`);
    expect(reportedLines(diagnostics, "mts(no-raw-temp-dir)")).toStrictEqual([call]);
  });

  it("accepts scoped and disposable temp dirs and ignores production code", () => {
    const testCodes = lintDiagnostics(
      "tests/input.test.ts",
      `import { mkdtempDisposableSync, mkdtempSync as rawTempDir } from "node:fs";
export { rawTempDir };
declare const fs: any;
fs.makeTempDirectoryScoped();
using dir = mkdtempDisposableSync("/tmp/x-");
const mkdtempSync = (prefix: string) => prefix;
mkdtempSync("not-fs");
`
    );

    expect(reportedLines(testCodes, "mts(no-raw-temp-dir)")).toHaveLength(0);
    expect(reportedLines(testCodes, "mts(require-disposable-using)")).toHaveLength(0);

    const productionCodes = lintDiagnostics(
      "src/cache.ts",
      `import { mkdtempSync } from "node:fs";\nexport const dir = mkdtempSync("/tmp/x-");\n`
    );

    expect(reportedLines(productionCodes, "mts(no-raw-temp-dir)")).toHaveLength(0);
  });

  it("reports disposable resources without a using declaration, stack registration, or wrapper return", () => {
    const leaks = [
      'const leakedAsync = await createTempDir("e");',
      'const leakedSync = createTempDirSync("f");',
      'const leakedProc = spawnManagedProcess("sleep", ["1"]);',
      'const leakedNative = mkdtempDisposableSync("/tmp/g-");',
      'track(createTempDirSync("h"));'
    ];

    const codes = lintDiagnostics(
      "tests/input.test.ts",
      `import { mkdtempDisposableSync } from "node:fs";
import { createTempDir, createTempDirSync } from "@monke-together-strong/kit/temp";
import { spawnManagedProcess } from "@monke-together-strong/kit/process";

declare function track(value: unknown): void;

await using owned = await createTempDir("a");
using ownedSync = createTempDirSync("b");
await using proc = spawnManagedProcess("sleep", ["1"]);
export function wrapper() {
  return createTempDirSync("c");
}
export const arrowWrapper = () => spawnManagedProcess("sleep", ["1"]);
const stack = new DisposableStack();
stack.use(mkdtempDisposableSync("/tmp/d-"));

${leaks.join("\n")}
export { leakedAsync, leakedNative, leakedProc, leakedSync, owned, ownedSync, proc };
`
    );

    expect(reportedLines(codes, "mts(require-disposable-using)")).toStrictEqual(leaks);
  });

  it("ignores same-named functions from other modules unless the functions option names them", () => {
    const source = `import { spawnManagedProcess } from "./process-runner.ts";
const managed = spawnManagedProcess({ args: [] });
const fixture = makeFixture();
export { fixture, managed };
`;

    expect(
      reportedLines(lintDiagnostics("tests/input.test.ts", source), "mts(require-disposable-using)")
    ).toHaveLength(0);

    const diagnostics = lintDiagnostics("tests/input.test.ts", source, [
      {
        files: ["tests/**"],
        rules: { "mts/require-disposable-using": ["error", { functions: ["makeFixture"] }] }
      }
    ]);

    expect(reportedLines(diagnostics, "mts(require-disposable-using)")).toStrictEqual([
      "const fixture = makeFixture();"
    ]);
  });

  it("reports detached options only on recognized spawn calls in tests", () => {
    const detachedCalls = [
      'spawn("sleep", ["1"], { detached: true });',
      'fork("worker.js", [], { detached: true });',
      'childProcess.execFile("sleep", ["1"], { detached: true });',
      'crossSpawn("sleep", ["1"], { detached: true });',
      'Bun.spawn(["sleep", "1"], { detached: true });',
      'spawn("sleep", ["1"], { detached: process.platform !== "win32" });'
    ];

    const codes = lintDiagnostics(
      "tests/input.test.ts",
      `import { spawn, fork } from "node:child_process";
import * as childProcess from "child_process";
import crossSpawn from "cross-spawn";

declare function fixture(options: { detached: boolean }): void;

${detachedCalls.join("\n")}

spawn("sleep", ["1"], { detached: false });
spawn("sleep", ["1"], { stdio: "ignore" });
fixture({ detached: true });
`
    );

    expect(reportedLines(codes, "mts(no-raw-detached-spawn)")).toStrictEqual(detachedCalls);

    const productionCodes = lintDiagnostics(
      "src/server.ts",
      `import { spawn } from "node:child_process";\nspawn("sleep", ["1"], { detached: true }).unref();\n`
    );

    expect(reportedLines(productionCodes, "mts(no-raw-detached-spawn)")).toHaveLength(0);
  });

  it("applies cleanup rules to Playwright configs", () => {
    const codes = lintDiagnostics(
      "playwright.config.ts",
      `import { mkdtempSync } from "node:fs";\nexport const dir = mkdtempSync("/tmp/pw-");\n`
    );

    expect(reportedLines(codes, "mts(no-raw-temp-dir)")).toStrictEqual([
      'export const dir = mkdtempSync("/tmp/pw-");'
    ]);
  });

  it("requires a reason on eslint and oxlint suppressions anywhere", () => {
    const codes = lintDiagnostics(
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

    expect(reportedLines(codes, "mts(require-suppression-reason)")).toStrictEqual([
      "// oxlint-disable-next-line no-console",
      "/* eslint-disable no-console */",
      'console.log("c"); // oxlint-disable-line no-console'
    ]);
  });

  it("rejects blanket disables that would hide the reason check", () => {
    const codes = lintDiagnostics(
      "src/blanket.ts",
      `/* oxlint-disable */
// eslint-disable-next-line no-console
console.log("hidden");
`
    );

    expect(codes.some(({ code }) => code.includes("no-abusive-eslint-disable"))).toBeTruthy();
  });
});
