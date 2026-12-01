import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { CheckoutResourceStore } from "../src/checkout-resource-store.ts";
import { resolveResourceCommands } from "../src/resources.ts";
import { createRuntime, hashKey } from "../src/runtime.ts";
import type { RepoConfig, ResourceCommandConfig, Runtime } from "../src/types.ts";
import { makeTempDir } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

describe("resources", () => {
  it("treats resource runner output with a BOM as a protocol violation", async () => {
    const sourceRoot = makeTempDir("resources-output-bom");

    const runtime: Runtime = {
      ...createTestRuntime({ cwd: sourceRoot, env: {}, onStderr() {}, onStdout() {} }),
      async execAsync(_command, args) {
        await Bun.write(args?.[5] ?? "", '\uFEFF{"value":{"VALUE":"allocated"}}');

        return { exitCode: 0, stderr: "", stdout: "" };
      }
    };

    await expect(
      resolveResourceCommands({
        existingRepoState: undefined,
        onResolvedCommandOutputs() {},
        repoConfig: resourceRepoConfig(sourceRoot, [
          { name: "example", outputs: ["VALUE"], run: "example.ts", timeoutSeconds: 60 }
        ]),
        resourceValues: [],
        rootSourceRoot: sourceRoot,
        runtime,
        session: "",
        store: new CheckoutResourceStore(path.join(sourceRoot, "home")),
        worktreePath: sourceRoot
      })
    ).rejects.toThrow("runner protocol violation");
  });

  it("covers command execution and immediate persistence with the resource command lock", async () => {
    const sandbox = makeTempDir("resources-command-lock");
    const home = path.join(sandbox, "home");
    const sourceRoot = path.join(sandbox, "repo");

    const lockPath = path.join(
      home,
      "locks",
      `${hashKey(`resource-command\u0000${sourceRoot}\u0000e2e-symbols`)}.lock`
    );

    let persistenceSawLock = false;

    const repoConfig = resourceRepoConfig(sourceRoot, [
      {
        name: "e2e-symbols",
        outputs: ["E2E_FLOW1_SYMBOL"],
        run: "scripts/allocate-symbols.ts",
        timeoutSeconds: 60
      }
    ]);

    mkdirSync(path.join(sourceRoot, "scripts"), { recursive: true });
    writeFileSync(
      path.join(sourceRoot, "scripts/allocate-symbols.ts"),
      `import { existsSync } from "node:fs";
export default function ({ previous }) {
  if (!existsSync(${JSON.stringify(lockPath)})) throw new Error("allocation ran without its lock");
  if (process.cwd() !== ${JSON.stringify(sourceRoot)}) throw new Error("wrong working directory");
  if (previous.E2E_FLOW1_SYMBOL.length !== 0 || process.env.E2E_CHANNEL_NAME !== "banana") throw new Error("wrong allocation inputs");
  return { E2E_FLOW1_SYMBOL: "SOL/USDT:USDT" };
}`
    );

    const resolved = await resolveResourceCommands({
      existingRepoState: undefined,
      onResolvedCommandOutputs(commands) {
        persistenceSawLock = existsSync(lockPath);
        expect(commands).toMatchObject([
          {
            name: "e2e-symbols",
            outputs: [{ env: "E2E_FLOW1_SYMBOL", value: "SOL/USDT:USDT" }]
          }
        ]);
      },
      repoConfig,
      resourceValues: [{ env: "E2E_CHANNEL_NAME", value: "banana" }],
      rootSourceRoot: sourceRoot,
      runtime: createRuntime({ cwd: sourceRoot }),
      session: "banana",
      store: new CheckoutResourceStore(home),
      worktreePath: sourceRoot
    });

    expect(persistenceSawLock).toBeTruthy();
    expect(existsSync(lockPath)).toBeFalsy();
    expect(resolved.commands).toMatchObject([
      {
        name: "e2e-symbols",
        outputs: [{ env: "E2E_FLOW1_SYMBOL", value: "SOL/USDT:USDT" }]
      }
    ]);
  });
});

function resourceRepoConfig(
  sourceRoot: string,
  resourceCommandsInOrder: ResourceCommandConfig[]
): RepoConfig {
  return {
    appsInOrder: [],
    configPath: path.join(sourceRoot, "monke.yml"),
    externalInOrder: [],
    externalMappingsInOrder: [],
    localPortOrder: [],
    resourceCommandsInOrder,
    resourceValuesInOrder: [],
    seedPaths: [],
    sourceRoot
  };
}
