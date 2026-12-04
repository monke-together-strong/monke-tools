import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { createOxlintConfig } from "../packages/oxc-config/src/oxlint.ts";
import { makeTempDir, write } from "./helpers.ts";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const oxlint = path.join(projectRoot, "packages/oxc-config/node_modules/.bin/oxlint");

const component = `export var count = 1;

export function List({ items }: { items: string[] }) {
  return (
    <ul>
      <img src="/x.png" />
      {items.map((item) => <li>{item}</li>)}
    </ul>
  );
}
`;

const effectSample = `declare const Deferred: { make<A>(): A };
declare const Effect: {
  all<T>(x: T): T;
  allWith<T>(x: T): T;
  flatMap<A, B>(x: A, fn: (a: A) => B): B;
  forEach<A, B>(xs: readonly A[], fn: (a: A) => B): B[];
  gen<A>(fn: () => Generator<unknown, A>): A;
};
declare const Other: { String: string };
declare const Schema: {
  NullOr<A>(x: A): A;
  Number: unknown;
  String: unknown;
  Struct<T>(fields: T): T;
  TaggedError<Self>(): <Tag extends string, Fields>(tag: Tag, fields: Fields) => new () => unknown;
};

export const d = Deferred.make<void>();
export class MyErr extends Schema.TaggedError<MyErr>()("MyErr", { z: 1, a: 2 }) {}
export const r1 = Effect.forEach([1, 2], (x) => x);
export const r2 = Effect.flatMap(d, (x) => x);
export const r3 = Effect.gen(function* () { yield 1; return 2; });
export const r4 = Effect.all({ z: 1, a: 2 });
export const r4b = Effect.allWith({ z: 1, a: 2 });
export const r5 = Schema.Struct({ z: 1, a: 2 });
const callFields = { z: Schema.NullOr(1), a: Schema.NullOr(2) };
const memberFields = { z: Schema.String, a: Schema.Number };
export const r6 = Schema.Struct({ ...callFields, ...memberFields });
export const r7 = { z: Other.String, a: 2 };
`;

const anonymousFunctionSample = `export const run = (cb: () => number) => cb();
export const result = run(function () { return 1; });
`;

const topLevelItTest = `import { expect, it } from "vitest";

it("runs at top level", () => {
  expect(1).toBe(1);
});
`;

const topLevelTestCall = `import { expect, test } from "vitest";

test("uses test at top level", () => {
  expect(1).toBe(1);
});
`;

const antiSlopEffectSample = `import { makeIssueService } from "./issue-service.ts";
import type { makeTypeOnlyService } from "./type-only-service.ts";
import { type makeInlineTypeService } from "./inline-type-service.ts";

declare const Effect: {
  catch<A>(fn: (error: { _tag: string; reason: { _tag: string } }) => A): A;
  catchAll<A>(fn: (error: { _tag: string; reason: { _tag: string } }) => A): A;
  catchTag<A>(tag: string, fn: (error: { reason: { _tag: string } }) => A): A;
};
declare const Match: {
  when<A>(pattern: unknown, fn: () => A): A;
};
declare const expect: {
  (actual: unknown): {
    toContainEqual(expected: unknown): void;
    toEqual(expected: unknown): void;
    toMatchObject(expected: unknown): void;
    toStrictEqual(expected: unknown): void;
  };
  objectContaining(expected: unknown): unknown;
};
declare const kind: string;
declare const ready: boolean;
declare const value: { _tag: string };

export const fromCatch = Effect.catch((error) => (error._tag === "NotFound" ? 1 : 2));
export const fromCatchReason = Effect.catchAll((error) =>
  error.reason._tag === "Timeout" ? 1 : 2
);
export const allowedCatchTag = Effect.catchTag("Wrapper", () => 1);
export const manualTagCheck = value._tag === "Ready";
export const manualTaggedObject = { _tag: "Ready", payload: 1 };
export const allowedMatchPattern = Match.when({ _tag: "Ready" }, () => 1);
export const allowedNestedMatchPattern = Match.when({ nested: { _tag: "Ready" } }, () => 1);
export const allowedMatchObject = expect(value).toMatchObject({
  _tag: "BlockedError",
  nested: [{ _tag: "InnerError" }]
});
export const allowedObjectContaining = expect.objectContaining({ error: { _tag: "BlockedError" } });
export const flaggedToEqual = expect(value).toEqual({ _tag: "BlockedError" });
export const flaggedToStrictEqual = expect(value).toStrictEqual({ _tag: "BlockedError" });
export const flaggedToContainEqual = expect(value).toContainEqual({ _tag: "BlockedError" });
export const chainedTernary = kind === "a" ? 1 : kind === "b" ? 2 : 3;
export const nestedChain = ready ? (kind === "a" ? 1 : kind === "b" ? 2 : 3) : 0;
export const serviceCtor = makeIssueService;
export type ServiceCtorTypes = typeof makeTypeOnlyService | typeof makeInlineTypeService;
`;

const antiSlopEffectTestImportSample = `import { makeIssueService } from "./issue-service.ts";

declare const value: { _tag: string };

export const serviceCtor = makeIssueService;
export const manualTagCheck = value._tag === "Ready";
`;

const allAntiSlopEffectCodes = [
  "anti-slop-effect(no-manual-effect-error-tag)",
  "anti-slop-effect(no-manual-tag-comparison)",
  "anti-slop-effect(no-manual-tagged-construction)",
  "anti-slop-effect(no-service-constructor-imports)",
  "anti-slop-effect(prefer-effect-match)"
];

const oxlintReportSchema = z.object({
  diagnostics: z.array(
    z.object({
      code: z.string(),
      filename: z.string(),
      labels: z.array(z.object({ span: z.object({ line: z.number() }) }))
    })
  )
});

// `vp test` sets VP_VERSION, which makes Oxlint expect a Vite+ config with a `lint` field.
const oxlintEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => key !== "VP_VERSION")
);

function lintDiagnostics(root: string, target: string) {
  const result = spawnSync(oxlint, ["-c", "oxlint.config.mjs", "-f", "json", target], {
    cwd: root,
    encoding: "utf-8",
    env: oxlintEnv
  });

  return oxlintReportSchema.parse(JSON.parse(result.stdout)).diagnostics;
}

function lintCodes(root: string, directory: string) {
  return new Set(lintDiagnostics(root, directory).map(({ code }) => code));
}

function reportedLines(root: string, target: string, code: string) {
  return linesFor(root, target, lintDiagnostics(root, target), code);
}

// lintDiagnostics spawns an Oxlint process. Pass one result here to check several codes in one run.
function linesFor(
  root: string,
  target: string,
  diagnostics: ReturnType<typeof lintDiagnostics>,
  code: string
) {
  const lines = readFileSync(path.join(root, target), "utf-8").split("\n");

  return diagnostics
    .filter((diagnostic) => diagnostic.code === code)
    .map(({ labels }) => {
      const line = labels[0]?.span.line;

      if (line === undefined) {
        throw new Error(`Expected a source span for ${code} in ${target}`);
      }

      return line;
    })
    .toSorted((left, right) => left - right)
    .map((line) => lines[line - 1]?.trim());
}

describe("oxc-config frameworks", () => {
  it("lints a scoped framework only inside its directories and applies root tuning there", () => {
    const root = makeTempDir("oxc-frameworks");
    write(root, "apps/web/src/list.tsx", component);
    write(root, "packages/core/src/list.tsx", component);

    const config = createOxlintConfig({
      frameworks: { react: ["apps/web"] },
      options: { typeAware: false, typeCheck: false },
      root,
      rules: { "react/jsx-key": "off" }
    });

    write(root, "oxlint.config.mjs", `export default ${JSON.stringify(config)};\n`);

    const web = lintCodes(root, "apps/web");
    const core = lintCodes(root, "packages/core");

    expect(web).toContain("jsx-a11y(alt-text)");
    expect(web).not.toContain("react(jsx-key)");
    expect(web).toContain("eslint(no-var)");
    expect(core).not.toContain("jsx-a11y(alt-text)");
    expect(core).toContain("eslint(no-var)");
  });

  it.each([
    { doctor: ["."], tanstack: ["apps/web"] },
    { doctor: ["apps/web"], tanstack: ["apps"] },
    { doctor: ["apps"], tanstack: ["apps/web", "packages/core"] }
  ])(
    "applies React Doctor's TanStack rules only where both scopes overlap ($doctor, $tanstack)",
    ({ doctor, tanstack }) => {
      const config = createOxlintConfig({
        frameworks: { "react-doctor": doctor, tanstack },
        root: makeTempDir("oxc-frameworks")
      });

      const reactDoctorOverrides = (config.overrides ?? []).filter(
        (override) => override.rules?.["react-doctor/tanstack-start-no-anchor-element"] === "error"
      );

      expect(reactDoctorOverrides.map((override) => override.files)).toStrictEqual([
        ["apps/web/**"]
      ]);
    }
  );

  it("rejects a workspace framework dependency until a scope covers or declines it", () => {
    const root = makeTempDir("oxc-frameworks");
    write(root, "package.json", JSON.stringify({ workspaces: ["apps/*"] }));
    write(root, "apps/web/package.json", JSON.stringify({ dependencies: { react: "^19.0.0" } }));

    const uncovered =
      'apps/web/package.json depends on react, but frameworks["react"] does not cover apps/web.';

    expect(() => createOxlintConfig({ root })).toThrow(uncovered);
    expect(() => createOxlintConfig({ frameworks: { react: ["apps/admin"] }, root })).toThrow(
      uncovered
    );
    expect(() => createOxlintConfig({ frameworks: { react: ["apps/web"] }, root })).not.toThrow();
    expect(() => createOxlintConfig({ frameworks: { react: false }, root })).not.toThrow();
  });

  it("requires a framework to list directories when its plugin package is installed", () => {
    const root = makeTempDir("oxc-frameworks");
    write(root, "package.json", JSON.stringify({ devDependencies: { "@shadcn/lint": "^0.2.1" } }));
    write(root, "pnpm-workspace.yaml", "packages:\n  - apps/*\n");
    write(root, "apps/web/package.json", JSON.stringify({ name: "web" }));

    const unset =
      'package.json depends on @shadcn/lint, but frameworks["shadcn"] lists no directories.';

    expect(() => createOxlintConfig({ root })).toThrow(unset);
    expect(() => createOxlintConfig({ frameworks: { shadcn: [] }, root })).toThrow(unset);
    expect(() => createOxlintConfig({ frameworks: { shadcn: ["apps/web"] }, root })).not.toThrow();
  });

  it("allows companion value and type declarations in the base config", () => {
    const root = makeTempDir("oxc-frameworks");
    write(
      root,
      "src/status.ts",
      `export var sentinel = 1;

export const Status = { Closed: "closed", Open: "open" } as const;

export type Status = (typeof Status)[keyof typeof Status];
`
    );

    const config = createOxlintConfig({
      options: { typeAware: false, typeCheck: false },
      root
    });

    write(root, "oxlint.config.mjs", `export default ${JSON.stringify(config)};\n`);

    const codes = lintCodes(root, "src/status.ts");

    expect(codes).toContain("eslint(no-var)");
    expect(codes).not.toContain("eslint(no-redeclare)");
  });

  it("requires frameworks.effect when a package depends on effect", () => {
    const root = makeTempDir("oxc-frameworks");
    write(root, "package.json", JSON.stringify({ workspaces: ["apps/*"] }));
    write(root, "apps/server/package.json", JSON.stringify({ dependencies: { effect: "4.0.5" } }));

    const uncovered =
      'apps/server/package.json depends on effect, but frameworks["effect"] does not cover apps/server.';

    expect(() => createOxlintConfig({ root })).toThrow(uncovered);
    expect(() => createOxlintConfig({ frameworks: { effect: ["apps/web"] }, root })).toThrow(
      uncovered
    );
    expect(() =>
      createOxlintConfig({ frameworks: { effect: ["apps/server"] }, root })
    ).not.toThrow();
    expect(() => createOxlintConfig({ frameworks: { effect: ["."] }, root })).not.toThrow();
    expect(() => createOxlintConfig({ frameworks: { effect: false }, root })).not.toThrow();
  });

  it.each([
    {
      anonFile: "apps/server/src/anon.ts",
      effectFile: "apps/server/src/effect.ts",
      effectScope: ["apps/server"],
      excludedTest: "apps/server/e2e/smoke.test.ts",
      itTest: "apps/server/src/effect.test.ts",
      label: "directory-scoped",
      testCallFile: "apps/server/src/uses-test.test.ts",
      vitestExclude: ["apps/server/e2e/**"]
    },
    {
      anonFile: "src/anon.ts",
      effectFile: "src/effect.ts",
      effectScope: ["."],
      excludedTest: "e2e/smoke.test.ts",
      itTest: "src/effect.test.ts",
      label: "repo-wide",
      testCallFile: "src/uses-test.test.ts",
      vitestExclude: ["e2e/**"]
    }
  ])(
    "applies $label effect rules and honors caller overrides",
    ({ anonFile, effectFile, effectScope, excludedTest, itTest, testCallFile, vitestExclude }) => {
      const root = makeTempDir("oxc-frameworks");
      write(root, effectFile, effectSample);
      write(root, anonFile, anonymousFunctionSample);
      write(root, itTest, topLevelItTest);
      write(root, testCallFile, topLevelTestCall);
      write(root, excludedTest, topLevelTestCall);

      const config = createOxlintConfig({
        frameworks: { effect: effectScope },
        options: { typeAware: false, typeCheck: false },
        root,
        rules: { "unicorn/no-array-for-each": "error" },
        vitestExcludeFiles: vitestExclude
      });

      write(root, "oxlint.config.mjs", `export default ${JSON.stringify(config)};\n`);

      const effectCodes = lintCodes(root, effectFile);

      expect(effectCodes).not.toContain("eslint(func-names)");
      expect(effectCodes).not.toContain("typescript(no-invalid-void-type)");
      expect(effectCodes).not.toContain("unicorn(throw-new-error)");
      expect(effectCodes).not.toContain("unicorn(no-array-method-this-argument)");
      expect(effectCodes).toContain("unicorn(no-array-for-each)");
      expect(lintCodes(root, anonFile)).toContain("eslint(func-names)");
      expect(reportedLines(root, effectFile, "perfectionist(sort-objects)")).toStrictEqual([
        "export const r7 = { z: Other.String, a: 2 };"
      ]);
      expect(lintCodes(root, itTest)).not.toContain("vitest(consistent-test-it)");
      expect(lintCodes(root, testCallFile)).toContain("vitest(consistent-test-it)");
      expect(lintCodes(root, excludedTest)).not.toContain("vitest(consistent-test-it)");
    }
  );

  it("keeps the effect preset out of directories outside its scope", () => {
    const root = makeTempDir("oxc-frameworks");
    write(root, "packages/plain/src/effect.ts", effectSample);
    write(root, "packages/plain/src/effect.test.ts", topLevelItTest);

    const config = createOxlintConfig({
      frameworks: { effect: ["apps/server"] },
      options: { typeAware: false, typeCheck: false },
      root
    });

    write(root, "oxlint.config.mjs", `export default ${JSON.stringify(config)};\n`);

    const plainCodes = lintCodes(root, "packages/plain/src/effect.ts");

    expect(plainCodes).toContain("eslint(func-names)");
    expect(plainCodes).toContain("typescript(no-invalid-void-type)");
    expect(plainCodes).toContain("unicorn(throw-new-error)");
    expect(plainCodes).toContain("unicorn(no-array-for-each)");
    expect(plainCodes).toContain("unicorn(no-array-method-this-argument)");
    expect(
      reportedLines(root, "packages/plain/src/effect.ts", "perfectionist(sort-objects)")
    ).toStrictEqual([
      'export class MyErr extends Schema.TaggedError<MyErr>()("MyErr", { z: 1, a: 2 }) {}',
      "export const r4 = Effect.all({ z: 1, a: 2 });",
      "export const r4b = Effect.allWith({ z: 1, a: 2 });",
      "export const r5 = Schema.Struct({ z: 1, a: 2 });",
      "const callFields = { z: Schema.NullOr(1), a: Schema.NullOr(2) };",
      "const memberFields = { z: Schema.String, a: Schema.Number };",
      "export const r7 = { z: Other.String, a: 2 };"
    ]);
    expect(lintCodes(root, "packages/plain/src/effect.test.ts")).toContain(
      "vitest(consistent-test-it)"
    );
  });

  it.each([
    { effectScope: ["apps/server"], target: "apps/server/src/anon.ts" },
    { effectScope: ["."], target: "src/anon.ts" }
  ])(
    "honors eslint/-prefixed caller overrides against the effect preset ($effectScope)",
    ({ effectScope, target }) => {
      const root = makeTempDir("oxc-frameworks");
      write(root, target, anonymousFunctionSample);

      const config = createOxlintConfig({
        frameworks: { effect: effectScope },
        options: { typeAware: false, typeCheck: false },
        root,
        rules: { "eslint/func-names": "off" }
      });

      write(root, "oxlint.config.mjs", `export default ${JSON.stringify(config)};\n`);

      expect(lintCodes(root, target)).not.toContain("eslint(func-names)");
    }
  );

  it("exports an effect.json TypeScript preset that resolves with base.json", () => {
    const packageDir = path.join(projectRoot, "packages/oxc-config");
    const root = makeTempDir("oxc-effect-tsconfig");
    const tsc = path.join(projectRoot, "node_modules/.bin/tsc");

    write(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { noEmit: true },
        extends: path.join(packageDir, "effect.json")
      })
    );

    const shown = spawnSync(tsc, ["--showConfig", "-p", path.join(root, "tsconfig.json")], {
      cwd: root,
      encoding: "utf-8"
    });

    expect(shown.status).toBe(0);

    const resolved = z
      .object({
        compilerOptions: z.object({
          noUncheckedIndexedAccess: z.boolean(),
          strict: z.boolean()
        })
      })
      .parse(JSON.parse(shown.stdout));

    const manifest = z
      .object({
        exports: z.record(z.string(), z.unknown()),
        files: z.array(z.string())
      })
      .parse(JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf-8")));

    expect(manifest.files).toContain("effect.json");
    expect(manifest.exports["./effect.json"]).toBe("./effect.json");
    expect(resolved.compilerOptions.strict).toBeTruthy();
    expect(resolved.compilerOptions.noUncheckedIndexedAccess).toBeTruthy();
  });

  it.each([
    {
      effectScope: ["apps/server"],
      label: "directory-scoped",
      runtimeFile: "apps/server/src/service.ts",
      testFile: "apps/server/src/service.test.ts"
    },
    {
      effectScope: ["."],
      label: "repo-wide",
      runtimeFile: "src/service.ts",
      testFile: "src/service.test.ts"
    }
  ])(
    "enforces all anti-slop-effect rules in $label effect scope and honors caller overrides",
    ({ effectScope, runtimeFile, testFile }) => {
      const root = makeTempDir("oxc-anti-slop-effect");
      write(root, runtimeFile, antiSlopEffectSample);
      write(root, testFile, antiSlopEffectTestImportSample);

      const defaultConfig = createOxlintConfig({
        frameworks: { effect: effectScope },
        options: { typeAware: false, typeCheck: false },
        root
      });

      write(root, "oxlint.config.mjs", `export default ${JSON.stringify(defaultConfig)};\n`);

      const defaultDiagnostics = lintDiagnostics(root, runtimeFile);
      const defaultCodes = new Set(defaultDiagnostics.map(({ code }) => code));

      for (const code of allAntiSlopEffectCodes) {
        expect(defaultCodes).toContain(code);
      }

      expect(
        linesFor(
          root,
          runtimeFile,
          defaultDiagnostics,
          "anti-slop-effect(no-manual-effect-error-tag)"
        )
      ).toStrictEqual([
        'export const fromCatch = Effect.catch((error) => (error._tag === "NotFound" ? 1 : 2));',
        'error.reason._tag === "Timeout" ? 1 : 2'
      ]);
      expect(
        linesFor(
          root,
          runtimeFile,
          defaultDiagnostics,
          "anti-slop-effect(no-manual-tagged-construction)"
        )
      ).toStrictEqual([
        'export const manualTaggedObject = { _tag: "Ready", payload: 1 };',
        'export const flaggedToEqual = expect(value).toEqual({ _tag: "BlockedError" });',
        'export const flaggedToStrictEqual = expect(value).toStrictEqual({ _tag: "BlockedError" });',
        'export const flaggedToContainEqual = expect(value).toContainEqual({ _tag: "BlockedError" });'
      ]);
      expect(
        linesFor(
          root,
          runtimeFile,
          defaultDiagnostics,
          "anti-slop-effect(no-manual-tag-comparison)"
        )
      ).toStrictEqual(['export const manualTagCheck = value._tag === "Ready";']);
      expect(
        linesFor(
          root,
          runtimeFile,
          defaultDiagnostics,
          "anti-slop-effect(no-service-constructor-imports)"
        )
      ).toStrictEqual(['import { makeIssueService } from "./issue-service.ts";']);
      expect(
        linesFor(root, runtimeFile, defaultDiagnostics, "anti-slop-effect(prefer-effect-match)")
      ).toStrictEqual([
        'export const chainedTernary = kind === "a" ? 1 : kind === "b" ? 2 : 3;',
        'export const nestedChain = ready ? (kind === "a" ? 1 : kind === "b" ? 2 : 3) : 0;'
      ]);
      const testCodes = lintCodes(root, testFile);

      expect(testCodes).toContain("anti-slop-effect(no-manual-tag-comparison)");
      expect(testCodes).not.toContain("anti-slop-effect(no-service-constructor-imports)");

      const overriddenConfig = createOxlintConfig({
        frameworks: { effect: effectScope },
        options: { typeAware: false, typeCheck: false },
        root,
        rules: { "anti-slop-effect/prefer-effect-match": "off" }
      });

      write(root, "oxlint.config.mjs", `export default ${JSON.stringify(overriddenConfig)};\n`);

      const overriddenCodes = lintCodes(root, runtimeFile);

      expect(overriddenCodes).not.toContain("anti-slop-effect(prefer-effect-match)");

      for (const code of allAntiSlopEffectCodes.filter(
        (entry) => entry !== "anti-slop-effect(prefer-effect-match)"
      )) {
        expect(overriddenCodes).toContain(code);
      }
    }
  );

  it("keeps anti-slop-effect out of non-Effect directories and disabled configs", () => {
    const root = makeTempDir("oxc-anti-slop-effect-isolation");
    write(root, "apps/server/src/service.ts", antiSlopEffectSample);
    write(root, "packages/plain/src/service.ts", antiSlopEffectSample);

    const scopedTunedConfig = createOxlintConfig({
      frameworks: { effect: ["apps/server"] },
      options: { typeAware: false, typeCheck: false },
      root,
      rules: { "anti-slop-effect/prefer-effect-match": "warn" }
    });

    write(root, "oxlint.config.mjs", `export default ${JSON.stringify(scopedTunedConfig)};\n`);

    const serverCodes = lintCodes(root, "apps/server/src/service.ts");
    const plainCodes = lintCodes(root, "packages/plain/src/service.ts");

    for (const code of allAntiSlopEffectCodes) {
      expect(serverCodes).toContain(code);
      expect(plainCodes).not.toContain(code);
    }

    const disabledConfig = createOxlintConfig({
      options: { typeAware: false, typeCheck: false },
      root
    });

    write(root, "oxlint.config.mjs", `export default ${JSON.stringify(disabledConfig)};\n`);

    const disabledCodes = lintCodes(root, "apps/server/src/service.ts");

    for (const code of allAntiSlopEffectCodes) {
      expect(disabledCodes).not.toContain(code);
    }
  });

  it("resolves and runs the packed anti-slop-effect plugin from dist/", () => {
    const packageDir = path.join(projectRoot, "packages/oxc-config");

    const packed = spawnSync(process.execPath, ["run", "--cwd", packageDir, "prepack"], {
      cwd: projectRoot,
      encoding: "utf-8",
      env: oxlintEnv
    });

    expect(packed.status).toBe(0);

    const manifest = z
      .object({ files: z.array(z.string()) })
      .parse(JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf-8")));

    expect(manifest.files).toContain("dist");
    expect(manifest.files).toContain("THIRD_PARTY_LICENSES.md");
    expect(existsSync(path.join(packageDir, "THIRD_PARTY_LICENSES.md"))).toBeTruthy();

    const packedPluginPath = path.join(packageDir, "dist/anti-slop-effect-plugin.mjs");
    expect(existsSync(packedPluginPath)).toBeTruthy();

    const root = makeTempDir("oxc-anti-slop-effect-packed");
    write(root, "src/service.ts", antiSlopEffectSample);

    const packedEntryUrl = pathToFileURL(path.join(packageDir, "dist/oxlint.mjs")).href;

    write(
      root,
      "oxlint.config.mjs",
      `import { createOxlintConfig } from ${JSON.stringify(packedEntryUrl)};

const config = createOxlintConfig({
  frameworks: { effect: ["."] },
  options: { typeAware: false, typeCheck: false },
  root: ${JSON.stringify(root)}
});

const hasPackedPlugin = (config.jsPlugins ?? []).some(
  (plugin) => typeof plugin === "object" && plugin.specifier === ${JSON.stringify(packedPluginPath)}
);

if (!hasPackedPlugin) {
  throw new Error("Expected packed config to resolve dist/anti-slop-effect-plugin.mjs");
}

export default config;
`
    );

    const packedCodes = lintCodes(root, "src/service.ts");

    for (const code of allAntiSlopEffectCodes) {
      expect(packedCodes).toContain(code);
    }
  });
});
