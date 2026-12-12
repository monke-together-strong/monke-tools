import { describe, expect, it } from "vite-plus/test";

import { lintDiagnostics, reportedLines } from "./oxlint-fixtures.ts";

describe("oxc-config test cleanup rules", () => {
  it("reports raw temp dirs in tests but accepts scoped, disposable and unrelated calls", () => {
    const raw = [
      'rawTempDir("/tmp/x-");',
      'await mkdtemp("/tmp/x-");',
      'fs.mkdtempSync("/tmp/x-");',
      'nodeFs.mkdtemp("/tmp/x-", () => {});',
      'await fs.promises.mkdtemp("/tmp/x-");',
      "effectFs.makeTempDirectory();"
    ];

    const testCodes = lintDiagnostics(
      "tests/input.test.ts",
      `import fs, { mkdtempDisposableSync, mkdtempSync as rawTempDir } from "node:fs";
import { mkdtemp } from "fs/promises";
import * as nodeFs from "fs";
declare const effectFs: any;
${raw.join("\n")}
effectFs.makeTempDirectoryScoped();
using dir = mkdtempDisposableSync("/tmp/x-");
const mkdtempSync = (prefix: string) => prefix;
mkdtempSync("not-fs");
`
    );

    expect(reportedLines(testCodes, "mts(no-raw-temp-dir)")).toStrictEqual(raw);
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

    const diagnostics = lintDiagnostics("tests/input.test.ts", source, {
      overrides: [
        {
          files: ["tests/**"],
          rules: { "mts/require-disposable-using": ["error", { functions: ["makeFixture"] }] }
        }
      ]
    });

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
