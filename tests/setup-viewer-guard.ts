import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterAll } from "vite-plus/test";

import { createTempDirSync } from "../packages/kit/src/temp.ts";

// A timed-out test can outlive its fixture's viewer shims. Block PATH lookup from reaching the
// developer's real Codiff or Monke See after the fixture directory is removed.
const fileResources = new DisposableStack();
const guardDirectory = fileResources.use(createTempDirSync("monke-test-viewer-guard")).path;

for (const viewer of ["codiff", "ms"]) {
  const executable = path.join(guardDirectory, viewer);
  writeFileSync(
    executable,
    `#!/bin/sh\necho "The test viewer guard blocked ${viewer}. Put the fixture executable first on PATH." >&2\nexit 97\n`
  );
  chmodSync(executable, 0o755);
}

process.env.PATH = [guardDirectory, process.env.PATH].filter(Boolean).join(path.delimiter);

afterAll(() => {
  fileResources.dispose();
});
