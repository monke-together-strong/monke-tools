import { defineConfig } from "vite-plus";

import { createOxfmtConfig } from "./packages/oxc-config/src/oxfmt.ts";
import { createOxlintConfig } from "./packages/oxc-config/src/oxlint.ts";
import { TimeBalancedSequencer } from "./scripts/time-balanced-sequencer.ts";

const mtsFmt = createOxfmtConfig({
  ignorePatterns: [".tegami/publish-lock.yaml", "**/imported/**"]
});

// The project eval agents work on, with its own Vite+ config.
const EVAL_FIXTURE = "evals/fixture/**";

const mtsLint = createOxlintConfig({
  ignorePatterns: ["**/imported/**", EVAL_FIXTURE],
  jsPlugins: [
    {
      name: "vite-plus",
      specifier: "vite-plus/oxlint-plugin"
    }
  ],
  overrides: [
    {
      // These command-line scripts read untyped JSON from Claude Code and the sandbox, and wait for
      // each run in turn. The style rules are off because agents' commands are matched as plain text.
      files: ["evals/**"],
      rules: {
        "anti-slop/no-runtime-typeof": "off",
        "anti-slop/no-shape-in-symbol-names": "off",
        "anti-slop/no-unknown-parameters": "off",
        "anti-slop/require-safety-comment-for-type-assertion": "off",
        complexity: "off",
        "no-await-in-loop": "off",
        "no-console": "off",
        "no-empty-function": "off",
        "no-promise-executor-return": "off",
        "prefer-named-capture-group": "off",
        "promise/param-names": "off",
        "quality/no-known-value-widening": "off",
        "quality/no-unknown-returns": "off",
        "quality/no-unsafe-dictionary-type": "off",
        "require-unicode-regexp": "off",
        "typescript/no-base-to-string": "off",
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-type-assertion": "off",
        "typescript/strict-boolean-expressions": "off",
        "typescript/strict-void-return": "off",
        "unicorn/consistent-function-scoping": "off",
        "unicorn/no-await-expression-member": "off",
        "unicorn/no-useless-spread": "off"
      }
    },
    {
      files: ["tests/**"],
      rules: {
        // Tests import the kit from source rather than the package name, so name its factories.
        "mts/require-disposable-using": [
          "error",
          { functions: ["createTempDir", "createTempDirSync", "spawnManagedProcess"] }
        ]
      }
    }
  ]
});

export default defineConfig({
  fmt: mtsFmt,
  lint: mtsLint,
  staged: {
    "*": "vp check --fix"
  },
  test: {
    // Bun shadows node in the runner. Let Vite+ resolve npm and npx against Node again.
    env: { VP_PATH_INJECTED_TOOLS: "" },
    fileParallelism: true,
    globalSetup: ["./tests/global-setup-monke-worker.ts"],
    maxConcurrency: 1,
    maxWorkers: 3,
    projects: [
      {
        extends: true,
        test: {
          exclude: ["tests/release-bundle.test.ts"],
          include: ["tests/**/*.test.ts"],
          name: "main"
        }
      },
      {
        extends: true,
        test: {
          include: ["tests/release-bundle.test.ts"],
          name: "release-bundle"
        }
      }
    ],
    sequence: {
      sequencer: TimeBalancedSequencer
    },
    setupFiles: ["./tests/setup-git.ts", "./tests/setup-viewer-guard.ts"]
  }
});
