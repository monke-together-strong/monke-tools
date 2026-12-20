import { createRequire } from "node:module";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { createTempDirSync } from "../packages/kit/src/temp.ts";
import { createOxlintConfig } from "../packages/oxc-config/src/oxlint.ts";
import { write } from "./helpers.ts";

const requirePresetDependency = createRequire(
  new URL("../packages/oxc-config/package.json", import.meta.url)
);

const requireTsgolintDependency = createRequire(
  requirePresetDependency.resolve("oxlint-tsgolint/package.json")
);

const tsgolintExecutable = requireTsgolintDependency.resolve(
  `@oxlint-tsgolint/${process.platform}-${process.arch}/tsgolint${process.platform === "win32" ? ".exe" : ""}`
);

const oxlint = path.resolve(import.meta.dirname, "../packages/oxc-config/node_modules/.bin/oxlint");

const invalidFixtureFiles = {
  "dictionary.ts": `interface Dict<T> {
  [key: string]: T;
}

export declare const values: Dict<unknown>;
`,
  "invalid.ts": `declare const pending: Promise<string>;
export function describePayload(payload: unknown): string { return String(payload); }
export const unsafe = pending.catch((cause: unknown) => cause.message);
export const untyped = pending.catch((cause) => String(cause));
export const misnamed = pending.catch((error: unknown) => String(error));
`
};

const validFixtureSource = `declare const pending: Promise<string>;

export const handled = pending.catch((cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)
);

export function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function caught(): string {
  try {
    throw new Error("expected");
  } catch (cause) {
    return describeCause(cause);
  }
}
`;

function runOxlint(files: Record<string, string>) {
  using tempDir = createTempDirSync("oxc-errors");
  const root = tempDir.path;
  const targets = Object.keys(files);

  for (const [file, source] of Object.entries(files)) {
    write(root, file, source);
  }

  write(
    root,
    "oxlint.config.mjs",
    `export default ${JSON.stringify(createOxlintConfig({ root }))};`
  );
  write(
    root,
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: { module: "NodeNext", strict: true, target: "ESNext" },
      include: targets
    })
  );

  // With VP_VERSION set, Oxlint expects the config to have a Vite+ `lint` field.
  const result = Bun.spawnSync([oxlint, "-c", "oxlint.config.mjs", "--format=unix", ...targets], {
    cwd: root,
    env: { ...process.env, OXLINT_TSGOLINT_PATH: tsgolintExecutable, VP_VERSION: undefined },
    timeout: 20_000
  });

  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  const lines = `${stdout}\n${stderr}`.split("\n");

  return {
    exitCode: result.exitCode,
    linesByFile: new Map(
      targets.map((file) => [file, lines.filter((line) => line.startsWith(`${file}:`))])
    ),
    stderr,
    stdout
  };
}

let cachedInvalidReport: ReturnType<typeof runOxlint> | undefined;

function invalidLintReport() {
  cachedInvalidReport ??= runOxlint(invalidFixtureFiles);

  return cachedInvalidReport;
}

describe("oxc-config error parameters", () => {
  it("accepts cause in rejection callbacks, catch clauses and unknown error helpers", () => {
    const report = runOxlint({ "valid.ts": validFixtureSource });

    expect(report.exitCode).toBe(0);
    expect(report.stderr).toBe("");
    expect(report.linesByFile.get("valid.ts")).toStrictEqual([]);
  });

  it("rejects unknown payloads, unsafe access, missing annotations and conflicting names", () => {
    const report = invalidLintReport();
    const output = (report.linesByFile.get("invalid.ts") ?? []).join("\n");

    expect(report.exitCode).toBe(1);
    expect(report.stderr).toBe("");
    expect(output).toMatch(/^invalid\.ts:2:.*\[Error\/anti-slop\(no-unknown-parameters\)\]/mu);
    expect(output).toMatch(/^invalid\.ts:3:.*\[Error\/typescript\(TS18046\)\]/mu);
    expect(output).toMatch(
      /^invalid\.ts:4:.*\[Error\/typescript\(use-unknown-in-catch-callback-variable\)\]/mu
    );
    expect(output).toMatch(/^invalid\.ts:5:.*\[Error\/unicorn\(catch-error-name\)\]/mu);
  });
});

describe("oxc-config quality rules", () => {
  // Ultracite's bundled anti-slop copy misses this case. @nkzw/oxlint-config fixes it
  // (nkzw-tech/oxlint-config#6).
  it("reports an unknown value type passed to a generic dictionary interface", () => {
    const report = invalidLintReport();
    const lines = report.linesByFile.get("dictionary.ts") ?? [];

    expect(report.exitCode).toBe(1);
    expect(report.stderr).toBe("");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^dictionary\.ts:5:30: .*\[Error\/quality\(no-unsafe-dictionary-type\)\]$/u
    );
  });
});
