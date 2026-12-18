import { describe, expect, it } from "vite-plus/test";

import { loadGlobalMonkeConfig } from "../src/global-config.ts";
import { runCliAsync } from "../src/index.ts";
import { makeTempDir, write } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

async function models(monkeHome: string, ...args: string[]) {
  let stdout = "";

  await runCliAsync(
    ["models", ...args],
    createTestRuntime({
      env: { MONKE_HOME: monkeHome },
      onStdout(text) {
        stdout += text;
      }
    })
  );

  return stdout;
}

describe("mt models", () => {
  it.each([
    ["council-smart", "claude-fable-5-2 high, gpt-6.3-astra xhigh, gemini-4-neon xhigh"],
    ["implementer", "claude-opus-5-5 high"],
    ["performance", "gpt-6.3-astra high, gemini-4-neon xhigh"],
    [
      "reviewer",
      "claude-opus-5-5 high, fallback gpt-6.3-astra high, then gemini-4-neon high (use the first available model from a different family than the author)"
    ],
    ["writer", "gemini-4-neon high, fallback claude-opus-5-5 high"]
  ])("prints the default %s lineup", async (role, expected) => {
    await expect(models(makeTempDir("models-default"), "get", role)).resolves.toBe(`${expected}\n`);
  });

  it("keeps each preset's overrides separate and resets to the active preset", async () => {
    const home = makeTempDir("models-presets");
    await expect(models(home, "preset")).resolves.toBe("default\n");
    await models(home, "set", "council", "codex:gpt-6.3-astra:max");
    await models(home, "preset", "work");
    await expect(models(home, "preset")).resolves.toBe("work\n");
    await expect(models(home, "get", "reviewer")).resolves.toBe(
      "gpt-6.2-sol high, fallback gemini-4-neon high (use the first available model from a different family than the author)\n"
    );
    await expect(models(home, "get", "council")).resolves.toBe(
      "claude-opus-5-5 xhigh, gpt-6.2-sol high, gemini-4-neon xhigh\n"
    );
    await expect(models(home, "get", "council-smart")).resolves.toBe(
      "claude-opus-5-5 xhigh, gpt-6.2-sol xhigh, gemini-4-neon xhigh\n"
    );
    await expect(models(home, "get", "implementer")).resolves.toBe("claude-opus-5-5 high\n");
    await expect(models(home, "get", "performance")).resolves.toBe(
      "claude-opus-5-5 xhigh, gemini-4-neon xhigh\n"
    );
    await models(home, "set", "council", "codex:gpt-6.2-sol:medium");
    await models(home, "preset", "default");
    await expect(models(home, "get", "council")).resolves.toBe("gpt-6.3-astra max\n");
    await models(home, "preset", "work");
    await expect(models(home, "get", "council")).resolves.toBe("gpt-6.2-sol medium\n");
    await models(home, "reset", "council");
    await expect(models(home, "get", "council")).resolves.toBe(
      "claude-opus-5-5 xhigh, gpt-6.2-sol high, gemini-4-neon xhigh\n"
    );
  });

  it("saves councils independently and resets only the selected role", async () => {
    const home = makeTempDir("models-work");
    write(home, "config.yml", "version: 1\ndiffAdapter: ms\n");

    await models(
      home,
      "set",
      "council",
      "claudeAgent:claude-opus-5-5:high",
      "codex:gpt-6.2-sol:high"
    );
    await models(
      home,
      "set",
      "council-smart",
      "codex:gpt-6.2-sol:xhigh",
      "antigravity:gemini-4-neon:xhigh"
    );
    await expect(models(home, "get", "council")).resolves.toBe(
      "claude-opus-5-5 high, gpt-6.2-sol high\n"
    );

    await models(home, "reset", "council");
    await expect(models(home, "get", "council")).resolves.toBe(
      "claude-opus-5-5 xhigh, gpt-6.3-astra high, gemini-4-neon xhigh\n"
    );
    await expect(models(home, "get", "council-smart")).resolves.toBe(
      "gpt-6.2-sol xhigh, gemini-4-neon xhigh\n"
    );
    expect(loadGlobalMonkeConfig(home).diffAdapter).toBe("ms");
  });

  it.each([
    ["codex:gpt-6.2-sol", /provider:model:effort/u],
    ["unknown:gpt-6.2-sol:high", /\[1\]\.provider/u],
    ["codex:gpt-6.2-sol:unknown", /\[1\]\.effort/u],
    ["antigravity:claude-opus-5-5:high", /repeats the claude model family/u]
  ] as const)("rejects %s without changing a saved lineup", async (entry, error) => {
    const home = makeTempDir("models-invalid");
    await models(home, "set", "council", "codex:gpt-6.2-sol:high");
    await expect(
      models(home, "set", "council", "claudeAgent:claude-fable-5-2:high", entry)
    ).rejects.toThrow(error);
    await expect(models(home, "get", "council")).resolves.toBe("gpt-6.2-sol high\n");
  });

  it("prints a reviewer override with two ordered fallbacks", async () => {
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

    await expect(models(monkeHome, "get", "reviewer")).resolves.toBe(
      "gpt-review-override xhigh, fallback claude-review-override medium, then gemini-4-neon medium (use the first available model from a different family than the author)\n"
    );
  });

  it("omits the different-family note for a single-model reviewer override", async () => {
    const monkeHome = makeTempDir("models-single-reviewer");
    await expect(models(monkeHome, "set", "reviewer", "codex:gpt-6.3-astra:high")).resolves.toBe(
      "gpt-6.3-astra high\n"
    );
    await expect(models(monkeHome, "get", "reviewer")).resolves.toBe("gpt-6.3-astra high\n");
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

    await expect(models(monkeHome, "get", "writer")).rejects.toThrow(
      /models\.writer\[1\]\.model.*repeats the gemini model family/su
    );
  });
});
