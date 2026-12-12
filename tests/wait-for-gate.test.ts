import path from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import { runCliAsync } from "../src/index.ts";
import { makeTempDir, write, writeExecutable } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

type Endpoint = "jobs" | "runs" | "status";

// The exit codes `mt prs wait-for-gate --help` documents for each gate status.
const exitCodes = { failed: 1, passed: 0, skipped: 2, timed_out: 3 };

interface Expected {
  detail: string;
  status: keyof typeof exitCodes;
}

/**
 * Runs `mt prs wait-for-gate` against a fake `gh` that serves each endpoint's responses in order,
 * repeating the last one, on a virtual clock that advances only while the wait sleeps.
 */
async function waitForGate(
  args: string[],
  script: Partial<Record<Endpoint, unknown[]>>,
  timing = ["--interval", "15s", "--timeout", "1m"]
) {
  const bin = makeTempDir("wait-for-gate");

  write(bin, "responses.json", JSON.stringify(script));

  const repo = args[args.indexOf("--repo") + 1];
  const sha = args[args.indexOf("--sha") + 1];
  writeExecutable(
    path.join(bin, "gh"),
    `#!/usr/bin/env bun
const [command, endpoint] = process.argv.slice(2);
if (command !== "api") throw new Error("unexpected gh command: " + command);
const { origin, pathname, searchParams } = new URL(endpoint, "https://api.github.com");
if (origin !== "https://api.github.com") throw new Error("unexpected gh api origin: " + origin);
let key;
if (pathname === "/repos/${repo}/actions/runs/7/jobs") {
  key = "jobs";
} else if (pathname === "/repos/${repo}/actions/runs" && searchParams.get("head_sha") === "${sha}") {
  key = "runs";
} else if (pathname === "/repos/${repo}/commits/${sha}/statuses") {
  key = "status";
} else {
  throw new Error("unexpected gh api endpoint: " + endpoint);
}
const responses = (await Bun.file(import.meta.dir + "/responses.json").json())[key];
const cursor = Bun.file(import.meta.dir + "/" + key + ".next");
const index = await cursor.exists() ? Number(await cursor.text()) : 0;
let response = responses[index];
let finished = true;
if (key === "status") {
  const size = Number(searchParams.get("per_page") ?? 30);
  const page = Number(searchParams.get("page") ?? 1);
  response = response.slice((page - 1) * size, page * size);
  finished = response.length < size;
}
console.log(JSON.stringify(response));
if (finished && index + 1 < responses.length) await Bun.write(cursor, String(index + 1));
`
  );

  let now = 0;
  let stdout = "";
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);

  const sleep = vi.spyOn(Bun, "sleep").mockImplementation(async (ms) => {
    now += Number(ms);
  });

  try {
    await runCliAsync(
      ["prs", "wait-for-gate", ...timing, ...args],
      createTestRuntime({
        env: { PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
        onStdout(text) {
          stdout += text;
        }
      })
    );

    return { exitCode: process.exitCode, now, stdout };
  } finally {
    clock.mockRestore();
    sleep.mockRestore();
    process.exitCode = undefined;
  }
}

function result({ detail, status }: Expected) {
  return { exitCode: exitCodes[status], stdout: `${status}: ${detail}\n` };
}

describe("mt prs wait-for-gate on a Railway service", () => {
  const context = "crypto-trading - crypto-trading";

  const gate = [
    "--repo",
    "monke-together-strong/crypto-trading",
    "--sha",
    "5702fe9",
    "--railway",
    context
  ];

  const deployUrl = (id: string) =>
    `https://railway.com/project/p/service/s?id=${id}&environmentId=e`;

  const status = (state: string, description: string, id = "d1") => ({
    context,
    description,
    state,
    target_url: deployUrl(id)
  });

  it.each<{ expected: Expected; name: string; responses: unknown[] }>([
    {
      expected: {
        detail: `${context}: Railway reported success without a matching pending status. Check the deployment and required checks. ${deployUrl("d1")}`,
        status: "failed"
      },
      name: "fails when Railway reports success without a pending status",
      responses: [[status("success", "Success - crypto-trading-demo.up.railway.app")]]
    },
    {
      expected: {
        detail: `${context}: Success - crypto-trading-demo.up.railway.app: ${deployUrl("d1")}`,
        status: "passed"
      },
      name: "passes once the deploy Railway started succeeds",
      responses: [
        [],
        [status("pending", "Railway is deploying the service")],
        [
          status("success", "Success - crypto-trading-demo.up.railway.app"),
          status("pending", "Railway is deploying the service")
        ]
      ]
    },
    {
      expected: {
        detail: `${context}: Success - crypto-trading-demo.up.railway.app: ${deployUrl("d2")}`,
        status: "passed"
      },
      name: "passes when only the latest success has a matching pending status",
      responses: [
        [
          status("success", "Success - crypto-trading-demo.up.railway.app", "d2"),
          status("pending", "Railway is deploying the service", "d2"),
          status("success", "Success - crypto-trading-demo.up.railway.app")
        ]
      ]
    },
    {
      expected: {
        detail: `${context}: Railway reported success without a matching pending status. Check the deployment and required checks. ${deployUrl("d2")}`,
        status: "failed"
      },
      name: "rejects a pending status for a different deployment URL",
      responses: [
        [
          status("success", "Success - crypto-trading-demo.up.railway.app", "d2"),
          status("success", "Success - crypto-trading-demo.up.railway.app"),
          status("pending", "Railway is deploying the service")
        ]
      ]
    },
    {
      expected: {
        detail: `${context}: Railway reported success without a matching pending status. Check the deployment and required checks. ${deployUrl("d1")}`,
        status: "failed"
      },
      name: "rejects pending evidence from another context with the same deployment URL",
      responses: [
        [
          status("success", "Success - crypto-trading-demo.up.railway.app"),
          { ...status("pending", "Deploying"), context: "preview" }
        ]
      ]
    },
    {
      expected: {
        detail: `${context}: No deployment needed - watched paths not modified: ${deployUrl("d1")}`,
        status: "skipped"
      },
      name: "skips a service whose watched paths did not change",
      responses: [[status("success", "No deployment needed - watched paths not modified")]]
    },
    {
      expected: { detail: `${context}: Deployment failed: ${deployUrl("d1")}`, status: "failed" },
      name: "fails when the deploy fails",
      responses: [
        [
          status("failure", "Deployment failed"),
          status("pending", "Railway is deploying the service")
        ]
      ]
    },
    {
      expected: {
        detail: `${context}: Deployment failed next line: ${deployUrl("d1")}`,
        status: "failed"
      },
      name: "strips ANSI escapes and control characters from GitHub status output",
      responses: [
        [
          status("failure", "\u001B[31mDeployment\u001B[0m\u0000 failed\r\nnext\tline"),
          status("pending", "Railway is deploying the service")
        ]
      ]
    }
  ])("$name", async ({ expected, responses }) => {
    await expect(waitForGate(gate, { status: responses })).resolves.toMatchObject(result(expected));
  });

  it("passes when the deployment's pending status is on a later page", async () => {
    const other = {
      context: "ci",
      description: null,
      state: "success",
      target_url: null
    };

    await expect(
      waitForGate(gate, {
        status: [
          [
            other,
            status("success", "Success - crypto-trading-demo.up.railway.app"),
            ...Array.from({ length: 98 }, () => other),
            status("pending", "Railway is deploying the service")
          ]
        ]
      })
    ).resolves.toMatchObject(
      result({
        detail: `${context}: Success - crypto-trading-demo.up.railway.app: ${deployUrl("d1")}`,
        status: "passed"
      })
    );
  });
});

describe("mt prs wait-for-gate on a deploy job within a pipeline", () => {
  const url = "https://github.com/o/r/actions/runs/7";
  const gate = ["--repo", "o/r", "--sha", "abc123", "--workflow", "CI", "--job", "Deploy"];

  const run = (status: string, conclusion: string | null = null) => ({
    workflow_runs: [
      {
        conclusion,
        created_at: "2026-10-24T16:44:29Z",
        html_url: url,
        id: 7,
        name: "CI",
        path: ".github/workflows/ci.yml",
        status
      }
    ]
  });

  const jobs = (...entries: [name: string, status: string, conclusion: string | null][]) => ({
    jobs: entries.map(([name, status, conclusion]) => ({ conclusion, name, status }))
  });

  it.each<{ expected: Expected; jobs: unknown[]; name: string; runs: unknown[] }>([
    {
      expected: { detail: `Deploy succeeded: ${url}`, status: "passed" },
      jobs: [
        jobs(["Test", "in_progress", null]),
        jobs(
          ["Test", "completed", "success"],
          ["Deploy", "completed", "success"],
          ["Notify", "queued", null]
        )
      ],
      name: "passes when the deploy job succeeds, before the run completes",
      runs: [{ workflow_runs: [] }, run("in_progress")]
    },
    {
      expected: {
        detail: `Deploy skipped. Other failed jobs: Test, Build: ${url}`,
        status: "failed"
      },
      jobs: [
        jobs(
          ["Test", "completed", "failure"],
          ["Build", "completed", "timed_out"],
          ["Deploy", "completed", "skipped"],
          ["Lint", "in_progress", null]
        )
      ],
      name: "fails a skipped deploy job when other jobs fail before the run ends",
      runs: [run("in_progress")]
    },
    {
      expected: {
        detail: `Deploy never ran; CI concluded failure (failed: Test): ${url}`,
        status: "failed"
      },
      jobs: [jobs(["Test", "in_progress", null]), jobs(["Test", "completed", "failure"])],
      name: "fails when the run fails before the deploy job is reached",
      runs: [run("in_progress"), run("completed", "failure")]
    },
    {
      expected: { detail: `Deploy concluded failure: ${url}`, status: "failed" },
      jobs: [jobs(["Test", "completed", "success"], ["Deploy", "completed", "failure"])],
      name: "fails when the deploy job fails",
      runs: [run("in_progress")]
    },
    {
      expected: { detail: `Deploy skipped: ${url}`, status: "skipped" },
      jobs: [jobs(["Test", "completed", "success"], ["Deploy", "completed", "skipped"])],
      name: "reports a skip when the run finishes without failed jobs",
      runs: [run("completed", "success")]
    },
    {
      expected: { detail: `Deploy skipped. Other failed jobs: Test: ${url}`, status: "failed" },
      jobs: [
        jobs(["Test", "in_progress", null], ["Deploy", "completed", "skipped"]),
        jobs(["Test", "completed", "failure"], ["Deploy", "completed", "skipped"])
      ],
      name: "rechecks a skipped deploy job until another job fails",
      runs: [run("in_progress")]
    },
    {
      expected: { detail: `Deploy is not started: ${url}`, status: "timed_out" },
      jobs: [jobs(["Test", "in_progress", null])],
      name: "times out while the pipeline is still running",
      runs: [run("in_progress")]
    }
  ])("$name", async ({ expected, jobs: jobResponses, runs }) => {
    await expect(waitForGate(gate, { jobs: jobResponses, runs })).resolves.toMatchObject(
      result(expected)
    );
  });

  it("stops at the timeout when it is shorter than the interval", async () => {
    const waited = await waitForGate(
      gate,
      { jobs: [jobs(["Test", "in_progress", null])], runs: [run("in_progress")] },
      ["--interval", "5m", "--timeout", "1m"]
    );

    expect([waited.exitCode, waited.now]).toStrictEqual([exitCodes.timed_out, 60_000]);
  });
});
