import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import type { DummyRuleMap, OxlintConfig, OxlintOverride } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import vitest from "ultracite/oxlint/vitest";

import {
  detectFrameworks,
  findRepositoryRoot,
  resolveFrameworks,
  withinDirectories
} from "./frameworks.ts";

const localRequire = createRequire(import.meta.url);

const jsdocPlugin = {
  name: "jsdoc-js",
  specifier: localRequire.resolve("eslint-plugin-jsdoc")
} as const;

const perfectionistPlugin = {
  name: "perfectionist",
  specifier: localRequire.resolve("eslint-plugin-perfectionist")
} as const;

// dmmulroy/anti-slop is no longer developed and points users to configs built on @nkzw's
// maintained fork of its rules. Ultracite still bundles the abandoned copy, so the rules that the
// fork carries come from @nkzw; the rules only anti-slop has stay with Ultracite.
const qualityPlugin = {
  name: "quality",
  specifier: localRequire.resolve("@nkzw/oxlint-config/quality/index.js")
} as const;

const qualityRules = {
  // Bun runs the suggested flatMap and iterator-helper rewrites slower than filter().map().
  "quality/no-array-filter-map": "off",
  "quality/no-chained-type-assertions": "error",
  // Conditional optional fields are idiomatic; this rule generates too much noise.
  "quality/no-conditional-empty-object-spread": "off",
  "quality/no-known-value-widening": "error",
  "quality/no-object-parameters": "error",
  "quality/no-reduce-accumulator-copy": "error",
  "quality/no-reflect-apply": "error",
  "quality/no-reflect-get": "error",
  "quality/no-unknown-returns": "error",
  "quality/no-unknown-type-aliases": "error",
  "quality/no-unsafe-dictionary-type": "error",
  "quality/no-widen-then-assert": "error"
} as const satisfies OxlintConfig["rules"];

const replacedAntiSlopRules = new Set(
  Object.keys(qualityRules).map((rule) => rule.replace(/^quality\//u, "anti-slop/"))
);

const antiSlopOnly: OxlintConfig = {
  ...antiSlop,
  rules: Object.fromEntries(
    Object.entries(antiSlop.rules ?? {}).filter(([rule]) => !replacedAntiSlopRules.has(rule))
  )
};

// The in-repo preset runs from TypeScript source; the published preset runs from `dist/`.
const mtsPluginFile = import.meta.url.endsWith(".ts") ? "./mts-plugin.ts" : "./mts-plugin.mjs";

const mtsPlugin = {
  name: "mts",
  specifier: fileURLToPath(new URL(mtsPluginFile, import.meta.url))
} as const;

const defaultTestFiles = [
  "**/*.{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
  "**/__tests__/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
  "**/__mocks__/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
  "**/{test,tests}/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}"
];

const executableTestFiles = ["**/*.{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}"];

// Playwright configs can start servers or create temp dirs at load time, so they get the test cleanup rules.
const playwrightConfigFiles = ["**/playwright*.config.{ts,js,mts,cts,mjs,cjs}"];

const generatedFileIgnorePatterns = [
  // TanStack Router owns this file and explicitly requires linters and formatters to ignore it.
  "**/routeTree.gen.ts"
];

export interface CreateOxlintConfigOptions extends OxlintConfig {
  /**
   * Config directory to scan with its workspace packages for framework presets. Defaults to the
   * closest directory at or above the working directory that contains `.git`, or the working
   * directory outside Git.
   */
  root?: string;
  /** Files receiving framework-neutral test policy, including test helpers. */
  testFiles?: readonly string[];
  /** Non-Vitest test files to exclude from the default Vitest preset. */
  vitestExcludeFiles?: readonly string[];
}

export function createOxlintConfig(options: CreateOxlintConfigOptions = {}): OxlintConfig {
  const {
    extends: extensions = [],
    ignorePatterns = [],
    jsPlugins = [],
    options: lintOptions = {},
    overrides = [],
    root = findRepositoryRoot(),
    rules = {},
    settings = {},
    testFiles = defaultTestFiles,
    vitestExcludeFiles = [],
    ...config
  } = options;

  const frameworks = detectFrameworks(root);
  const framework = resolveFrameworks(frameworks, rules);
  const effectDirectories = frameworks.effect;
  const effectCoversRoot = effectDirectories.includes(".");

  // @effect/vitest exposes `it.effect` rather than `test.effect`, and Ultracite's default
  // `consistent-test-it` auto-fix rewrites `it(...)` to `test(...)` without importing `test`.
  const effectVitestRule: DummyRuleMap["vitest/consistent-test-it"] = [
    "error",
    { fn: "it", withinDescribe: "it" }
  ];

  const vitestOverrides = (vitest.overrides ?? []).map<OxlintOverride>((override) => {
    const excludeFiles = [...(override.excludeFiles ?? []), ...vitestExcludeFiles];

    const resolvedOverride: OxlintOverride = {
      ...override,
      rules: {
        ...override.rules,
        ...(effectCoversRoot ? { "vitest/consistent-test-it": effectVitestRule } : {}),
        "vitest/max-expects": "off"
      }
    };

    if (excludeFiles.length > 0) {
      resolvedOverride.excludeFiles = excludeFiles;
    }

    return resolvedOverride;
  });

  const effectVitestOverrides: OxlintOverride[] =
    effectDirectories.length > 0 && !effectCoversRoot
      ? vitestOverrides.map<OxlintOverride>((override) => {
          const scoped: OxlintOverride = {
            files: withinDirectories(effectDirectories, override.files),
            plugins: ["vitest"],
            rules: {
              "vitest/consistent-test-it": effectVitestRule
            }
          };

          if (override.excludeFiles) {
            scoped.excludeFiles = override.excludeFiles;
          }

          return scoped;
        })
      : [];

  const vitestConfig: OxlintConfig = {
    ...vitest,
    overrides: vitestOverrides
  };

  const mergedSettings = { ...framework.settings, ...settings };

  for (const [plugin, defaults] of Object.entries(framework.settings)) {
    const custom = settings[plugin];

    if (isSettingsObject(defaults) && isSettingsObject(custom)) {
      mergedSettings[plugin] = { ...defaults, ...custom };
    }
  }

  return {
    ...config,
    extends: [core, antiSlopOnly, vitestConfig, ...framework.extends, ...extensions],
    ignorePatterns: [
      ...(core.ignorePatterns ?? []),
      ...generatedFileIgnorePatterns,
      ...ignorePatterns
    ],
    jsPlugins: [
      jsdocPlugin,
      perfectionistPlugin,
      qualityPlugin,
      mtsPlugin,
      ...framework.jsPlugins,
      ...(jsPlugins ?? [])
    ],
    options: {
      typeAware: true,
      typeCheck: true,
      ...lintOptions
    },
    overrides: [
      {
        files: executableTestFiles,
        rules: {
          // Branching assertions and optional-chain probes inflate complexity without obscuring production control flow.
          complexity: "off"
        }
      },
      {
        files: [...testFiles],
        rules: {
          "no-await-in-loop": "off",
          "no-console": "off",
          "no-inline-comments": "off",
          "no-script-url": "off",
          "node/no-process-env": "off",
          "require-await": "off",
          "typescript/no-dynamic-delete": "off",
          // TODO: Reconsider typescript/no-unsafe-type-assertion after test generators and setup provide ergonomic, fully typed mocks and fixtures.
          "typescript/no-unsafe-type-assertion": "off",
          "typescript/restrict-template-expressions": "off",
          "typescript/unbound-method": "off",
          "unicorn/consistent-function-scoping": "off",
          "unicorn/no-object-as-default-parameter": "off"
        }
      },
      {
        files: [...testFiles, ...playwrightConfigFiles],
        rules: {
          // Tests must tie temp dirs and child processes to a disposable scope so failures cannot leak them.
          "mts/no-raw-detached-spawn": "error",
          "mts/no-raw-temp-dir": "error",
          "mts/require-disposable-using": "error"
        }
      },
      {
        files: ["**/skills/**"],
        rules: {
          "node/no-process-env": "off"
        }
      },
      ...effectVitestOverrides,
      ...framework.overrides,
      ...overrides
    ],
    rules: {
      ...qualityRules,
      "class-methods-use-this": "off",
      eqeqeq: ["error", "smart"],
      "func-style": "off",
      // Conflicting or duplicate exports make a module's public surface ambiguous.
      "import/export": "error",
      "jsdoc-js/no-undefined-types": "error",
      "max-classes-per-file": "off",
      // Every suppression states why; blanket disables would also hide the reason check.
      "mts/require-suppression-reason": "error",
      "no-console": "error",
      "no-eq-null": "off",
      // Negated branches are often clearest for guard clauses and explicit definedness checks.
      "no-negated-condition": "off",
      "no-nested-ternary": "off",
      // TypeScript checks real redeclarations; allow companion value + type names (Schema, Zod, as const).
      "no-redeclare": "off",
      // Leave declaration order to the author. TypeScript checks direct access before initialization.
      "no-use-before-define": ["error", { classes: false, functions: false, variables: false }],
      // A value overwritten before any read hides which assignment the code relies on.
      "no-useless-assignment": "error",
      "no-warning-comments": "off",
      // Read and validate environment variables through a centralized configuration boundary.
      "node/no-process-env": "error",
      "perfectionist/sort-enums": [
        "error",
        {
          partitionByComment: true,
          sortByValue: "always"
        }
      ],
      "perfectionist/sort-heritage-clauses": "error",
      "perfectionist/sort-interfaces": "error",
      "perfectionist/sort-jsx-props": "error",
      "perfectionist/sort-object-types": "error",
      "perfectionist/sort-objects": ["error", { partitionByComment: true }],
      "prefer-regex-literals": "off",
      "promise/avoid-new": "off",
      // A return in `finally` silently replaces the promise's result or rejection.
      "promise/no-return-in-finally": "error",
      "promise/prefer-await-to-callbacks": "off",
      "promise/prefer-await-to-then": "off",
      // `.then(ok, err)` and `.then(ok).catch(err)` differ: the catch also receives failures thrown by `ok`.
      "promise/prefer-catch": "off",
      "sort-keys": "off",
      // Allow a bare guard return in a function that otherwise returns a value.
      "typescript/consistent-return": "off",
      "typescript/explicit-module-boundary-types": "off",
      "typescript/no-extraneous-class": ["error", { allowWithDecorator: true }],
      "typescript/parameter-properties": "off",
      "typescript/prefer-nullish-coalescing": [
        "error",
        {
          ignorePrimitives: {
            string: true
          }
        }
      ],
      "typescript/promise-function-async": "off",
      "typescript/strict-boolean-expressions": [
        "error",
        {
          allowNullableBoolean: true,
          allowNullableObject: true,
          allowNullableString: true
        }
      ],
      // Match anti-slop's unknown error-parameter convention so rejection callbacks satisfy both rules.
      "unicorn/catch-error-name": ["error", { name: "cause" }],
      "unicorn/no-abusive-eslint-disable": "error",
      // Reduce is often the clearest expression for immutable aggregation and collection folding.
      "unicorn/no-array-reduce": "off",
      "unicorn/no-negated-condition": "off",
      "unicorn/no-nested-ternary": "off",
      // Allow `return undefined` with an inferred return type. `noImplicitReturns` can require an
      // explicit return, and `no-useless-return` rejects a final bare `return`.
      "unicorn/no-useless-undefined": "off",
      ...framework.rules,
      ...framework.callerRules
    },
    settings: mergedSettings
  };
}

function isSettingsObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
