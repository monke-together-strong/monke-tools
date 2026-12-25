import { describe, expect, it } from "vite-plus/test";

import { lintDiagnostics, lintFiles, reportedLines } from "./oxlint-fixtures.ts";

const flaggedTestHookDeclarations = [
  "export function resetCacheForTests() {}",
  "export function getStateForTesting() {}",
  "export const _resetForTest = () => {};",
  "const __forTesting = {};",
  "const _testOnlyFlag = true;",
  "resetForTests() {}",
  "__testOnlyState = 0;",
  "getCacheForTesting() {},",
  '["resetStateForTests"]: () => {}',
  "export { internalReset as _resetForTests };",
  'export { _resetForTests as reExportedForTests } from "./other.ts";'
];

const flaggedTestEnvChecks = [
  'const a = process.env.NODE_ENV === "test";',
  'const b = Bun.env.NODE_ENV !== "test";',
  'const c = "test" === env["NODE_ENV"];',
  'const d = env?.NODE_ENV === "test";',
  'const e = import.meta.env.MODE === "test";',
  'const f = import.meta.env["MODE"] !== "test";',
  "const g = Boolean(import.meta.vitest);",
  "const h = Boolean(process.env.VITEST);",
  'const i = Boolean(env["VITEST"]);',
  "const j = env.VITEST_WORKER_ID;",
  "const k = env.JEST_WORKER_ID;"
];

const flaggedResetModules = [
  "vi.resetModules();",
  "afterEach(() => vi.resetModules());",
  "beforeEach(vi.resetModules);",
  "afterEach(jest.resetModules);",
  "jest.resetModules();"
];

const flaggedTestImports = [
  'import { vi } from "vitest";',
  'import { describe } from "vite-plus/test";',
  'import { expect } from "bun:test";',
  'import { test } from "node:test";',
  'import { chromium } from "@playwright/test";',
  'import { render } from "@testing-library/react";',
  'import { it } from "@effect/vitest";',
  'import { http } from "msw";',
  'import { helper } from "../tests/helpers.ts";',
  'import { mockDb } from "./__mocks__/db.ts";',
  'import { fixture } from "./foo.test.ts";',
  'export { specFixture } from "./bar.spec.ts";',
  'export * from "./__tests__/shared.ts";',
  'export const loaded = import("./baz.test.ts");',
  'import { type ExpectStatic } from "vitest";',
  'export { type Bar } from "./bar.spec.ts";'
];

const nonTestSleepSource = `export async function run() {
  await Bun.sleep(2_000);
}
`;

const unusedDisableSource = `// oxlint-disable-next-line no-console -- stale suppression.
export const value = 1;
`;

const productionGuardFiles = [
  "src/guard-store.ts",
  "src/guard-store.test.ts",
  "tests/helpers/store.ts",
  "e2e/helpers/store.ts",
  "vitest.config.ts",
  "playwright.config.ts",
  "scripts/ci/check.ts",
  "src/guard-store.test-d.ts"
];

const productionGuardSource = `import { expect } from "vitest";
export var sentinel = 1;
export function resetForTests() {}
export const isTest = process.env.NODE_ENV === "test" || Boolean(import.meta.vitest);
export { expect };
`;

const shadowingChainLines = [
  "const d0 = 1;",
  ...Array.from({ length: 30 }, (_, index) => {
    const prev = `d${String(index)}`;

    return `const d${String(index + 1)} = ${prev} + ${prev};`;
  })
].join("\n");

let cachedDefaultLint: ReturnType<typeof lintFiles> | undefined;

function defaultLint() {
  cachedDefaultLint ??= lintFiles({
    "src/env-check.ts": `declare const env: Record<string, string | undefined>;
declare const config: { MODE: string };
${flaggedTestEnvChecks.join("\n")}
const prod = process.env.NODE_ENV === "production";
const customMode = config.MODE === "test";
export { a, b, c, customMode, d, e, f, g, h, i, j, k, prod };
`,
    "src/feature.ts": `${flaggedTestImports.join("\n")}

// Allowed: statement-level type-only imports and exports and non-test paths.
import type { TestContext } from "vitest";
export type { Foo } from "./foo.test.ts";
import { run } from "./backtest/engine.ts";
import { latest } from "./latest/index.ts";
import { harness } from "./testing/utils.ts";

export { chromium, describe, expect, fixture, harness, helper, http, it, latest, mockDb, render, run, test, vi };
export type UsedTypes = [TestContext, ExpectStatic];
`,
    "src/poller.ts": nonTestSleepSource,
    "src/store.ts": `export function resetCacheForTests() {}
export function getStateForTesting() {}
export const _resetForTest = () => {};
const __forTesting = {};
const _testOnlyFlag = true;
export class Store {
  resetForTests() {}
  __testOnlyState = 0;
}
export const api = {
  getCacheForTesting() {},
  ["resetStateForTests"]: () => {}
};
function internalReset() {}
export { internalReset as _resetForTests };
export { _resetForTests as reExportedForTests } from "./other.ts";

// Same-name export should not double-report alongside its declaration.
export { resetCacheForTests };

// Allowed: call sites, destructuring, type-only exports, and ordinary names.
resetCacheForTests();
const { getCacheForTesting: reader } = api;
export type { FooForTests } from "./types.ts";
export function formatTest(testOnlyMode: boolean) {
  return [__forTesting, _testOnlyFlag, reader, testOnlyMode];
}
`,
    "src/unused-disable.ts": unusedDisableSource,
    "tests/cache.test.ts": `import { afterAll, afterEach, beforeAll, beforeEach, it, vi } from "vitest";
declare const jest: { resetModules(): void };
declare const test: { beforeEach(fn: () => Promise<void>): void };

beforeEach(() => {
  vi.resetModules();
});
afterEach(() => vi.resetModules());
beforeEach(vi.resetModules);
afterEach(jest.resetModules);
test.beforeEach(async () => {
  jest.resetModules();
});

// Allowed: suite-level hooks, test bodies, and mock resets.
beforeAll(() => {
  vi.resetModules();
});
afterAll(() => {
  vi.resetModules();
});
beforeEach(() => {
  vi.clearAllMocks();
});
it("re-imports once", () => {
  vi.resetModules();
});
`,
    "tests/e2e/live-exchange-script.ts": nonTestSleepSource,
    "tests/fake-timers.test.ts": `import { setTimeout as schedule } from "node:timers";
import { beforeEach, describe, it, test, vi } from "vitest";
declare const Bun: { sleep(ms: number): Promise<void> };
declare const page: { waitForTimeout(ms: number): Promise<void> };

describe("mixed suite", () => {
  it("allows a fake-timer latency stub defined before vi.useFakeTimers", async () => {
    const response = () =>
      new Promise<void>((resolve) => {
        setTimeout(() => {
          resolve();
        }, 2_000);
      });
    vi.useFakeTimers().setSystemTime(new Date(0));
    await response();
  });

  it("still flags real sleeps in a sibling test without fake timers", async () => {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  });

  it("still flags setTimeout promises when toFake excludes setTimeout", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  });

  it("still flags setTimeout promises when toNotFake excludes setTimeout", async () => {
    vi.useFakeTimers({ toNotFake: ["setTimeout"] });
    await new Promise((resolve) => setTimeout(resolve, 1_600));
  });

  it("still flags non-intercepted sleeps even under fake timers", async () => {
    vi.useFakeTimers();
    await new Promise((resolve) => schedule(resolve, 1_200));
    await Bun.sleep(1_000);
    await page.waitForTimeout(50);
  });
});

describe("suite with fake timers in beforeEach", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("allows global setTimeout latency stubs", async () => {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  });
});

describe("suite with fake timers in test.beforeEach", () => {
  test.beforeEach(() => {
    vi.useFakeTimers();
  });

  it("allows global setTimeout latency stubs", async () => {
    await new Promise((resolve) => setTimeout(resolve, 4_000));
  });
});
`,
    "tests/polling-loops.test.ts": `import { setTimeout as delay } from "node:timers/promises";
import { describe, it, vi } from "vitest";
declare const Bun: { sleep(ms: number): Promise<void>; sleepSync(ms: number): void };
declare function check(): Promise<boolean>;

export async function waitWhileLoop(intervalMs: number) {
  while (!(await check())) {
    await delay(25);
  }

  while (!(await check())) {
    await delay(intervalMs);
  }

  for (let attempt = 0; attempt < 10; attempt += 1) {
    await Bun.sleep(10);
  }

  do {
    Bun.sleepSync(5);
  } while (!(await check()));

  while (!(await check())) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }

  for (const item of await delay(1, ["a", "b"])) {
    void item;
  }

  for (let i = await delay(1, 0); i < 2; i += 1) {
    void i;
  }

  for (const item of await delay(1_000, ["a"])) {
    void item;
  }
}

describe("non-polling cases", () => {
  for (const label of ["a", "b"]) {
    it(label, async () => {
      await delay(50);
    });
  }

  it("allows fake-timer setTimeout promises in a loop", async () => {
    vi.useFakeTimers();

    for (let i = 0; i < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });
});
`,
    "tests/shadowing.test.ts": `declare const Bun: { sleep(ms: number): Promise<void> };
const WAIT_MS = 2_000;
${shadowingChainLines}

export async function shadowedLet() {
  let WAIT_MS = 5;
  await Bun.sleep(WAIT_MS);
  WAIT_MS = 10;
  return WAIT_MS;
}

export async function shadowedParam(WAIT_MS: number) {
  await Bun.sleep(WAIT_MS);
}

export async function shadowedDestructuring(options: { WAIT_MS: number }) {
  const { WAIT_MS } = options;
  await Bun.sleep(WAIT_MS);
}

export async function shadowedLoop(delays: number[]) {
  const runners: (() => Promise<void>)[] = [];

  for (const WAIT_MS of delays) {
    runners.push(() => Bun.sleep(WAIT_MS));
  }

  return runners;
}

export async function shadowedInnerConst() {
  const WAIT_MS = 50;
  await Bun.sleep(WAIT_MS);
}

export async function exponentialChain() {
  await Bun.sleep(d30);
}

export async function unshadowed() {
  await Bun.sleep(WAIT_MS);
}
`,
    "tests/timing.test.ts": `import timers from "node:timers";
import { setTimeout as wait } from "node:timers/promises";
import * as timersPromises from "timers/promises";

declare const page: { waitForTimeout(ms: number): Promise<void> };
declare function delay(ms: number): Promise<void>;
declare function sleep(ms: number): Promise<void>;
declare const test: { setTimeout(ms: number): void };
declare const childExited: Promise<number>;

const WAIT_MS = 1_500;

export async function bad(ms: number) {
  await page.waitForTimeout(50);
  page.waitForTimeout(0);
  Bun.sleepSync(1_000);
  await Bun.sleep(1_000);
  await Bun.sleep(5 * 1000);
  await Bun.sleep(WAIT_MS);
  await wait(1_000);
  await timersPromises.setTimeout(1_000);
  await timers.promises.setTimeout(1_000);
  await delay(1_000);
  await sleep(1_000);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  await new Promise((resolve) => { setTimeout(() => resolve(), 1_000); });
  return page.waitForTimeout(ms);
}

export const pause = () => new Promise((resolve) => setTimeout(resolve, 1_000));

// Allowed: at or below maxMs (500), rejecting watchdogs, Promise.race timeouts, and test.setTimeout.
export async function allowed() {
  test.setTimeout(30_000);
  Bun.sleepSync(500);
  await Bun.sleep(500);
  await delay(250);
  await new Promise((resolve) => setTimeout(resolve, 500));
  await new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5_000));
  return Promise.race([childExited, delay(3_000).then(() => -1)]);
}
`,
    ...Object.fromEntries(productionGuardFiles.map((file) => [file, productionGuardSource]))
  });

  return cachedDefaultLint;
}

describe("mts/no-test-hooks-in-production", () => {
  it("reports test-only hook declarations in production code without flagging call sites or ordinary names", () => {
    const diagnostics = defaultLint().forFile("src/store.ts");

    expect(reportedLines(diagnostics, "mts(no-test-hooks-in-production)")).toStrictEqual(
      flaggedTestHookDeclarations
    );
  });

  it("reports test-runner env and mode checks in production code", () => {
    const diagnostics = defaultLint().forFile("src/env-check.ts");

    expect(reportedLines(diagnostics, "mts(no-test-hooks-in-production)")).toStrictEqual(
      flaggedTestEnvChecks
    );
  });

  it("can be disabled by consumer rules", () => {
    const diagnostics = lintDiagnostics("src/store.ts", "export function resetForTests() {}\n", {
      rules: { "mts/no-test-hooks-in-production": "off" }
    });

    expect(reportedLines(diagnostics, "mts(no-test-hooks-in-production)")).toHaveLength(0);
  });
});

describe("mts/no-test-sleep", () => {
  it("reports waitForTimeout and fixed sleeps exceeding maxMs in test files", () => {
    const diagnostics = defaultLint().forFile("tests/timing.test.ts");

    const expectedInOrder = [
      "await page.waitForTimeout(50);",
      "page.waitForTimeout(0);",
      "Bun.sleepSync(1_000);",
      "await Bun.sleep(1_000);",
      "await Bun.sleep(5 * 1000);",
      "await Bun.sleep(WAIT_MS);",
      "await wait(1_000);",
      "await timersPromises.setTimeout(1_000);",
      "await timers.promises.setTimeout(1_000);",
      "await delay(1_000);",
      "await sleep(1_000);",
      "await new Promise((resolve) => setTimeout(resolve, 1_000));",
      "await new Promise((resolve) => { setTimeout(() => resolve(), 1_000); });",
      "return page.waitForTimeout(ms);",
      "export const pause = () => new Promise((resolve) => setTimeout(resolve, 1_000));"
    ];

    expect(reportedLines(diagnostics, "mts(no-test-sleep)")).toStrictEqual(expectedInOrder);
  });

  it("ignores non-executable helper scripts and production files", () => {
    expect(
      reportedLines(
        defaultLint().forFile("tests/e2e/live-exchange-script.ts"),
        "mts(no-test-sleep)"
      )
    ).toHaveLength(0);
    expect(
      reportedLines(defaultLint().forFile("src/poller.ts"), "mts(no-test-sleep)")
    ).toHaveLength(0);
  });

  it("respects lexical shadowing and memoizes repeated const references", () => {
    const diagnostics = defaultLint().forFile("tests/shadowing.test.ts");

    expect(reportedLines(diagnostics, "mts(no-test-sleep)")).toStrictEqual([
      "await Bun.sleep(d30);",
      "await Bun.sleep(WAIT_MS);"
    ]);
  });

  it("allows resolving global setTimeout promises under fake timers without exempting real sleeps", () => {
    const diagnostics = defaultLint().forFile("tests/fake-timers.test.ts");

    expect(reportedLines(diagnostics, "mts(no-test-sleep)")).toStrictEqual([
      "await new Promise((resolve) => setTimeout(resolve, 1_000));",
      "await new Promise((resolve) => setTimeout(resolve, 1_500));",
      "await new Promise((resolve) => setTimeout(resolve, 1_600));",
      "await new Promise((resolve) => schedule(resolve, 1_200));",
      "await Bun.sleep(1_000);",
      "await page.waitForTimeout(50);"
    ]);
  });

  it("flags sleeps inside repeated loop execution without flagging one-time loop setup or tests registered inside loops", () => {
    const diagnostics = defaultLint().forFile("tests/polling-loops.test.ts");

    expect(reportedLines(diagnostics, "mts(no-test-sleep)")).toStrictEqual([
      "await delay(25);",
      "await delay(intervalMs);",
      "await Bun.sleep(10);",
      "Bun.sleepSync(5);",
      "await new Promise((resolve) => setTimeout(resolve, 1));",
      'for (const item of await delay(1_000, ["a"])) {'
    ]);
  });

  it("supports custom maxMs via root rules without leaking onto production files", () => {
    const source = `export async function run() {
  await Bun.sleep(100);
  await Bun.sleep(150);
}
`;

    const lint = lintFiles(
      {
        "src/poller.ts": source,
        "tests/timing.test.ts": source
      },
      { rules: { "mts/no-test-sleep": ["error", { maxMs: 100 }] } }
    );

    expect(reportedLines(lint.forFile("tests/timing.test.ts"), "mts(no-test-sleep)")).toStrictEqual(
      ["await Bun.sleep(150);"]
    );
    expect(reportedLines(lint.forFile("src/poller.ts"), "mts(no-test-sleep)")).toHaveLength(0);
  });
});

describe("mts/no-reset-modules-in-hooks", () => {
  it("reports vi.resetModules and jest.resetModules in beforeEach and afterEach", () => {
    const diagnostics = defaultLint().forFile("tests/cache.test.ts");

    expect(reportedLines(diagnostics, "mts(no-reset-modules-in-hooks)")).toStrictEqual(
      flaggedResetModules
    );
  });

  it("can be disabled via root rules", () => {
    const diagnostics = lintDiagnostics(
      "tests/cache.test.ts",
      `import { beforeEach, vi } from "vitest";
beforeEach(vi.resetModules);
`,
      { rules: { "mts/no-reset-modules-in-hooks": "off" } }
    );

    expect(reportedLines(diagnostics, "mts(no-reset-modules-in-hooks)")).toHaveLength(0);
  });
});

describe("mts/no-test-imports-in-production", () => {
  it("reports runtime test runner and test file imports while allowing type imports and similar words", () => {
    const diagnostics = defaultLint().forFile("src/feature.ts");

    expect(reportedLines(diagnostics, "mts(no-test-imports-in-production)")).toStrictEqual(
      flaggedTestImports
    );
  });
});

describe("production guards", () => {
  it("flags hooks and test imports only in production files", () => {
    const guardFileSet = new Set(productionGuardFiles);
    const diagnostics = defaultLint().all.filter(({ filename }) => guardFileSet.has(filename));

    const filesFor = (rule: string) =>
      diagnostics
        .filter(({ code }) => code === rule)
        .map(({ filename }) => filename)
        .toSorted();

    // A missing or ignored file must not count as an exemption.
    expect(filesFor("eslint(no-var)")).toStrictEqual(productionGuardFiles.toSorted());
    expect(filesFor("mts(no-test-hooks-in-production)")).toStrictEqual([
      "src/guard-store.ts",
      "src/guard-store.ts",
      "src/guard-store.ts"
    ]);
    expect(filesFor("mts(no-test-imports-in-production)")).toStrictEqual(["src/guard-store.ts"]);
  });
});

describe("reportUnusedDisableDirectives default", () => {
  it("errors on unused disable directives by default and lets callers override", () => {
    const defaultDiagnostics = defaultLint().forFile("src/unused-disable.ts");

    expect(defaultDiagnostics).toHaveLength(1);
    expect(defaultDiagnostics[0]?.message).toMatch(/unused/iu);
    expect(defaultDiagnostics[0]?.severity).toBe("error");

    const overriddenDiagnostics = lintDiagnostics("src/unused-disable.ts", unusedDisableSource, {
      options: { reportUnusedDisableDirectives: "off" }
    });

    expect(overriddenDiagnostics).toStrictEqual([]);
  });
});
