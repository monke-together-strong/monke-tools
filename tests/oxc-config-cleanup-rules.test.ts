import { describe, expect, it } from "vite-plus/test";

import { lintDiagnostics, lintFiles, reportedLines } from "./oxlint-fixtures.ts";

const rawTempDirCalls = [
  'rawTempDir("/tmp/x-");',
  'await mkdtemp("/tmp/x-");',
  'fs.mkdtempSync("/tmp/x-");',
  'nodeFs.mkdtemp("/tmp/x-", () => {});',
  'await fs.promises.mkdtemp("/tmp/x-");',
  'await fsPromises.mkdtemp("/tmp/x-");',
  "effectFs.makeTempDirectory();"
];

const disposableLeaks = [
  'const leakedAsync = await createTempDir("e");',
  'const leakedSync = createTempDirSync("f");',
  'const leakedProc = spawnManagedProcess("sleep", ["1"]);',
  'const leakedNative = mkdtempDisposableSync("/tmp/g-");',
  'const leakedPromises = await promises.mkdtempDisposable("/tmp/i-");',
  'track(createTempDirSync("h"));'
];

const sameNamedSource = `import { spawnManagedProcess } from "./process-runner.ts";
const managed = spawnManagedProcess({ args: [] });
const fixture = makeFixture();
export { fixture, managed };
`;

const detachedCalls = [
  'spawn("sleep", ["1"], { detached: true });',
  'fork("worker.js", [], { detached: true });',
  'childProcess.execFile("sleep", ["1"], { detached: true });',
  'spawnSync("sh", ["-c", "sleep 1 &"], { detached: true });',
  'childProcess.execFileSync("sh", ["-c", "sleep 1 &"], { detached: true });',
  'childProcess.execSync("sleep 1 &", { detached: true });',
  'crossSpawn("sleep", ["1"], { detached: true });',
  'Bun.spawn(["sleep", "1"], { detached: true });',
  'spawn("sleep", ["1"], { detached: process.platform !== "win32" });'
];

let cachedDefaultLint: ReturnType<typeof lintFiles> | undefined;

function defaultLint() {
  cachedDefaultLint ??= lintFiles({
    "playwright.config.ts": `import { mkdtempSync } from "node:fs";\nexport const dir = mkdtempSync("/tmp/pw-");\n`,
    "src/blanket.ts": `/* oxlint-disable */
// eslint-disable-next-line no-console
console.log("hidden");
`,
    "src/cache.ts": `import { mkdtempSync } from "node:fs";\nexport const dir = mkdtempSync("/tmp/x-");\n`,
    "src/server.ts": `import { spawn } from "node:child_process";\nspawn("sleep", ["1"], { detached: true }).unref();\n`,
    "src/suppressions.ts": `// oxlint-disable-next-line no-console
console.log("a");
/* eslint-disable no-console */
console.log("b");
console.log("c"); // oxlint-disable-line no-console
// oxlint-disable-next-line no-console -- CLI entry point prints usage.
console.log("d");
/* eslint-disable-next-line no-console -- Same reason in a block comment. */
console.log("e");
`,
    "tests/detached-spawn.test.ts": `import { spawn, spawnSync, fork } from "node:child_process";
import * as childProcess from "child_process";
import crossSpawn from "cross-spawn";

declare function fixture(options: { detached: boolean }): void;

${detachedCalls.join("\n")}

spawn("sleep", ["1"], { detached: false });
spawn("sleep", ["1"], { stdio: "ignore" });
spawnSync("sleep", ["1"], { stdio: "ignore" });
fixture({ detached: true });
`,
    "tests/disposable-using.test.ts": `import { mkdtempDisposableSync, promises } from "node:fs";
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

${disposableLeaks.join("\n")}
export { leakedAsync, leakedNative, leakedProc, leakedPromises, leakedSync, owned, ownedSync, proc };
`,
    "tests/raw-temp-dir.test.ts": `import fs, { mkdtempDisposableSync, mkdtempSync as rawTempDir, promises as fsPromises } from "node:fs";
import { mkdtemp } from "fs/promises";
import * as nodeFs from "fs";
declare const effectFs: any;
${rawTempDirCalls.join("\n")}
effectFs.makeTempDirectoryScoped();
using dir = mkdtempDisposableSync("/tmp/x-");
const mkdtempSync = (prefix: string) => prefix;
mkdtempSync("not-fs");
`,
    "tests/same-named.test.ts": sameNamedSource
  });

  return cachedDefaultLint;
}

describe("oxc-config test cleanup rules", () => {
  it("reports raw temp dirs in tests but accepts scoped, disposable and unrelated calls", () => {
    const testCodes = defaultLint().forFile("tests/raw-temp-dir.test.ts");

    expect(reportedLines(testCodes, "mts(no-raw-temp-dir)")).toStrictEqual(rawTempDirCalls);
    expect(reportedLines(testCodes, "mts(require-disposable-using)")).toHaveLength(0);

    const productionCodes = defaultLint().forFile("src/cache.ts");

    expect(reportedLines(productionCodes, "mts(no-raw-temp-dir)")).toHaveLength(0);
  });

  it("reports disposable resources without a using declaration, stack registration, or wrapper return", () => {
    const codes = defaultLint().forFile("tests/disposable-using.test.ts");

    expect(reportedLines(codes, "mts(require-disposable-using)")).toStrictEqual(disposableLeaks);
  });

  it("ignores same-named functions from other modules unless the functions option names them", () => {
    expect(
      reportedLines(
        defaultLint().forFile("tests/same-named.test.ts"),
        "mts(require-disposable-using)"
      )
    ).toHaveLength(0);

    const diagnostics = lintDiagnostics("tests/input.test.ts", sameNamedSource, {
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
    const codes = defaultLint().forFile("tests/detached-spawn.test.ts");

    expect(reportedLines(codes, "mts(no-raw-detached-spawn)")).toStrictEqual(detachedCalls);

    const productionCodes = defaultLint().forFile("src/server.ts");

    expect(reportedLines(productionCodes, "mts(no-raw-detached-spawn)")).toHaveLength(0);
  });

  it("applies cleanup rules to Playwright configs", () => {
    const codes = defaultLint().forFile("playwright.config.ts");

    expect(reportedLines(codes, "mts(no-raw-temp-dir)")).toStrictEqual([
      'export const dir = mkdtempSync("/tmp/pw-");'
    ]);
  });

  it("requires a reason on eslint and oxlint suppressions anywhere", () => {
    const codes = defaultLint().forFile("src/suppressions.ts");

    expect(reportedLines(codes, "mts(require-suppression-reason)")).toStrictEqual([
      "// oxlint-disable-next-line no-console",
      "/* eslint-disable no-console */",
      'console.log("c"); // oxlint-disable-line no-console'
    ]);
  });

  it("rejects blanket disables that would hide the reason check", () => {
    const codes = defaultLint().forFile("src/blanket.ts");

    expect(codes.some(({ code }) => code.includes("no-abusive-eslint-disable"))).toBe(true);
  });
});
