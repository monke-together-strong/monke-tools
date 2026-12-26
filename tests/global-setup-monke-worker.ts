import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { TestProject } from "vite-plus/test/node";

import { createTempDirSync } from "../packages/kit/src/temp.ts";

declare module "vite-plus/test" {
  export interface ProvidedContext {
    /** Bundled `run-monke-worker.ts`, built once per test run. */
    monkeWorkerPath: string;
  }
}

const workerSourcePath = path.join(import.meta.dirname, "run-monke-worker.ts");

/**
 * Bundle the `mt` test worker once per run. Each worker process otherwise resolves and transpiles
 * the whole CLI from TypeScript before running a command, which dominates process-level tests.
 */
export default async function setup(project: TestProject) {
  using resources = new DisposableStack();
  const outputDirectory = resources.use(createTempDirSync("monke-test-worker")).path;
  project.provide("monkeWorkerPath", await buildWorker(outputDirectory));

  // Watch mode reuses this setup, so pick up source edits before each rerun.
  project.onTestsRerun(async () => {
    await buildWorker(outputDirectory);
  });

  const owned = resources.move();

  return () => {
    owned.dispose();
  };
}

async function buildWorker(outputDirectory: string) {
  const result = await Bun.build({
    bytecode: true,
    bytecodeDepth: 1,
    entrypoints: [workerSourcePath],
    format: "cjs",
    optimize: { bytecode: false },
    outdir: outputDirectory,
    plugins: [preserveModuleLocations],
    target: "bun"
  });

  const output = result.outputs.find((artifact) => artifact.kind === "entry-point");

  if (!result.success || output === undefined) {
    throw new AggregateError(result.logs, "Could not bundle the mt test worker");
  }

  // Bun emits standalone bytecode files only for CommonJS. Await the worker from ESM so
  // an unsettled CLI promise still fails the process instead of silently exiting successfully.
  const entry = path.join(outputDirectory, "worker.mjs");
  await Bun.write(
    entry,
    `import { completion } from "./${path.basename(output.path)}";\nawait completion;\n`
  );

  return entry;
}

/**
 * Keep each module's own `import.meta` location after bundling so code that finds files relative to
 * its source, such as installed guidance roots, behaves as it does when run from source.
 */
const preserveModuleLocations: Bun.BunPlugin = {
  name: "preserve-module-locations",
  setup(build) {
    build.onLoad({ filter: /\.[cm]?[jt]s$/u }, ({ loader, path: modulePath }) => {
      const contents = readFileSync(modulePath, "utf-8");

      if (!contents.includes("import.meta.")) {
        return { contents, loader };
      }

      const directory = JSON.stringify(path.dirname(modulePath));
      const file = JSON.stringify(modulePath);
      const url = JSON.stringify(pathToFileURL(modulePath).href);

      return {
        contents: contents
          .replaceAll(/\bimport\.meta\.(?:dirname|dir)\b/gu, () => directory)
          .replaceAll(/\bimport\.meta\.(?:filename|path)\b/gu, () => file)
          .replaceAll(/\bimport\.meta\.url\b/gu, () => url),
        loader
      };
    });
  }
};
