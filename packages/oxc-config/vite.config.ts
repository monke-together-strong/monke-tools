import path from "node:path";

import { defineConfig } from "vite-plus";

const packageRoot = import.meta.dirname;

export default defineConfig({
  pack: {
    deps: {
      neverBundle: true
    },
    dts: { generator: "tsrs" },
    entry: [
      path.resolve(packageRoot, "src/anti-slop-effect-plugin.ts"),
      path.resolve(packageRoot, "src/better-result-plugin.ts"),
      path.resolve(packageRoot, "src/jsdoc-plugin.ts"),
      path.resolve(packageRoot, "src/mts-plugin.ts"),
      path.resolve(packageRoot, "src/oxfmt.ts"),
      path.resolve(packageRoot, "src/oxlint.ts")
    ],
    format: ["esm"],
    outDir: path.resolve(packageRoot, "dist"),
    tsconfig: path.resolve(packageRoot, "tsconfig.build.json")
  }
});
