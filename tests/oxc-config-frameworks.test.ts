import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
  const lines = readFileSync(path.join(root, target), "utf-8").split("\n");

  return lintDiagnostics(root, target)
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
});
