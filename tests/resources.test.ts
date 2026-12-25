import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { CheckoutResourceStore } from "../src/checkout-resource-store.ts";
import { resolveResourceCommands } from "../src/resources.ts";
import { createRuntime, hashKey } from "../src/runtime.ts";
import type { RepoConfig, ResourceCommandConfig } from "../src/types.ts";
import { makeTempDir } from "./helpers.ts";

describe("resources", () => {
  it("treats resource runner output with a BOM as a protocol violation", async () => {
    const sourceRoot = makeTempDir("resources-output-bom");
    const module = path.join(sourceRoot, "example.ts");

    const resolve = () =>
      resolveResourceCommands({
        existingRepoState: { resourceCommandOutputs: [] },
        onResolvedCommandOutputs() {},
        repoConfig: resourceRepoConfig(sourceRoot, [
          { name: "example", outputs: ["VALUE"], run: "example.ts", timeoutSeconds: 60 }
        ]),
        resourceValues: [],
        rootSourceRoot: sourceRoot,
        runtime: createRuntime({ cwd: sourceRoot }),
        session: "",
        store: new CheckoutResourceStore(path.join(sourceRoot, "home")),
        worktreePath: sourceRoot
      });

    // Exit after writing the envelope so the normal runner cannot overwrite these bytes.
    const publish = (prefix: string) => {
      writeFileSync(
        module,
        `await Bun.write(process.argv.at(-1), ${JSON.stringify(`${prefix}{"value":{"VALUE":"allocated"}}`)}); process.exit(0);`
      );
    };

    publish("");
    await expect(resolve()).resolves.toMatchObject({
      commands: [{ outputs: [{ env: "VALUE", value: "allocated" }] }]
    });
    publish("\uFEFF");
    await expect(resolve()).rejects.toThrow("runner protocol violation");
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
      existingRepoState: { resourceCommandOutputs: [] },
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

    expect(persistenceSawLock).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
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
