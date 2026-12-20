import { defineConfig } from "vite-plus";

import { createOxfmtConfig } from "./packages/oxc-config/src/oxfmt.ts";
import { createOxlintConfig } from "./packages/oxc-config/src/oxlint.ts";
import { TimeBalancedSequencer } from "./scripts/time-balanced-sequencer.ts";

const mtsFmt = createOxfmtConfig({
  ignorePatterns: [".tegami/publish-lock.yaml", "**/imported/**"]
});

const mtsLint = createOxlintConfig({
  ignorePatterns: ["**/imported/**"],
  jsPlugins: [
    {
      name: "vite-plus",
      specifier: "vite-plus/oxlint-plugin"
    }
  ],
  overrides: [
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
