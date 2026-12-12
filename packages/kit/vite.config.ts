import { createRequire } from "node:module";
import path from "node:path";

import { defineConfig } from "vite-plus";

const packageRoot = import.meta.dirname;

export default defineConfig({
  pack: {
    deps: {
      onlyBundle: ["shell-quote", "tinyglobby", "fdir", "picomatch", "yaml", "zod"],
      onlyImport: []
    },
    dts: {
      generator: "tsgo",
      tsgo: {
        path: path.resolve(
          path.dirname(createRequire(import.meta.url).resolve("@typescript/native/package.json")),
          "bin/tsc"
        )
      }
    },
    entry: {
      "cli/check-test-scripts": path.resolve(packageRoot, "src/cli/check-test-scripts.ts"),
      "cli/test-run": path.resolve(packageRoot, "src/cli/test-run.ts"),
      index: path.resolve(packageRoot, "src/index.ts"),
      process: path.resolve(packageRoot, "src/process.ts"),
      temp: path.resolve(packageRoot, "src/temp.ts"),
      "testing/run-temp-dir": path.resolve(packageRoot, "src/testing/run-temp-dir.ts")
    },
    format: ["esm"],
    outDir: path.resolve(packageRoot, "dist"),
    tsconfig: path.resolve(packageRoot, "tsconfig.build.json")
  }
});
