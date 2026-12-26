import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vite-plus/test";
import * as z from "zod";

import { createTempDirSync } from "../packages/kit/src/temp.ts";
import type { CreateOxlintConfigOptions } from "../packages/oxc-config/src/oxlint.ts";
import { createOxlintConfig } from "../packages/oxc-config/src/oxlint.ts";
import { createFiles, makeTempDir, write } from "./helpers.ts";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const oxlint = path.join(projectRoot, "packages/oxc-config/node_modules/.bin/oxlint");

const component = `export var count = 1;

export function List({ items }: { items: string[] }) {
  return (
    <ul style={{ color: "red" }}>
      <img src="/x.png" />
      {items.map((item) => <li>{item}</li>)}
      {items.map((item, index) => <li key={index}>{item}</li>)}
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

const betterResultSample = `export const early = Result.err({ code: "EARLY" });

import { Err, Result, Result as R, TaggedError } from "better-result";

export class NotFoundError extends TaggedError("NotFoundError")<{ id: string; message: string }> {}

declare const existing: NotFoundError;
declare function read(): number;

export const plainObject = R.err({ code: "NOT_FOUND", message: "gone" });
export const plainString = R.err("unavailable");
export const plainTemplate = R.err(\`missing\`);
export const plainArray = R.err(["a"]);
export const builtInError = R.err(new Error("boom"));
export const builtInTypeError = R.err(new TypeError("boom"));
export const optionalCall = R.err(Error?.("boom"));
export const asserted = R.err({ code: "X" } as const);
export const satisfied = R.err({ code: "X" } satisfies object);
export const constructed = new Err({ code: "X" });
export const caughtObject = R.try({ catch: (cause) => ({ cause, message: "bad" }), try: read });
export const quotedCatch = R.try({ "catch": () => ({ code: "X" }), try: read });
export const caughtBlock = R.tryPromise({
  catch: (cause) => {
    if (cause instanceof NotFoundError) {
      return new NotFoundError({ id: cause.id, message: cause.message });
    }

    return "unknown";
  },
  try: async () => read()
});
export const tagged = R.err(new NotFoundError({ id: "1", message: "gone" }));
export const passedOn = R.err(existing);
export const taggedCatch = R.try({
  catch: () => new NotFoundError({ id: "1", message: "x" }),
  try: read
});
export const nestedReturn = R.try({
  catch: () => {
    function describe() {
      return { message: "inner" };
    }

    return new NotFoundError({ id: "1", message: describe().message });
  },
  try: read
});

export function unrelated() {
  return { code: "NOT_FOUND" };
}
`;

const taggedErrorSample = `import { TaggedError as Tagged } from "better-result";

export class GoneError extends Tagged("GoneError")<{ message: string }> {}
export const Inline = class extends Tagged("Inline")<{ message: string }> {};

function LocalFactory(name: string) {
  return class {
    readonly name = name;
  };
}

export class Unrelated extends LocalFactory("Unrelated") {}
`;

const otherResultSample = `import { Result } from "./result.ts";

export const local = Result.err({ code: "NOT_FOUND" });
`;

const plainResultErrorCode = "better-result(no-plain-result-error)";
const outsideErrorsFileCode = "better-result(no-tagged-error-outside-errors-file)";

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
  ),
  number_of_files: z.number()
});

// `vp test` sets VP_VERSION, which makes Oxlint expect a Vite+ config with a `lint` field.
const oxlintEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => key !== "VP_VERSION")
);

function lintProject(root: string, mode: "nested" | "standalone" = "standalone") {
  const configArgs = mode === "nested" ? [] : ["-c", "oxlint.config.mjs"];

  const files = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: root })].filter(
    (file) => path.basename(file) !== "oxlint.config.ts"
  );

  const result = spawnSync(oxlint, [...configArgs, "-f", "json", ...files], {
    cwd: root,
    encoding: "utf-8",
    env: oxlintEnv,
    timeout: 20_000
  });

  if (result.error) {
    throw result.error;
  }

  if (!result.stdout.trimStart().startsWith("{")) {
    throw new Error(result.stderr || result.stdout || "Oxlint produced no report");
  }

  const report = oxlintReportSchema.parse(JSON.parse(result.stdout));
  expect(report.number_of_files).toBe(files.length);

  // Batched fixtures are disposed before the individual tests query their diagnostics.
  const sources = new Map(
    files.map((file) => [file, readFileSync(path.join(root, file), "utf-8").split("\n")])
  );

  function diagnosticsFor(target: string) {
    expect(files).toContain(target);

    return report.diagnostics.filter(({ filename }) => filename === target);
  }

  return {
    codes(target: string) {
      return new Set(diagnosticsFor(target).map(({ code }) => code));
    },
    lines(target: string, rule: string) {
      const lines = sources.get(target);

      return diagnosticsFor(target)
        .filter(({ code }) => code === rule)
        .map(({ labels }) => {
          const line = labels[0]?.span.line;

          if (line === undefined) {
            throw new Error(`Expected a source span for ${rule} in ${target}`);
          }

          return line;
        })
        .toSorted((left, right) => left - right)
        .map((line) => lines?.[line - 1]?.trim());
    }
  };
}

interface LintProject {
  readonly files: Record<string, string>;
  readonly tuning: Pick<
    CreateOxlintConfigOptions,
    "rules" | "vitestExcludeFiles" | "playwrightFiles" | "settings"
  >;
}

// Register data during test collection. The first assertion runs Oxlint once for the
// whole set, with an independent config and manifest tree per project.
const projects: LintProject[] = [];
let cachedReport: ReturnType<typeof lintProject> | Error | undefined;

function lintPresets() {
  using sandbox = createTempDirSync("oxc-presets");
  const root = sandbox.path;
  const options = { typeAware: false, typeCheck: false };
  // Oxlint discovers nested .ts configs (not .mjs) in the fixture tree.
  // Only the root config can set options.
  const shared = createOxlintConfig({ options, root }).options;
  write(root, "oxlint.config.ts", `export default ${JSON.stringify({ options: shared })};\n`);

  for (const [index, { files, tuning }] of projects.entries()) {
    const directory = createFiles(path.join(root, String(index)), files);

    const { options: projectOptions, ...config } = createOxlintConfig({
      ...tuning,
      options,
      root: directory
    });

    expect(projectOptions, `Oxlint options for project ${index}`).toStrictEqual(shared);
    write(directory, "oxlint.config.ts", `export default ${JSON.stringify(config)};\n`);
  }

  return lintProject(root, "nested");
}

function presetReport() {
  if (!cachedReport) {
    try {
      cachedReport = lintPresets();
    } catch (cause) {
      cachedReport = cause instanceof Error ? cause : new Error("Oxlint batch failed", { cause });
    }
  }

  if (cachedReport instanceof Error) {
    throw cachedReport;
  }

  return cachedReport;
}

function defineProject(files: LintProject["files"], tuning: LintProject["tuning"] = {}) {
  const prefix = String(projects.length);
  projects.push({ files, tuning });

  return {
    codes: (file: string) => presetReport().codes(path.posix.join(prefix, file)),
    lines: (file: string, rule: string) => presetReport().lines(path.posix.join(prefix, file), rule)
  };
}

const scopes = [
  { label: "directory-scoped", scope: "apps/server" },
  { label: "repo-wide", scope: "." }
];

function frameworkManifest(directory: string, dependencies: Record<string, string>) {
  const contents = JSON.stringify({ dependencies });

  if (directory === ".") {
    return { "package.json": contents };
  }

  return {
    "package.json": JSON.stringify({ workspaces: ["apps/*"] }),
    [path.posix.join(directory, "package.json")]: contents
  };
}

function betterResultManifest(directory: string) {
  return frameworkManifest(directory, { "better-result": "3.0.1" });
}

function effectManifest(directory: string) {
  return frameworkManifest(directory, { effect: "4.0.5" });
}

describe("oxc-config frameworks", () => {
  const reactFiles = {
    "apps/web/components.json": "{}",
    "apps/web/list.tsx": component,
    "apps/web/package.json": JSON.stringify({ peerDependencies: { react: "*" } }),
    "package.json": JSON.stringify({ workspaces: ["apps/*"] }),
    "tmp/copy/components.json": "{}",
    "tmp/copy/list.tsx": component,
    "tmp/copy/package.json": JSON.stringify({ dependencies: { react: "*" } })
  };

  const reactOptions = {
    rules: { "react/jsx-key": "off" },
    settings: {
      "react-doctor": { onlyExportComponents: { allowExportNames: ["buttonVariants"] } }
    }
  } satisfies LintProject["tuning"];

  const react = defineProject(reactFiles, reactOptions);

  it("loads bundled plugins in detected workspaces and honors scoped rule tuning", () => {
    const root = createFiles(makeTempDir("oxc-frameworks"), reactFiles);

    const config = createOxlintConfig({
      ...reactOptions,
      options: { typeAware: false, typeCheck: false },
      root
    });

    expect(config.settings?.["react-doctor"]).toStrictEqual({
      onlyExportComponents: { allowExportNames: ["buttonVariants"] },
      portedRuleMode: "curated"
    });
    expect(
      createOxlintConfig({ root, settings: { "react-doctor": { portedRuleMode: "all" } } })
        .settings?.["react-doctor"]
    ).toStrictEqual({ portedRuleMode: "all" });

    const web = react.codes("apps/web/list.tsx");
    const scratch = react.codes("tmp/copy/list.tsx");

    expect(web).toContain("eslint(no-var)");
    expect(scratch).toContain("eslint(no-var)");
    expect(web).not.toContain("react(jsx-key)");

    for (const code of [
      "jsx-a11y(alt-text)",
      "react-doctor(no-array-index-as-key)",
      "shadcn(no-inline-styles)"
    ]) {
      expect(web).toContain(code);
      expect(scratch).not.toContain(code);
    }
  });

  it.each([
    { dependency: "@tanstack/react-router", doctor: ".", tanstack: "apps/web" },
    { dependency: "@tanstack/react-start", doctor: "apps/web", tanstack: "." },
    { dependency: "@tanstack/react-router", doctor: "apps", tanstack: "apps/web" },
    { dependency: "@tanstack/react-start", doctor: "apps/web", tanstack: "apps/admin" }
  ])(
    "applies React Doctor's TanStack rules at the intersection of $doctor and $tanstack",
    ({ dependency, doctor, tanstack }) => {
      const root = makeTempDir("oxc-frameworks");
      write(root, "pnpm-workspace.yaml", "packages:\n  - apps\n  - apps/*\n");
      write(
        root,
        path.join(doctor, "package.json"),
        JSON.stringify({ dependencies: { react: "*" } })
      );
      write(
        root,
        path.join(tanstack, "package.json"),
        JSON.stringify({ devDependencies: { [dependency]: "*" } })
      );
      const config = createOxlintConfig({ root });

      const overrides = config.overrides?.filter(
        (override) => override.rules?.["react-doctor/tanstack-start-no-anchor-element"] === "error"
      );

      expect(overrides?.map((override) => override.files)).toStrictEqual(
        tanstack === "apps/admin" ? [] : [["apps/web/**"]]
      );
    }
  );

  it.each([
    { kind: "React", manifest: JSON.stringify({ peerDependencies: { react: "*" } }) },
    { kind: "malformed", manifest: "{" }
  ])("ignores $kind manifests in node_modules under a recursive workspace glob", ({ manifest }) => {
    const root = makeTempDir("oxc-frameworks");
    write(root, "package.json", JSON.stringify({ workspaces: ["components/**"] }));
    write(root, "components/a/package.json", JSON.stringify({ dependencies: { react: "*" } }));
    write(root, "components/a/node_modules/dep/package.json", manifest);

    const overrides = createOxlintConfig({ root }).overrides?.filter(
      (override) => override.rules?.["react-doctor/no-array-index-as-key"] !== undefined
    );

    expect(overrides?.map((override) => override.files)).toStrictEqual([["components/a/**"]]);
  });

  const companion = defineProject({
    "src/status.ts": `export var sentinel = 1;

export const Status = { Closed: "closed", Open: "open" } as const;

export type Status = (typeof Status)[keyof typeof Status];
`
  });

  it("allows companion value and type declarations in the base config", () => {
    const codes = companion.codes("src/status.ts");

    expect(codes).toContain("eslint(no-var)");
    expect(codes).not.toContain("eslint(no-redeclare)");
  });

  const effectCases = scopes.map(({ label, scope }) => {
    const anonFile = path.posix.join(scope, "src/anon.ts");
    const effectFile = path.posix.join(scope, "src/effect.ts");
    const excludedTest = path.posix.join(scope, "e2e/smoke.test.ts");
    const itTest = path.posix.join(scope, "src/effect.test.ts");
    const testCallFile = path.posix.join(scope, "src/uses-test.test.ts");

    const files = {
      ...effectManifest(scope),
      [anonFile]: anonymousFunctionSample,
      [effectFile]: effectSample,
      [excludedTest]: topLevelTestCall,
      [itTest]: topLevelItTest,
      [testCallFile]: topLevelTestCall
    };

    return {
      anonFile,
      effectFile,
      excludedTest,
      itTest,
      label,
      lint: defineProject(files, {
        rules: { "unicorn/no-array-for-each": "error" },
        vitestExcludeFiles: [path.posix.join(scope, "e2e/**")]
      }),
      overridden: defineProject(files, { rules: { "eslint/func-names": "off" } }),
      testCallFile
    };
  });

  it.each(effectCases)(
    "applies $label effect rules and honors caller overrides",
    ({ anonFile, effectFile, excludedTest, itTest, lint, overridden, testCallFile }) => {
      const effectCodes = lint.codes(effectFile);

      expect(effectCodes).not.toContain("eslint(func-names)");
      expect(effectCodes).not.toContain("typescript(no-invalid-void-type)");
      expect(effectCodes).not.toContain("unicorn(throw-new-error)");
      expect(effectCodes).not.toContain("unicorn(no-array-method-this-argument)");
      expect(effectCodes).toContain("unicorn(no-array-for-each)");
      expect(lint.codes(anonFile)).toContain("eslint(func-names)");
      expect(lint.lines(effectFile, "perfectionist(sort-objects)")).toStrictEqual([
        "export const r7 = { z: Other.String, a: 2 };"
      ]);
      expect(lint.codes(itTest)).not.toContain("vitest(consistent-test-it)");
      expect(lint.codes(testCallFile)).toContain("vitest(consistent-test-it)");
      expect(lint.codes(excludedTest)).not.toContain("vitest(consistent-test-it)");

      expect(overridden.codes(anonFile)).not.toContain("eslint(func-names)");
    }
  );

  const plainEffect = defineProject({
    ...effectManifest("apps/server"),
    "packages/plain/src/effect.test.ts": topLevelItTest,
    "packages/plain/src/effect.ts": effectSample
  });

  it("keeps the effect preset out of directories outside its scope", () => {
    const plainCodes = plainEffect.codes("packages/plain/src/effect.ts");

    expect(plainCodes).toContain("eslint(func-names)");
    expect(plainCodes).toContain("typescript(no-invalid-void-type)");
    expect(plainCodes).toContain("unicorn(throw-new-error)");
    expect(plainCodes).toContain("unicorn(no-array-for-each)");
    expect(plainCodes).toContain("unicorn(no-array-method-this-argument)");
    expect(
      plainEffect.lines("packages/plain/src/effect.ts", "perfectionist(sort-objects)")
    ).toStrictEqual([
      'export class MyErr extends Schema.TaggedError<MyErr>()("MyErr", { z: 1, a: 2 }) {}',
      "export const r4 = Effect.all({ z: 1, a: 2 });",
      "export const r4b = Effect.allWith({ z: 1, a: 2 });",
      "export const r5 = Schema.Struct({ z: 1, a: 2 });",
      "const callFields = { z: Schema.NullOr(1), a: Schema.NullOr(2) };",
      "const memberFields = { z: Schema.String, a: Schema.Number };",
      "export const r7 = { z: Other.String, a: 2 };"
    ]);
    expect(plainEffect.codes("packages/plain/src/effect.test.ts")).toContain(
      "vitest(consistent-test-it)"
    );
  });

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
    expect(resolved.compilerOptions.strict).toBe(true);
    expect(resolved.compilerOptions.noUncheckedIndexedAccess).toBe(true);
  });

  const serviceCases = scopes.map(({ label, scope }) => {
    const runtimeFile = path.posix.join(scope, "src/service.ts");
    const testFile = path.posix.join(scope, "src/service.test.ts");

    const files = {
      ...effectManifest(scope),
      [runtimeFile]: antiSlopEffectSample,
      [testFile]: antiSlopEffectTestImportSample
    };

    return {
      label,
      lint: defineProject(files),
      overridden: defineProject(files, {
        rules: { "anti-slop-effect/prefer-effect-match": "off" }
      }),
      runtimeFile,
      testFile
    };
  });

  it.each(serviceCases)(
    "enforces all anti-slop-effect rules in $label effect scope and honors caller overrides",
    ({ lint, overridden, runtimeFile, testFile }) => {
      expect(lint.lines(runtimeFile, "anti-slop-effect(no-manual-effect-error-tag)")).toStrictEqual(
        [
          'export const fromCatch = Effect.catch((error) => (error._tag === "NotFound" ? 1 : 2));',
          'error.reason._tag === "Timeout" ? 1 : 2'
        ]
      );
      expect(
        lint.lines(runtimeFile, "anti-slop-effect(no-manual-tagged-construction)")
      ).toStrictEqual([
        'export const manualTaggedObject = { _tag: "Ready", payload: 1 };',
        'export const flaggedToEqual = expect(value).toEqual({ _tag: "BlockedError" });',
        'export const flaggedToStrictEqual = expect(value).toStrictEqual({ _tag: "BlockedError" });',
        'export const flaggedToContainEqual = expect(value).toContainEqual({ _tag: "BlockedError" });'
      ]);
      expect(lint.lines(runtimeFile, "anti-slop-effect(no-manual-tag-comparison)")).toStrictEqual([
        'export const manualTagCheck = value._tag === "Ready";'
      ]);
      expect(
        lint.lines(runtimeFile, "anti-slop-effect(no-service-constructor-imports)")
      ).toStrictEqual(['import { makeIssueService } from "./issue-service.ts";']);
      expect(lint.lines(runtimeFile, "anti-slop-effect(prefer-effect-match)")).toStrictEqual([
        'export const chainedTernary = kind === "a" ? 1 : kind === "b" ? 2 : 3;',
        'export const nestedChain = ready ? (kind === "a" ? 1 : kind === "b" ? 2 : 3) : 0;'
      ]);
      const testCodes = lint.codes(testFile);

      expect(testCodes).toContain("anti-slop-effect(no-manual-tag-comparison)");
      expect(testCodes).not.toContain("anti-slop-effect(no-service-constructor-imports)");

      const overriddenCodes = overridden.codes(runtimeFile);
      expect(overriddenCodes).not.toContain("anti-slop-effect(prefer-effect-match)");

      for (const code of allAntiSlopEffectCodes.filter(
        (entry) => entry !== "anti-slop-effect(prefer-effect-match)"
      )) {
        expect(overriddenCodes).toContain(code);
      }
    }
  );

  it("keeps anti-slop-effect out of non-Effect directories and packages without Effect", () => {
    const root = makeTempDir("oxc-anti-slop-effect-isolation");
    createFiles(root, effectManifest("apps/server"));
    write(root, "apps/server/src/service.ts", antiSlopEffectSample);
    write(root, "packages/plain/src/service.ts", antiSlopEffectSample);

    const scopedTunedConfig = createOxlintConfig({
      options: { typeAware: false, typeCheck: false },
      root,
      rules: { "anti-slop-effect/prefer-effect-match": "warn" }
    });

    write(root, "oxlint.config.mjs", `export default ${JSON.stringify(scopedTunedConfig)};\n`);

    const lint = lintProject(root);
    const serverCodes = lint.codes("apps/server/src/service.ts");
    const plainCodes = lint.codes("packages/plain/src/service.ts");

    for (const code of allAntiSlopEffectCodes) {
      expect(serverCodes).toContain(code);
      expect(plainCodes).not.toContain(code);
    }

    write(root, "apps/server/package.json", "{}");

    const disabledConfig = createOxlintConfig({
      options: { typeAware: false, typeCheck: false },
      root
    });

    write(root, "oxlint.config.mjs", `export default ${JSON.stringify(disabledConfig)};\n`);

    const disabledCodes = lintProject(root).codes("apps/server/src/service.ts");

    for (const code of allAntiSlopEffectCodes) {
      expect(disabledCodes).not.toContain(code);
    }
  });

  const resultCases = scopes.map(({ label, scope }) => {
    const otherFile = path.posix.join(scope, "src/other.ts");
    const runtimeFile = path.posix.join(scope, "src/result.ts");

    const files = {
      ...betterResultManifest(scope),
      [otherFile]: otherResultSample,
      [runtimeFile]: betterResultSample
    };

    return {
      label,
      lint: defineProject(files),
      otherFile,
      overridden: defineProject(files, { rules: { "better-result/no-plain-result-error": "off" } }),
      runtimeFile
    };
  });

  it.each(resultCases)(
    "rejects plain better-result errors in $label scope and honors caller overrides",
    ({ lint, otherFile, overridden, runtimeFile }) => {
      expect(lint.lines(runtimeFile, plainResultErrorCode)).toStrictEqual([
        'export const early = Result.err({ code: "EARLY" });',
        'export const plainObject = R.err({ code: "NOT_FOUND", message: "gone" });',
        'export const plainString = R.err("unavailable");',
        "export const plainTemplate = R.err(`missing`);",
        'export const plainArray = R.err(["a"]);',
        'export const builtInError = R.err(new Error("boom"));',
        'export const builtInTypeError = R.err(new TypeError("boom"));',
        'export const optionalCall = R.err(Error?.("boom"));',
        'export const asserted = R.err({ code: "X" } as const);',
        'export const satisfied = R.err({ code: "X" } satisfies object);',
        'export const constructed = new Err({ code: "X" });',
        'export const caughtObject = R.try({ catch: (cause) => ({ cause, message: "bad" }), try: read });',
        'export const quotedCatch = R.try({ "catch": () => ({ code: "X" }), try: read });',
        'return "unknown";'
      ]);
      expect(lint.lines(runtimeFile, "unicorn(throw-new-error)")).toStrictEqual([]);
      expect(lint.codes(otherFile)).not.toContain(plainResultErrorCode);

      expect(overridden.codes(runtimeFile)).not.toContain(plainResultErrorCode);
    }
  );

  const allowedErrorFiles = [
    "apps/server/src/errors.ts",
    "apps/server/src/trade/trade.errors.ts",
    "apps/server/tests/trade.test.ts"
  ];

  const errorFiles = {
    ...betterResultManifest("apps/server"),
    ...Object.fromEntries(
      [...allowedErrorFiles, "apps/server/src/trade/trade.service.ts"].map((file) => [
        file,
        taggedErrorSample
      ])
    )
  };

  const errors = defineProject(errorFiles);

  const errorsTuned = defineProject(errorFiles, {
    rules: { "better-result/no-tagged-error-outside-errors-file": "off" }
  });

  it("keeps TaggedError classes in errors files and tests", () => {
    expect(
      errors.lines("apps/server/src/trade/trade.service.ts", outsideErrorsFileCode)
    ).toStrictEqual([
      'export class GoneError extends Tagged("GoneError")<{ message: string }> {}',
      'export const Inline = class extends Tagged("Inline")<{ message: string }> {};'
    ]);

    for (const file of allowedErrorFiles) {
      expect(errors.codes(file)).not.toContain(outsideErrorsFileCode);
    }

    expect(errorsTuned.codes("apps/server/src/trade/trade.service.ts")).not.toContain(
      outsideErrorsFileCode
    );
  });

  const scopedResult = defineProject(
    {
      ...betterResultManifest("apps/server"),
      "apps/server/src/result.ts": betterResultSample,
      "packages/plain/src/result.ts": betterResultSample
    },
    { rules: { "better-result/no-plain-result-error": "warn" } }
  );

  it("keeps the better-result preset out of directories outside its scope", () => {
    const serverCodes = scopedResult.codes("apps/server/src/result.ts");
    const plainCodes = scopedResult.codes("packages/plain/src/result.ts");

    expect(serverCodes).toContain(plainResultErrorCode);
    expect(serverCodes).not.toContain("unicorn(throw-new-error)");
    expect(plainCodes).not.toContain(plainResultErrorCode);
    expect(plainCodes).toContain("unicorn(throw-new-error)");
  });

  it("resolves and runs the packed framework JS plugins from dist/", () => {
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
    expect(existsSync(path.join(packageDir, "THIRD_PARTY_LICENSES.md"))).toBe(true);

    const packedPluginPath = path.join(packageDir, "dist/anti-slop-effect-plugin.mjs");
    expect(existsSync(packedPluginPath)).toBe(true);

    const root = makeTempDir("oxc-anti-slop-effect-packed");
    createFiles(root, effectManifest("."));
    write(root, "src/service.ts", antiSlopEffectSample);

    const packedEntryUrl = pathToFileURL(path.join(packageDir, "dist/oxlint.mjs")).href;

    write(
      root,
      "oxlint.config.mjs",
      `import { createOxlintConfig } from ${JSON.stringify(packedEntryUrl)};

const config = createOxlintConfig({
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

    const packedCodes = lintProject(root).codes("src/service.ts");

    for (const code of allAntiSlopEffectCodes) {
      expect(packedCodes).toContain(code);
    }

    const packedBetterResultPath = path.join(packageDir, "dist/better-result-plugin.mjs");
    expect(existsSync(packedBetterResultPath)).toBe(true);

    const resultRoot = makeTempDir("oxc-better-result-packed");
    createFiles(resultRoot, betterResultManifest("."));
    write(resultRoot, "src/result.ts", betterResultSample);
    write(
      resultRoot,
      "oxlint.config.mjs",
      `import { createOxlintConfig } from ${JSON.stringify(packedEntryUrl)};

const config = createOxlintConfig({
  options: { typeAware: false, typeCheck: false },
  root: ${JSON.stringify(resultRoot)}
});

// Repo-wide \`better-result\` sits in \`extends\`, not top-level \`jsPlugins\`.
if (!JSON.stringify(config).includes(${JSON.stringify(JSON.stringify(packedBetterResultPath))})) {
  throw new Error("Expected packed config to resolve dist/better-result-plugin.mjs");
}

export default config;
`
    );

    expect(lintProject(resultRoot).codes("src/result.ts")).toContain(plainResultErrorCode);
  });

  const playwrightManifest = {
    "package.json": JSON.stringify({ devDependencies: { "@playwright/test": "^1.60.0" } })
  };

  const playwright = defineProject(
    {
      ...playwrightManifest,
      "src/app.ts": `export async function load(page: { waitForLoadState(state: string): Promise<void> }) {
  await page.waitForLoadState("networkidle");
}
`,
      "tests/e2e/empty-pattern.spec.ts": `import { expect, test } from "@playwright/test";

export const customTest = test.extend<{ value: number }>({
  value: async ({}, use) => {
    await use(1);
  }
});

test("uses expect", () => {
  expect(1).toBe(1);
});
`,
      "tests/e2e/helpers/login.ts": `import type { Page } from "@playwright/test";

export async function waitAfterLogin(page: Page) {
  await page.waitForTimeout(50);
}
`,
      "tests/e2e/login.spec.ts": `import { expect, test } from "@playwright/test";

test("loads dashboard", async ({ page }) => {
  await page.waitForTimeout(50);
  await page.waitForLoadState("networkidle");
  await page.getByRole("button").click({ force: true });
  expect(await page.getByRole("heading").getAttribute("data-ready")).toBe("true");
  expect(page.url()).toBeTruthy();
});
`,
      "tests/unit/math.spec.ts": `import { expect, it } from "vitest";

it.only("checks membership", () => {
  const items = new Set(["A"]);
  expect(items.has("A")).toBe(true);
  expect(items.has("B")).toBe(false);
  expect(items.has("A")).toBeTruthy();
  expect(items.has("B")).toBeFalsy();
});
`
    },
    {
      rules: { "no-empty-pattern": "error", "playwright/no-force-option": "off" },
      vitestExcludeFiles: ["tests/node/**"]
    }
  );

  it("auto-detects @playwright/test, scopes playwright rules away from Vitest, and isolates caller overrides", () => {
    const e2eCodes = playwright.codes("tests/e2e/login.spec.ts");
    const helperCodes = playwright.codes("tests/e2e/helpers/login.ts");
    const unitCodes = playwright.codes("tests/unit/math.spec.ts");
    const srcCodes = playwright.codes("src/app.ts");

    expect(e2eCodes).toContain("mts(no-test-sleep)");
    expect(e2eCodes).not.toContain("playwright(no-wait-for-timeout)");
    expect(e2eCodes).toContain("playwright(no-networkidle)");
    expect(e2eCodes).toContain("playwright(prefer-web-first-assertions)");
    expect(e2eCodes).not.toContain("playwright(no-force-option)");
    expect([...e2eCodes].filter((code) => code.startsWith("vitest("))).toHaveLength(0);

    expect(helperCodes).toContain("playwright(no-wait-for-timeout)");
    expect(helperCodes).not.toContain("mts(no-test-sleep)");

    // Unit `*.spec.ts` files outside `e2e/**` stay in the Vitest preset by default.
    expect(unitCodes).toContain("vitest(no-focused-tests)");
    expect(
      playwright.lines("tests/unit/math.spec.ts", "vitest(prefer-strict-boolean-matchers)")
    ).toStrictEqual([
      'expect(items.has("A")).toBeTruthy();',
      'expect(items.has("B")).toBeFalsy();'
    ]);
    expect(unitCodes).not.toContain("vitest(prefer-to-be-truthy)");
    expect(unitCodes).not.toContain("vitest(prefer-to-be-falsy)");
    expect([...unitCodes].filter((code) => code.startsWith("playwright("))).toHaveLength(0);
    expect([...srcCodes].filter((code) => code.startsWith("playwright("))).toHaveLength(0);

    expect(playwright.codes("tests/e2e/empty-pattern.spec.ts")).toContain(
      "eslint(no-empty-pattern)"
    );
  });

  const customPlaywright = defineProject(
    {
      ...playwrightManifest,
      "browser/login.pw.ts": `import { expect, test } from "@playwright/test";

export function resetForTests() {}

test("signs in", async ({ page }) => {
  await expect(page.getByRole("main")).toBeVisible();
});
`
    },
    { playwrightFiles: ["browser/**/*.pw.ts"] }
  );

  it("exempts custom playwrightFiles from production guards and preserves manual playwright plugins when inactive", () => {
    const customCodes = customPlaywright.codes("browser/login.pw.ts");
    expect(customCodes).not.toContain("mts(no-test-imports-in-production)");
    expect(customCodes).not.toContain("mts(no-test-hooks-in-production)");

    // Without `@playwright/test` declared, caller-supplied `playwright/*` rules stay intact.
    const manualRoot = makeTempDir("oxc-playwright-manual");
    write(manualRoot, "package.json", JSON.stringify({ devDependencies: {} }));

    const manualConfig = createOxlintConfig({
      options: { typeAware: false, typeCheck: false },
      root: manualRoot,
      rules: { "playwright/no-focused-test": "error" }
    });

    expect(manualConfig.rules?.["playwright/no-focused-test"]).toBe("error");
  });
});
