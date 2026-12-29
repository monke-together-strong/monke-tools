import path from "node:path";

import { defineConfig } from "vite-plus";

const root = import.meta.dirname;

export default defineConfig({
  pack: {
    deps: { neverBundle: true },
    dts: { generator: "tsrs" },
    entry: { cli: path.resolve(root, "src/cli.ts"), index: path.resolve(root, "src/index.ts") },
    format: ["esm"],
    outDir: path.resolve(root, "dist"),
    tsconfig: path.resolve(root, "tsconfig.build.json")
  }
});
