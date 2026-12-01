import { describe, expect, it } from "vite-plus/test";

import { runCliAsync } from "../src/index.ts";
import { makeTempDir, write } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

async function modelsGet(monkeHome: string, role: string) {
  let stdout = "";

  await runCliAsync(
    ["models", "get", role],
    createTestRuntime({
      env: { MONKE_HOME: monkeHome },
      onStdout(text) {
        stdout += text;
      }
    })
  );

  return stdout;
}

describe("mt models get", () => {
  it("prints the default models in fallback order", async () => {
    await expect(modelsGet(makeTempDir("models-default"), "writer")).resolves.toBe(
      "gemini-4-neon high, fallback claude-opus-5-5 high\n"
    );
  });

  it("prints a configured override with later fallbacks after then", async () => {
    const monkeHome = makeTempDir("models-override");
    write(
      monkeHome,
      "config.yml",
      `version: 1
models:
  reviewer:
    - { provider: codex, model: gpt-review-override, effort: xhigh }
    - { provider: claudeAgent, model: claude-review-override, effort: medium }
    - { provider: antigravity, model: gemini-4-neon, effort: medium }
`
    );

    await expect(modelsGet(monkeHome, "reviewer")).resolves.toBe(
      "gpt-review-override xhigh, fallback claude-review-override medium, then gemini-4-neon medium\n"
    );
  });

  it("rejects a fallback from the same model family on another provider", async () => {
    const monkeHome = makeTempDir("models-same-family");
    write(
      monkeHome,
      "config.yml",
      `version: 1
models:
  writer:
    - { provider: antigravity, model: gemini-4-neon, effort: high }
    - { provider: claudeAgent, model: gemini-pro-orchestrator-neon, effort: high }
`
    );

    await expect(modelsGet(monkeHome, "writer")).rejects.toThrow(
      /models\.writer\[1\]\.model.*repeats the gemini model family/su
    );
  });
});
