import { spawnSync } from "node:child_process";
import path from "node:path";

import * as z from "zod";

import type { CreateOxlintConfigOptions } from "../packages/oxc-config/src/oxlint.ts";
import { createOxlintConfig } from "../packages/oxc-config/src/oxlint.ts";
import { makeTempDir, write } from "./helpers.ts";

const oxlint = path.resolve(import.meta.dirname, "../packages/oxc-config/node_modules/.bin/oxlint");

const oxlintReportSchema = z.object({
  diagnostics: z.array(
    z.object({
      code: z.string().optional(),
      filename: z.string(),
      labels: z.tuple([z.object({ span: z.object({ line: z.number() }) })]).rest(z.unknown()),
      message: z.string(),
      severity: z.string()
    })
  )
});

// `vp test` sets VP_VERSION, which makes Oxlint expect a Vite+ config with a `lint` field.
const oxlintEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => key !== "VP_VERSION")
);

export function lintDiagnostics(
  target: string | string[],
  source: string,
  configOptions: Omit<CreateOxlintConfigOptions, "root"> = {}
) {
  const root = makeTempDir("oxc-rules");
  const files = Array.isArray(target) ? target : [target];

  for (const file of files) {
    write(root, file, source);
  }

  const config = createOxlintConfig({
    ...configOptions,
    options: {
      typeAware: false,
      typeCheck: false,
      ...configOptions.options
    },
    root
  });

  write(root, "oxlint.config.mjs", `export default ${JSON.stringify(config)};\n`);

  const result = spawnSync(oxlint, ["-c", "oxlint.config.mjs", "-f", "json", ...files], {
    cwd: root,
    encoding: "utf-8",
    env: oxlintEnv,
    timeout: 20_000
  });

  const lines = source.split("\n");

  return oxlintReportSchema
    .parse(JSON.parse(result.stdout))
    .diagnostics.map(({ code, filename, labels, message, severity }) => ({
      code: code ?? "",
      filename,
      line: labels[0].span.line,
      message,
      severity,
      source: lines[labels[0].span.line - 1]?.trim()
    }));
}

export function reportedLines(diagnostics: ReturnType<typeof lintDiagnostics>, code: string) {
  return diagnostics
    .filter((diagnostic) => diagnostic.code === code)
    .toSorted((left, right) => left.line - right.line)
    .map((diagnostic) => diagnostic.source);
}
