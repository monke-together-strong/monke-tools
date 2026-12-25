import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import nkzw from "@nkzw/oxlint-config";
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

// The in-repo preset runs from TypeScript source; the published preset runs from `dist/`.
const jsdocPluginFile = import.meta.url.endsWith(".ts")
  ? "./jsdoc-plugin.ts"
  : "./jsdoc-plugin.mjs";

const jsdocPlugin = {
  name: "jsdoc-js",
  specifier: fileURLToPath(new URL(jsdocPluginFile, import.meta.url))
} as const;

const perfectionistPlugin = {
  name: "perfectionist",
  specifier: localRequire.resolve("eslint-plugin-perfectionist")
} as const;

// Resolve the ESM entry (`index.js`) beside the CJS entry so Oxlint loads the plugin cleanly
// without hitting Vite's `import.meta.resolve` config-loader transform.
function resolvePlaywrightPlugin(): string {
  const cjsEntry = localRequire.resolve("eslint-plugin-playwright");
  const esmEntry = path.join(path.dirname(cjsEntry), "index.js");

  return existsSync(esmEntry) ? esmEntry : cjsEntry;
}

const playwrightPlugin = {
  name: "playwright",
  specifier: resolvePlaywrightPlugin()
} as const;

const playwrightRules: DummyRuleMap = {
  // Playwright fixtures require empty object destructuring (`async ({}, use) => ...`).
  "no-empty-pattern": "off",
  "playwright/expect-expect": [
    "error",
    { assertFunctionPatterns: ["^expect[A-Z]", "^assert[A-Z]"] }
  ],
  "playwright/max-nested-describe": "error",
  "playwright/missing-playwright-await": "error",
  "playwright/no-conditional-expect": "error",
  "playwright/no-duplicate-hooks": "error",
  "playwright/no-duplicate-slow": "error",
  "playwright/no-element-handle": "error",
  "playwright/no-eval": "error",
  "playwright/no-focused-test": "error",
  "playwright/no-force-option": "error",
  "playwright/no-identical-title": "error",
  "playwright/no-nested-step": "error",
  "playwright/no-networkidle": "error",
  "playwright/no-page-pause": "error",
  "playwright/no-skipped-test": ["error", { allowConditional: true }],
  "playwright/no-standalone-expect": "error",
  "playwright/no-unnecessary-assertions": "error",
  "playwright/no-unused-locators": "error",
  "playwright/no-useless-await": "error",
  "playwright/no-useless-not": "error",
  "playwright/no-wait-for-navigation": "error",
  "playwright/no-wait-for-selector": "error",
  "playwright/prefer-hooks-in-order": "error",
  "playwright/prefer-hooks-on-top": "error",
  "playwright/prefer-locator": "error",
  "playwright/prefer-to-have-count": "error",
  "playwright/prefer-to-have-length": "error",
  "playwright/prefer-web-first-assertions": "error",
  "playwright/valid-describe-callback": "error",
  "playwright/valid-expect": "error",
  "playwright/valid-expect-in-promise": "error",
  "playwright/valid-test-tags": "error",
  "playwright/valid-title": "error"
};

// Ultracite bundles dmmulroy/anti-slop, whose rules carry type-resolution bugs that
// @nkzw/oxlint-config's quality plugin fixes.
const quality: OxlintConfig = {
  jsPlugins: [
    { name: "quality", specifier: localRequire.resolve("@nkzw/oxlint-config/quality/index.js") }
  ],
  rules: Object.fromEntries(
    Object.entries(nkzw.rules ?? {}).filter(([rule]) => rule.startsWith("quality/"))
  )
};

const antiSlopOnly: OxlintConfig = {
  ...antiSlop,
  rules: Object.fromEntries(
    Object.entries(antiSlop.rules ?? {}).filter(
      ([rule]) => !Object.hasOwn(quality.rules ?? {}, rule.replace("anti-slop/", "quality/"))
    )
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

const defaultPlaywrightFiles = ["**/e2e/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}"];

// Playwright configs can start servers or create temp dirs at load time, so they get the test cleanup rules.
const playwrightConfigFiles = ["**/playwright*.config.{ts,js,mts,cts,mjs,cjs}"];

const configFiles = ["**/*.config.{ts,tsx,js,jsx,mts,cts,mjs,cjs}"];
const scriptFiles = ["**/scripts/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}"];

const nonProductionExtraFiles = [
  "**/e2e/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
  "**/*.{bench,spec-d,test-d}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}"
];

const testScopedMtsRules = new Set(["mts/no-reset-modules-in-hooks", "mts/no-test-sleep"]);

const generatedFileIgnorePatterns = [
  // TanStack Router owns this file and explicitly requires linters and formatters to ignore it.
  "**/routeTree.gen.ts"
];

export interface CreateOxlintConfigOptions extends OxlintConfig {
  /**
   * Files receiving Playwright lint rules when a scanned manifest declares `@playwright/test`.
   * Defaults to files under any `e2e` directory in detected packages. Config-relative globs replace
   * those defaults. Matches skip Vitest rules and production-only test guards. Pass `[]` to disable
   * the Playwright preset and its exclusions. Either way, files under any `e2e` directory still
   * skip the production-only test guards.
   */
  playwrightFiles?: readonly string[];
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
    playwrightFiles,
    root = findRepositoryRoot(),
    rules = {},
    settings = {},
    testFiles = defaultTestFiles,
    vitestExcludeFiles = [],
    ...config
  } = options;

  const frameworks = detectFrameworks(root);
  const framework = resolveFrameworks(frameworks, rules);

  const { playwrightExcludeFromVitest, playwrightOverrides } = buildPlaywrightConfig(
    frameworks.playwright,
    playwrightFiles,
    rules
  );

  const { effectVitestOverrides, vitestConfig } = buildVitestConfig(frameworks.effect, [
    ...new Set([...vitestExcludeFiles, ...playwrightExcludeFromVitest])
  ]);

  const mergedSettings = mergeSettings(framework.settings, settings);
  const playwrightPresetActive = playwrightOverrides.length > 0;

  const rootCallerRules = Object.fromEntries(
    Object.entries(framework.callerRules).filter(
      ([rule]) =>
        !testScopedMtsRules.has(rule) &&
        (!playwrightPresetActive || !rule.startsWith("playwright/"))
    )
  );

  return {
    ...config,
    extends: [core, antiSlopOnly, quality, vitestConfig, ...framework.extends, ...extensions],
    ignorePatterns: [
      ...(core.ignorePatterns ?? []),
      ...generatedFileIgnorePatterns,
      ...ignorePatterns
    ],
    jsPlugins: [
      jsdocPlugin,
      perfectionistPlugin,
      mtsPlugin,
      ...framework.jsPlugins,
      ...(jsPlugins ?? [])
    ],
    options: {
      reportUnusedDisableDirectives: "error",
      typeAware: true,
      typeCheck: true,
      ...lintOptions
    },
    overrides: [
      {
        files: executableTestFiles,
        rules: {
          // Branching assertions and optional-chain probes inflate complexity without obscuring production control flow.
          complexity: "off",
          "mts/no-test-sleep": rules["mts/no-test-sleep"] ?? "error"
        }
      },
      {
        files: [...testFiles],
        rules: {
          "mts/no-reset-modules-in-hooks": rules["mts/no-reset-modules-in-hooks"] ?? "error",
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
        files: [
          ...testFiles,
          ...playwrightExcludeFromVitest,
          ...playwrightConfigFiles,
          ...configFiles,
          ...scriptFiles,
          ...nonProductionExtraFiles
        ],
        rules: {
          "mts/no-test-hooks-in-production": "off",
          "mts/no-test-imports-in-production": "off"
        }
      },
      {
        files: ["**/skills/**"],
        rules: {
          "node/no-process-env": "off"
        }
      },
      ...effectVitestOverrides,
      ...playwrightOverrides,
      ...framework.overrides,
      ...overrides
    ],
    rules: {
      "class-methods-use-this": "off",
      eqeqeq: ["error", "smart"],
      "func-style": "off",
      "import/export": "error",
      "jsdoc-js/no-undefined-types": "error",
      "max-classes-per-file": "off",
      "mts/no-test-hooks-in-production": "error",
      "mts/no-test-imports-in-production": "error",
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
      "promise/no-return-in-finally": "error",
      "promise/prefer-await-to-callbacks": "off",
      "promise/prefer-await-to-then": "off",
      // `.then(ok, err)` and `.then(ok).catch(err)` differ: the catch also receives failures thrown by `ok`.
      "promise/prefer-catch": "off",
      "quality/no-array-filter-map": "off",
      // Conditional optional fields are idiomatic; this rule generates too much noise.
      "quality/no-conditional-empty-object-spread": "off",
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
      ...rootCallerRules
    },
    settings: mergedSettings
  };
}

interface PlaywrightConfigResult {
  playwrightExcludeFromVitest: string[];
  playwrightOverrides: OxlintOverride[];
}

function normalizeRuleName(rule: string): string {
  return rule.startsWith("eslint/") ? rule.slice("eslint/".length) : rule;
}

const playwrightOverriddenRuleNames = new Set(Object.keys(playwrightRules).map(normalizeRuleName));

function resolvePlaywrightFiles(
  playwrightDirectories: readonly string[],
  playwrightFilesOption: readonly string[] | undefined
): string[] {
  if (playwrightFilesOption !== undefined) {
    return [...playwrightFilesOption];
  }

  if (playwrightDirectories.includes(".")) {
    return [...defaultPlaywrightFiles];
  }

  return withinDirectories(playwrightDirectories, defaultPlaywrightFiles);
}

function buildPlaywrightConfig(
  playwrightDirectories: readonly string[],
  playwrightFilesOption: readonly string[] | undefined,
  rules: DummyRuleMap
): PlaywrightConfigResult {
  if (playwrightDirectories.length === 0) {
    return {
      playwrightExcludeFromVitest: [],
      playwrightOverrides: []
    };
  }

  const files = resolvePlaywrightFiles(playwrightDirectories, playwrightFilesOption);

  if (files.length === 0) {
    return {
      playwrightExcludeFromVitest: [],
      playwrightOverrides: []
    };
  }

  const callerPlaywrightRules = Object.fromEntries(
    Object.entries(rules).filter(
      ([rule]) =>
        (rule.startsWith("playwright/") && rule !== "playwright/no-wait-for-timeout") ||
        playwrightOverriddenRuleNames.has(normalizeRuleName(rule))
    )
  );

  return {
    playwrightExcludeFromVitest: files,
    playwrightOverrides: [
      {
        files,
        jsPlugins: [playwrightPlugin],
        rules: {
          ...playwrightRules,
          ...callerPlaywrightRules
        }
      },
      {
        // Executable test files already get `mts/no-test-sleep` for `waitForTimeout`; cover helper modules here without duplicate diagnostics.
        excludeFiles: executableTestFiles,
        files,
        rules: {
          "playwright/no-wait-for-timeout": rules["playwright/no-wait-for-timeout"] ?? "error"
        }
      }
    ]
  };
}

function buildVitestConfig(
  effectDirectories: readonly string[],
  vitestExcludeFiles: readonly string[]
) {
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
        "vitest/max-expects": "off",
        "vitest/prefer-strict-boolean-matchers": "error",
        "vitest/prefer-to-be-falsy": "off",
        "vitest/prefer-to-be-truthy": "off"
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

  return {
    effectVitestOverrides,
    vitestConfig: {
      ...vitest,
      overrides: vitestOverrides
    }
  };
}

function mergeSettings(
  defaultsByPlugin: NonNullable<OxlintConfig["settings"]>,
  customByPlugin: NonNullable<OxlintConfig["settings"]>
): NonNullable<OxlintConfig["settings"]> {
  const merged = { ...defaultsByPlugin, ...customByPlugin };

  for (const [plugin, defaults] of Object.entries(defaultsByPlugin)) {
    const custom = customByPlugin[plugin];

    if (isSettingsObject(defaults) && isSettingsObject(custom)) {
      merged[plugin] = { ...defaults, ...custom };
    }
  }

  return merged;
}

function isSettingsObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
