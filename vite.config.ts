import { defineConfig } from "vite-plus";

import { createOxfmtConfig } from "./packages/oxc-config/src/oxfmt.ts";
import { createOxlintConfig } from "./packages/oxc-config/src/oxlint.ts";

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
      files: ["tests/**/*.test.ts"],
      plugins: ["vitest"],
      rules: {
        "vitest/prefer-strict-boolean-matchers": "error",
        "vitest/prefer-to-be-falsy": "off",
        "vitest/prefer-to-be-truthy": "off"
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
    include: ["tests/**/*.test.ts"],
    maxConcurrency: 1,
    maxWorkers: 3,
    setupFiles: ["./tests/setup-git.ts", "./tests/setup-viewer-guard.ts"]
  }
});
