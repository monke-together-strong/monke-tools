import { chmodSync } from "node:fs";
import path from "node:path";

import { assert } from "@sindresorhus/is";
import { describe, expect, it, vi } from "vite-plus/test";
import * as z from "zod";

import { CheckoutResourceStore, resourceOwner } from "../src/checkout-resource-store.ts";
import { getExpectedWorktreePath } from "../src/git.ts";
import { withScopedLockAsync } from "../src/runtime.ts";
import { loadSessionState, saveSessionState } from "../src/session-state-store.ts";
import { SessionStateSchema } from "../src/state-schema.ts";
import type { SessionState } from "../src/types.ts";
import {
  completeSessionState,
  createRepo,
  installShShim,
  makeTempDir,
  materializedRepoState,
  read,
  readSingleYamlFile,
  runMonke,
  runMonkeAsync,
  runMonkeCapturingFailure,
  write
} from "./helpers.ts";

interface ResourceCommandScenario {
  binDirectory: string;
  cleanup: () => { stderr: string; stdout: string };
  home: string;
  materialize: (session: string) => ReturnType<typeof runMonkeAsync>;
  readSessionState: () => SessionState;
  readWorktree: (session: string, relativePath: string) => string;
  recordedCommands: (
    session: string
  ) => ReturnType<CheckoutResourceStore["get"]>["resourceCommandOutputs"];
  repoRoot: string;
  spawn: (session: string) => ReturnType<typeof runMonkeAsync>;
  worktree: (session: string) => string;
  writeRoot: (relativePath: string, contents: string) => void;
  writeWorktree: (session: string, relativePath: string, contents: string) => void;
}

// Concurrent runs may occupy the first port in the reservation.
function assignedApiPort({ home, repoRoot }: { home: string; repoRoot: string }, session: string) {
  const state = loadSessionState(home, repoRoot, session);
  const port = state.repos[0]?.assignedPorts.find((entry) => entry.key === "API_PORT")?.value;
  assert.number(port, "Missing API_PORT assignment");

  return port;
}

const ResourceCommandInputSchema = z.record(z.string(), z.array(z.string()));

describe("resource commands", () => {
  it("honors an existing Resource command lock during Spawn", async () => {
    const scenario = createResourceCommandScenario({
      module: 'export default function () { return { E2E_FLOW1_SYMBOL: "SOL/USDT:USDT" }; }',
      name: "single-repo-resource-command-async-lock"
    });

    const namespace = `resource-command\u0000${scenario.repoRoot}\u0000e2e-symbols`;

    const spawn = () => scenario.spawn("locked");

    await withScopedLockAsync(scenario.home, namespace, async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout"] }).setTimerTickMode("nextTimerAsync");

      try {
        await expect(spawn()).rejects.toThrow(/Timed out waiting for lock/u);
      } finally {
        vi.useRealTimers();
      }

      expect(scenario.recordedCommands("locked")).toStrictEqual([]);
    });

    await spawn();
    expect(scenario.recordedCommands("locked")[0]?.outputs).toContainEqual({
      env: "E2E_FLOW1_SYMBOL",
      value: "SOL/USDT:USDT"
    });
  });

  it("records Resource command outputs during spawn in the Checkout resource store without exporting them to dotenv", async () => {
    const scenario = createResourceCommandScenario({
      module: `import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  throw new Error("direct execution path should not run during resource import");
}

export default async function ({ previous }) {
  writeFileSync("command-cwd.log", process.cwd() + "\\n");
  writeFileSync("command-stdin.json", JSON.stringify(previous));
  console.log("Resource command progress");
  console.error("Resource command detail");
  await Promise.resolve();
  return {
    E2E_FLOW1_SYMBOL: "SOL/USDT:USDT",
    E2E_FLOW2_SYMBOL: "LINK/USDT:USDT",
  };
}
`,
      name: "single-repo-resource-commands",
      outputs: ["E2E_FLOW1_SYMBOL", "E2E_FLOW2_SYMBOL"],
      run: "./..commands/resource-command.ts"
    });

    await scenario.spawn("banana");
    const port = assignedApiPort(scenario, "banana");

    const worktreeRoot = scenario.worktree("banana");
    expect(scenario.readWorktree("banana", "command-cwd.log")).toBe(`${worktreeRoot}\n`);
    expect(JSON.parse(scenario.readWorktree("banana", "command-stdin.json"))).toStrictEqual({
      E2E_FLOW1_SYMBOL: [],
      E2E_FLOW2_SYMBOL: []
    });
    expect(scenario.readWorktree("banana", ".env")).toBe(`API_PORT=${port}\n`);
    expect(scenario.readWorktree("banana", "apps/api/.env.local")).toBe(`PORT=${port}\n`);

    const executed = runMonke({
      args: [
        "resources",
        "exec",
        "--",
        "sh",
        "-c",
        'printf "%s:%s" "$E2E_FLOW1_SYMBOL" "$E2E_FLOW2_SYMBOL"'
      ],
      cwd: worktreeRoot,
      monkeHome: scenario.home
    });

    expect(executed.stdout).toBe("SOL/USDT:USDT:LINK/USDT:USDT");

    expect(scenario.recordedCommands("banana")).toMatchObject([
      {
        name: "e2e-symbols",
        outputs: [
          { env: "E2E_FLOW1_SYMBOL", value: "SOL/USDT:USDT" },
          { env: "E2E_FLOW2_SYMBOL", value: "LINK/USDT:USDT" }
        ]
      }
    ]);
  });

  it("lets pnpm resource modules use bootstrap-provided workspace packages during fresh spawn", () => {
    const sandbox = makeTempDir("single-repo-resource-command-bootstrap-pnpm");
    const binDirectory = path.join(sandbox, "bin");
    installShShim(binDirectory);
    installFakePnpmBootstrapper(binDirectory);
    const home = path.join(sandbox, "home");

    const repoRoot = createRepo(path.join(sandbox, "root"), {
      "apps/api/.env.local": "PORT=3000\n",
      "monke.yml": withDefaultApp(`bootstrapCommand: pnpm install
resources:
  commands:
    e2e-symbols:
      run: ./scripts/resource-command.ts
      timeoutSeconds: 60
      outputs:
        - E2E_FLOW1_SYMBOL`),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "scripts/resource-command.ts": `import { resourceValue } from "@demo/resource-lib";

export default function () {
  return { E2E_FLOW1_SYMBOL: process.env.WORKSPACE_RUNNER + ":" + resourceValue };
}
`
    });

    runMonke({
      args: ["spawn", "fresh"],
      binDirectory,
      cwd: repoRoot,
      monkeHome: home
    });

    const worktreeRoot = getExpectedWorktreePath(home, repoRoot, "fresh");
    const port = assignedApiPort({ home, repoRoot }, "fresh");

    const executed = runMonke({
      args: ["resources", "exec", "--", "printenv", "E2E_FLOW1_SYMBOL"],
      cwd: worktreeRoot,
      monkeHome: home
    });

    expect(executed.stdout.trim()).toBe("pnpm:SOL/USDT:USDT");
    expect(read(worktreeRoot, ".env")).toBe(`API_PORT=${port}\n`);
  });

  it("removes stale resource command env before bootstrap during materialize", async () => {
    const scenario = createResourceCommandScenario({
      module: `export default function () {
  return { E2E_FLOW1_SYMBOL: "SOL/USDT:USDT" };
}
`,
      monkeYml: withDefaultApp(`bootstrapCommand: |
  set -a && . ./.env && set +a
  if [ "\${E2E_FLOW1_SYMBOL+x}" = x ]; then
    printf "%s" "$E2E_FLOW1_SYMBOL" > bootstrap-saw-command-env
  else
    : > bootstrap-saw-command-env
  fi
resources:
  commands:
    e2e-symbols:
      run: ./scripts/resource-command.ts
      timeoutSeconds: 60
      outputs:
        - E2E_FLOW1_SYMBOL`),
      name: "single-repo-resource-command-bootstrap-stale-env"
    });

    await scenario.spawn("banana");
    const port = assignedApiPort(scenario, "banana");
    expect(scenario.readWorktree("banana", "bootstrap-saw-command-env")).toBe("");

    scenario.writeWorktree("banana", ".env", `API_PORT=${port}\nE2E_FLOW1_SYMBOL=stale\n`);
    await scenario.materialize("banana");

    expect(scenario.readWorktree("banana", "bootstrap-saw-command-env")).toBe("");
    expect(scenario.readWorktree("banana", ".env")).toBe(`API_PORT=${port}\n`);
  });

  it("deduplicates retained inputs by command and output, allowing cross-output reuse", async () => {
    const scenario = createResourceCommandScenario({
      module: `import { writeFileSync } from "node:fs";
export default function ({ previous }) {
  writeFileSync("command-stdin.json", JSON.stringify(previous));
  return { E2E_FLOW1_SYMBOL: "NEAR", E2E_FLOW2_SYMBOL: "ATOM" };
}`,
      name: "single-repo-resource-command-input-dedupe",
      outputs: ["E2E_FLOW1_SYMBOL", "E2E_FLOW2_SYMBOL"],
      // oxlint-disable-next-line no-template-curly-in-string -- Verify a Resource value never enters previous.
      resourceValuesYaml: "DISCORD_CHANNEL: discord-${session}"
    });

    const retain = (session: string, outputs: { env: string; value: string }[]) => {
      new CheckoutResourceStore(scenario.home).save({
        owner: resourceOwner(scenario.repoRoot, scenario.worktree(session), session),
        resourceCommandOutputs: [
          { name: "e2e-symbols", outputs },
          { name: "renamed-symbols", outputs: [{ env: "E2E_FLOW2_SYMBOL", value: "renamed" }] }
        ],
        resourceValues:
          session === "current"
            ? []
            : [
                { env: "E2E_FLOW2_SYMBOL", value: "deterministic" },
                { env: "DISCORD_CHANNEL", value: `discord-${session}` }
              ],
        version: 1
      });
      saveSessionState(
        scenario.home,
        completeSessionState({
          repos: [
            materializedRepoState({
              cleanupObligated: true,
              sourceRoot: scenario.repoRoot,
              worktreePath: scenario.worktree(session)
            })
          ],
          rootSourceRoot: scenario.repoRoot,
          session
        })
      );
    };

    retain("first", [{ env: "E2E_FLOW1_SYMBOL", value: "SOL" }]);
    retain("second", [
      { env: "E2E_FLOW1_SYMBOL", value: "SOL" },
      { env: "E2E_FLOW2_SYMBOL", value: "NEAR" }
    ]);
    retain("current", [{ env: "E2E_FLOW2_SYMBOL", value: "current" }]);

    await scenario.spawn("current");
    const port = assignedApiPort(scenario, "current");

    const input = ResourceCommandInputSchema.parse(
      JSON.parse(scenario.readWorktree("current", "command-stdin.json"))
    );

    expect(input).toStrictEqual({ E2E_FLOW1_SYMBOL: ["SOL"], E2E_FLOW2_SYMBOL: ["NEAR"] });
    expect(
      scenario.recordedCommands("current").find((command) => command.name === "e2e-symbols")
        ?.outputs
    ).toStrictEqual([
      { env: "E2E_FLOW1_SYMBOL", value: "NEAR" },
      { env: "E2E_FLOW2_SYMBOL", value: "ATOM" }
    ]);
    expect(scenario.readWorktree("current", ".env")).toBe(
      `API_PORT=${port}\nDISCORD_CHANNEL=discord-current\n`
    );
  });

  it("rejects same-output resource command collisions during spawn", async () => {
    const scenario = createResourceCommandScenario({
      module: `import { writeFileSync } from "node:fs";

export default function ({ previous }) {
  writeFileSync("command-stdin.json", JSON.stringify(previous));
  return { E2E_FLOW1_SYMBOL: "SOL/USDT:USDT" };
}
`,
      name: "single-repo-resource-command-output-collision"
    });

    await scenario.spawn("first");

    await expect(scenario.spawn("second")).rejects.toThrow(
      /kind: same-output collision for E2E_FLOW1_SYMBOL[\s\S]*stdout:/u
    );
  });

  it("establishes a new retained input namespace for resource command renames", async () => {
    const scenario = createResourceCommandScenario({
      module: `export default function ({ previous }) {
  return { E2E_FLOW1_SYMBOL: previous.E2E_FLOW1_SYMBOL.length ? "LINK/USDT:USDT" : "SOL/USDT:USDT" };
}
`,
      name: "single-repo-resource-command-rename"
    });

    await scenario.spawn("banana");
    await scenario.spawn("other");
    scenario.writeRoot(
      "monke.yml",
      singleCommandMonkeYml({
        commandName: "renamed-symbols"
      })
    );
    scenario.writeWorktree(
      "banana",
      "scripts/resource-command.ts",
      `import { writeFileSync } from "node:fs";

export default function ({ previous }) {
  writeFileSync("command-stdin-renamed.json", JSON.stringify(previous));
  return { E2E_FLOW1_SYMBOL: "SOL/USDT:USDT" };
}
`
    );

    await scenario.materialize("banana");

    expect(JSON.parse(scenario.readWorktree("banana", "command-stdin-renamed.json"))).toStrictEqual(
      {
        E2E_FLOW1_SYMBOL: []
      }
    );
  });

  it("runs multiple resource commands in YAML order", async () => {
    const scenario = createResourceCommandScenario({
      files: {
        "scripts/first-symbols.ts": `import { appendFileSync } from "node:fs";

export default function () {
  appendFileSync("command-order.log", "first\\n");
  return { FIRST_SYMBOL: "SOL/USDT:USDT" };
}
`,
        "scripts/second-symbols.ts": `import { appendFileSync } from "node:fs";

export default function () {
  appendFileSync("command-order.log", "second\\n");
  return { SECOND_SYMBOL: "LINK/USDT:USDT" };
}
`
      },
      monkeYml: withDefaultApp(`resources:
  commands:
    z-first:
      run: ./scripts/first-symbols.ts
      outputs:
        - FIRST_SYMBOL
    a-second:
      run: ./scripts/second-symbols.ts
      outputs:
        - SECOND_SYMBOL`),
      name: "single-repo-resource-command-order"
    });

    await scenario.spawn("banana");

    expect(scenario.readWorktree("banana", "command-order.log")).toBe("first\nsecond\n");
  });

  it("includes retained outputs from a Session with a missing worktree in Resource command input until Cleanup removes them", async () => {
    const scenario = createResourceCommandScenario({
      module: `import { writeFileSync } from "node:fs";

export default function ({ previous }) {
  writeFileSync("command-stdin.json", JSON.stringify(previous));
  let value = "SOL/USDT:USDT";
  if (previous.E2E_FLOW1_SYMBOL.includes("LINK/USDT:USDT")) {
    value = "ATOM/USDT:USDT";
  } else if (previous.E2E_FLOW1_SYMBOL.includes("SOL/USDT:USDT")) {
    value = "LINK/USDT:USDT";
  }
  return { E2E_FLOW1_SYMBOL: value };
}
`,
      name: "single-repo-resource-command-cleanup-boundary"
    });

    new CheckoutResourceStore(scenario.home).save({
      owner: resourceOwner(scenario.repoRoot, scenario.worktree("first"), "first"),
      resourceCommandOutputs: [
        { name: "e2e-symbols", outputs: [{ env: "E2E_FLOW1_SYMBOL", value: "SOL/USDT:USDT" }] }
      ],
      resourceValues: [],
      version: 1
    });
    saveSessionState(scenario.home, {
      generation: { number: 1, status: "complete" },
      repos: [
        {
          assignedPorts: [],

          cleanupObligated: true,

          materializationStatus: "materialized",

          preparationStatus: "prepared",
          sourceRoot: scenario.repoRoot,
          worktreePath: getExpectedWorktreePath(scenario.home, scenario.repoRoot, "first")
        }
      ],
      rootSourceRoot: scenario.repoRoot,
      session: "first",
      version: 3
    });

    await scenario.spawn("second");
    expect(scenario.readWorktree("second", "command-stdin.json")).toContain("SOL/USDT:USDT");

    const secondState = loadSessionState(scenario.home, scenario.repoRoot, "second");
    saveSessionState(scenario.home, {
      ...secondState,
      repos: secondState.repos.map((repo) => ({ ...repo, assignedPorts: [] }))
    });

    scenario.cleanup();
    await scenario.spawn("third");

    const thirdInput = scenario.readWorktree("third", "command-stdin.json");
    expect(thirdInput).not.toContain("SOL/USDT:USDT");
    expect(thirdInput).toContain("LINK/USDT:USDT");
  });

  it("reuses complete resource command outputs and prunes undeclared outputs during spawn and materialize", async () => {
    const scenario = createResourceCommandScenario({
      module: `import { existsSync, readFileSync, writeFileSync } from "node:fs";

export default function () {
  const count = existsSync("command-runs") ? Number(readFileSync("command-runs", "utf8")) : 0;
  writeFileSync("command-runs", String(count + 1));
  return {
    E2E_FLOW1_SYMBOL: "SOL/USDT:USDT",
    E2E_FLOW2_SYMBOL: "LINK/USDT:USDT",
  };
}
`,
      name: "single-repo-resource-command-reuse",
      outputs: ["E2E_FLOW1_SYMBOL", "E2E_FLOW2_SYMBOL"]
    });

    await scenario.spawn("banana");
    const port = assignedApiPort(scenario, "banana");
    expect(scenario.readWorktree("banana", "command-runs")).toBe("1");

    await scenario.spawn("banana");
    await scenario.materialize("banana");

    expect(scenario.readWorktree("banana", "command-runs")).toBe("1");
    expect(scenario.readWorktree("banana", ".env")).toBe(`API_PORT=${port}\n`);

    scenario.writeWorktree(
      "banana",
      ".env",
      `API_PORT=${port}\nE2E_FLOW1_SYMBOL=stale\nE2E_FLOW2_SYMBOL=retired\n`
    );
    scenario.writeRoot("monke.yml", defaultAppYaml());
    await scenario.materialize("banana");

    expect(scenario.readWorktree("banana", ".env")).toBe(`API_PORT=${port}\n`);
    expect(scenario.recordedCommands("banana")[0]?.outputs).toHaveLength(2);
  });

  it("reruns resource commands during materialize when remembered outputs are incomplete", async () => {
    const scenario = createResourceCommandScenario({
      module: `import { existsSync, readFileSync, writeFileSync } from "node:fs";

export default function () {
  const count = existsSync("command-runs") ? Number(readFileSync("command-runs", "utf8")) : 0;
  writeFileSync("command-runs", String(count + 1));
  return { E2E_FLOW1_SYMBOL: "SOL/USDT:USDT" };
}
`,
      name: "single-repo-resource-command-incomplete"
    });

    await scenario.spawn("banana");
    const port = assignedApiPort(scenario, "banana");
    expect(scenario.readWorktree("banana", "command-runs")).toBe("1");

    scenario.writeRoot(
      "monke.yml",
      singleCommandMonkeYml({
        outputs: ["E2E_FLOW1_SYMBOL", "E2E_FLOW2_SYMBOL"]
      })
    );
    scenario.writeWorktree(
      "banana",
      "scripts/resource-command.ts",
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";

export default function ({ previous }) {
  writeFileSync("previous.json", JSON.stringify(previous));
  const count = existsSync("command-runs") ? Number(readFileSync("command-runs", "utf8")) : 0;
  writeFileSync("command-runs", String(count + 1));
  return {
    E2E_FLOW1_SYMBOL: "LINK/USDT:USDT",
    E2E_FLOW2_SYMBOL: "ATOM/USDT:USDT",
  };
}
`
    );

    await scenario.materialize("banana");

    expect(scenario.readWorktree("banana", "command-runs")).toBe("2");
    expect(JSON.parse(scenario.readWorktree("banana", "previous.json"))).toStrictEqual({
      E2E_FLOW1_SYMBOL: [],
      E2E_FLOW2_SYMBOL: []
    });
    expect(scenario.recordedCommands("banana")[0]?.outputs).toStrictEqual([
      { env: "E2E_FLOW1_SYMBOL", value: "LINK/USDT:USDT" },
      { env: "E2E_FLOW2_SYMBOL", value: "ATOM/USDT:USDT" }
    ]);
    expect(scenario.readWorktree("banana", ".env")).toBe(`API_PORT=${port}\n`);
  });

  it("persists resource command outputs during spawn before later materialization failures", async () => {
    const scenario = createResourceCommandScenario({
      appEnv: "OTHER=keep\n",
      module: `import { existsSync, readFileSync, writeFileSync } from "node:fs";

export default function () {
  const count = existsSync("command-runs") ? Number(readFileSync("command-runs", "utf8")) : 0;
  writeFileSync("command-runs", String(count + 1));
  return { E2E_FLOW1_SYMBOL: "SOL/USDT:USDT" };
}
`,
      name: "single-repo-resource-command-partial"
    });

    await expect(scenario.spawn("banana")).rejects.toThrow(/Missing mapped env vars/u);

    const partialState = scenario.readSessionState();
    expect(scenario.recordedCommands("banana")).toMatchObject([
      {
        name: "e2e-symbols",
        outputs: [{ env: "E2E_FLOW1_SYMBOL", value: "SOL/USDT:USDT" }]
      }
    ]);
    expect(partialState.repos[0]?.materializationStatus).toBe("failed");

    scenario.writeRoot("apps/api/.env.local", "PORT=3000\nOTHER=keep\n");
    scenario.writeWorktree("banana", "apps/api/.env.local", "PORT=3000\nOTHER=keep\n");

    await scenario.spawn("banana");
    const port = assignedApiPort(scenario, "banana");

    expect(scenario.readWorktree("banana", "command-runs")).toBe("1");
    expect(scenario.readWorktree("banana", ".env")).toBe(`API_PORT=${port}\n`);
  });

  it("lets materialize prune stale resource command env after a failed rerun retry", async () => {
    const scenario = createResourceCommandScenario({
      module: `export default function () {
  return {
    E2E_FLOW1_SYMBOL: "SOL/USDT:USDT",
    E2E_FLOW2_SYMBOL: "LINK/USDT:USDT",
  };
}
`,
      name: "single-repo-resource-command-prune-after-failure",
      outputs: ["E2E_FLOW1_SYMBOL", "E2E_FLOW2_SYMBOL"]
    });

    await scenario.spawn("banana");
    const port = assignedApiPort(scenario, "banana");
    scenario.writeWorktree("banana", "apps/api/.env.local", "OTHER=keep\n");
    scenario.writeRoot(
      "monke.yml",
      singleCommandMonkeYml({
        outputs: ["E2E_FLOW1_SYMBOL", "E2E_FLOW3_SYMBOL"]
      })
    );
    scenario.writeWorktree(
      "banana",
      "scripts/resource-command.ts",
      `export default function () {
  return {
    E2E_FLOW1_SYMBOL: "SOL/USDT:USDT",
    E2E_FLOW3_SYMBOL: "ATOM/USDT:USDT",
  };
}
`
    );

    await expect(scenario.materialize("banana")).rejects.toThrow(/Missing mapped env vars/u);

    expect(scenario.recordedCommands("banana")[0]?.outputs).toStrictEqual([
      { env: "E2E_FLOW1_SYMBOL", value: "SOL/USDT:USDT" },
      { env: "E2E_FLOW3_SYMBOL", value: "ATOM/USDT:USDT" },
      { env: "E2E_FLOW2_SYMBOL", value: "LINK/USDT:USDT" }
    ]);

    scenario.writeWorktree("banana", ".env", `API_PORT=${port}\nE2E_FLOW2_SYMBOL=retired\n`);
    scenario.writeWorktree("banana", "apps/api/.env.local", "PORT=3000\n");
    await scenario.materialize("banana");

    expect(scenario.readWorktree("banana", ".env")).toBe(`API_PORT=${port}\n`);
  });

  it.each([
    {
      expected: /kind: return contract violation/u,
      module: `export default function () {
  return {};
}
`,
      name: "missing output"
    },
    {
      expected: /kind: return contract violation/u,
      module: `export default function () {
  return { E2E_FLOW1_SYMBOL: "SOL", EXTRA: "x" };
}
`,
      name: "extra output"
    },
    {
      expected: /kind: return contract violation/u,
      module: `export default function () {
  return { E2E_FLOW1_SYMBOL: 42 };
}
`,
      name: "non-string output"
    },
    {
      expected: /kind: return contract violation[\s\S]*stdout:/u,
      module: `export default function () {
  return { E2E_FLOW1_SYMBOL: "   " };
}
`,
      name: "empty output"
    }
  ])("rejects resource command returns with $name during spawn", async ({ expected, module }) => {
    const scenario = createResourceCommandScenario({
      module,
      name: "single-repo-resource-command-contract"
    });

    await expect(scenario.spawn("banana")).rejects.toThrow(expected);
  });

  it.each([
    {
      expected: /must export acquire/u,
      module: `export const allocate = () => ({ E2E_FLOW1_SYMBOL: "SOL/USDT:USDT" });
`,
      name: "missing default export"
    },
    {
      expected: /must export acquire/u,
      module: `export default { E2E_FLOW1_SYMBOL: "SOL/USDT:USDT" };
`,
      name: "default export not a function"
    },
    {
      expected: /kind: nonzero exit 1[\s\S]*async Resource command boom/u,
      module: `export default async function () {
  throw new Error("async Resource command boom");
}
`,
      name: "rejected error"
    }
  ])(
    "reports resource command module failures with $name during spawn",
    async ({ expected, module }) => {
      const scenario = createResourceCommandScenario({
        module,
        name: "single-repo-resource-command-module-failure"
      });

      await expect(scenario.spawn("banana")).rejects.toThrow(expected);
    }
  );

  it("reports missing resource command modules during spawn", async () => {
    const scenario = createResourceCommandScenario({
      monkeYml: singleCommandMonkeYml({ run: "./scripts/missing-module.ts" }),
      name: "single-repo-resource-command-missing-module"
    });

    await expect(scenario.spawn("banana")).rejects.toThrow(
      /Resource command e2e-symbols failed[\s\S]*(?:Cannot find module|Module not found)/u
    );
  });

  it("reports thrown resource command failures during spawn with stderr and omits stdout", () => {
    const scenario = createResourceCommandScenario({
      module: `export default function () {
  console.log(process.env.SECRET_STDOUT);
  console.error("Resource command stderr");
  throw new Error("Allocation failed");
}
`,
      name: "single-repo-resource-command-throw"
    });

    // Keep the CLI process boundary here to check both output streams.
    const result = runMonkeCapturingFailure({
      args: ["spawn", "banana"],
      binDirectory: scenario.binDirectory,
      cwd: scenario.repoRoot,
      extraEnv: { SECRET_STDOUT: "secret stdout" },
      monkeHome: scenario.home
    });

    expect(result.error).not.toBeNull();
    expect(result.stderr).toMatch(
      /Resource command e2e-symbols failed[\s\S]*kind: nonzero exit 1[\s\S]*Resource command stderr[\s\S]*Allocation failed/u
    );
    expect(result.stderr).not.toContain("stdout:");
    expect(result.stderr).not.toContain("secret stdout");
    expect(result.stdout).not.toContain("secret stdout");
  });

  it("reports resource command timeouts during spawn", async () => {
    const scenario = createResourceCommandScenario({
      module: `process.on("SIGTERM", () => {});

export default async function () {
  await new Promise((resolve) => setTimeout(resolve, 5000));
  return { E2E_FLOW1_SYMBOL: "SOL/USDT:USDT" };
}
`,
      name: "single-repo-resource-command-timeout",
      timeoutSeconds: 1
    });

    await expect(scenario.spawn("banana")).rejects.toThrow(
      /Resource command e2e-symbols failed[\s\S]*kind: timeout[\s\S]*stderr:[\s\S]*<empty>/u
    );
    expect(scenario.recordedCommands("banana")).toStrictEqual([]);
  });
});

function createResourceCommandScenario(options: {
  appEnv?: string;
  commandName?: string;
  files?: Record<string, string>;
  module?: string;
  monkeYml?: string;
  name: string;
  outputs?: string[];
  resourceValuesYaml?: string;
  run?: string;
  timeoutSeconds?: number;
}): ResourceCommandScenario {
  const sandbox = makeTempDir(options.name);
  const binDirectory = path.join(sandbox, "bin");
  installShShim(binDirectory);
  const home = path.join(sandbox, "home");
  const moduleFiles = options.module ? { [moduleFilePath(options.run)]: options.module } : {};

  const repoRoot = createRepo(path.join(sandbox, "root"), {
    "apps/api/.env.local": options.appEnv ?? "PORT=3000\n",
    "monke.yml": options.monkeYml ?? singleCommandMonkeYml(options),
    ...moduleFiles,
    ...options.files
  });

  const worktree = (session: string) => getExpectedWorktreePath(home, repoRoot, session);

  return {
    binDirectory,
    cleanup() {
      return runMonke({
        args: ["cleanup"],
        binDirectory,
        cwd: repoRoot,
        monkeHome: home
      });
    },
    home,
    async materialize(session) {
      return await runMonkeAsync({
        args: ["materialize"],
        binDirectory,
        cwd: worktree(session),
        monkeHome: home
      });
    },
    readSessionState() {
      return readSingleYamlFile(path.join(home, "sessions"), SessionStateSchema);
    },
    readWorktree(session, relativePath) {
      return read(worktree(session), relativePath);
    },
    recordedCommands(session) {
      return new CheckoutResourceStore(home).get(resourceOwner(repoRoot, worktree(session)))
        .resourceCommandOutputs;
    },
    repoRoot,
    async spawn(session) {
      return await runMonkeAsync({
        args: ["spawn", session],
        binDirectory,
        cwd: repoRoot,
        monkeHome: home
      });
    },
    worktree,
    writeRoot(relativePath, contents) {
      write(repoRoot, relativePath, contents);
    },
    writeWorktree(session, relativePath, contents) {
      write(worktree(session), relativePath, contents);
    }
  };
}

function singleCommandMonkeYml(options: {
  commandName?: string;
  outputs?: string[];
  resourceValuesYaml?: string;
  run?: string;
  timeoutSeconds?: number;
}) {
  const resourceValues = options.resourceValuesYaml
    ? `  values:\n${indentBlock(options.resourceValuesYaml, 4)}\n`
    : "";

  const outputs = options.outputs ?? ["E2E_FLOW1_SYMBOL"];

  return withDefaultApp(`resources:
${resourceValues}  commands:
    ${options.commandName ?? "e2e-symbols"}:
      run: ${options.run ?? "./scripts/resource-command.ts"}
      timeoutSeconds: ${options.timeoutSeconds ?? 60}
      outputs:
${outputs.map((output) => `        - ${output}`).join("\n")}`);
}

function moduleFilePath(run = "./scripts/resource-command.ts") {
  return path.normalize(run);
}

function withDefaultApp(prefix: string) {
  return `${prefix}
${defaultAppYaml()}`;
}

function defaultAppYaml() {
  return `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
`;
}

function indentBlock(value: string, spaces: number) {
  const indentation = " ".repeat(spaces);

  return value
    .split("\n")
    .map((line) => `${indentation}${line}`)
    .join("\n");
}

function installFakePnpmBootstrapper(binDirectory: string) {
  const executablePath = path.join(binDirectory, "pnpm");
  write(
    binDirectory,
    "pnpm",
    `#!/bin/sh
set -eu
if [ "\${1:-}" = "install" ]; then
  mkdir -p node_modules/@demo/resource-lib
  cat > node_modules/@demo/resource-lib/package.json <<'EOF'
{"name":"@demo/resource-lib","type":"module","main":"index.js"}
EOF
  cat > node_modules/@demo/resource-lib/index.js <<'EOF'
export const resourceValue = "SOL/USDT:USDT";
EOF
  exit 0
fi

if [ "\${1:-}" = "exec" ] && [ "\${2:-}" = "bun" ]; then
  shift 2
  WORKSPACE_RUNNER=pnpm exec bun "$@"
fi

echo "unsupported pnpm invocation: $*" >&2
exit 1
`
  );
  chmodSync(executablePath, 0o755);
}
