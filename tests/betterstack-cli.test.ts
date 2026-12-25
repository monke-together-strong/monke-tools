import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { loadEnvFileIfPresent } from "../skills/internal/betterstack-cli/scripts/betterstack-cli/env.ts";
import { makeTempDir } from "./helpers.ts";

const cliPath = path.resolve(
  import.meta.dirname,
  "../skills/internal/betterstack-cli/scripts/betterstack-cli/index.ts"
);

interface MockResponse {
  body: string;
  status?: number;
  statusText?: string;
  url?: string;
}

async function runWithResponses(args: string[], ...responses: MockResponse[]) {
  return await runWithEnv({}, args, ...responses);
}

async function runWithEnv(
  env: Record<string, string | undefined>,
  args: string[],
  ...responses: MockResponse[]
) {
  const cwd = makeTempDir("betterstack-responses");
  const preload = path.join(cwd, "fetch.ts");
  await Bun.write(
    preload,
    `const responses = ${JSON.stringify(responses)};
     globalThis.fetch = async (input, init) => {
       const { body, url, ...responseInit } = responses.shift();
       const request = new Request(input, init);
       if (url && request.url !== url) throw new Error("Unexpected request: " + request.url);
       return new Response(body, responseInit);
     };`
  );

  const child = Bun.spawn([process.execPath, "--preload", preload, cliPath, ...args], {
    cwd,
    env: {
      ...process.env,
      BETTER_STACK_TOKEN: "",
      BETTERSTACK_API_TOKEN: "",
      BETTERSTACK_ENV_FILE: undefined,
      ...env
    },
    stderr: "pipe",
    stdout: "pipe"
  });

  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text()
  ]);

  return { exitCode, stderr, stdout };
}

const queryArgs = [
  "query",
  "run",
  "--source-id",
  "1",
  "--table",
  "logs",
  "--sql",
  "SELECT 1",
  "--url",
  "https://test-connect.betterstackdata.com",
  "--username",
  "user",
  "--password",
  "password"
];

const failedResponse = {
  body: '{"details":{"reason":"PRIVATE_ERROR_BODY"}}',
  status: 503,
  statusText: "PRIVATE_STATUS_TEXT"
};

describe("Better Stack content I/O", () => {
  it.each(["explicit", "variable", "demo"])(
    "loads %s Better Stack env credentials before sending SQL file contents",
    async (selection) => {
      const directory = makeTempDir("betterstack-content-io");
      const envFile = path.join(directory, selection === "demo" ? ".env.demo" : "query.env");
      const sqlFile = path.join(directory, "query.sql");
      const preloadFile = path.join(directory, "capture-fetch.ts");
      const sql = "\uFEFFSELECT 'banana 🍌'\r\nFROM logs\n";
      await Promise.all([
        Bun.write(
          envFile,
          [
            "# Query credentials",
            "export BETTERSTACK_QUERY_URL='https://test-connect.betterstackdata.com'",
            'BETTERSTACK_QUERY_USERNAME="file-user"',
            'BETTERSTACK_QUERY_PASSWORD="file-password"',
            ""
          ].join("\r\n")
        ),
        Bun.write(sqlFile, sql),
        Bun.write(
          preloadFile,
          `globalThis.fetch = async (input, init) => {
          const request = new Request(input, init);
          return Response.json({
            authorization: request.headers.get("Authorization"),
            method: request.method,
            sql: Buffer.from(await request.arrayBuffer()).toString("utf8"),
            url: request.url
          });
        };`
        )
      ]);

      const child = Bun.spawn(
        [
          process.execPath,
          "--preload",
          preloadFile,
          cliPath,
          "query",
          "run",
          "--source-id",
          "1",
          "--table",
          "logs",
          "--sql-file",
          sqlFile,
          ...(selection === "explicit" ? ["--env-file", envFile] : [])
        ],
        {
          cwd: directory,
          env: {
            ...process.env,
            BETTER_STACK_TOKEN: "",
            BETTERSTACK_API_TOKEN: "",
            BETTERSTACK_ENV_FILE:
              selection === "variable"
                ? envFile
                : selection === "explicit"
                  ? path.join(directory, "unused.env")
                  : undefined,
            BETTERSTACK_QUERY_PASSWORD: undefined,
            BETTERSTACK_QUERY_URL: undefined,
            BETTERSTACK_QUERY_USERNAME: "inherited-user"
          },
          stderr: "pipe",
          stdout: "pipe"
        }
      );

      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text()
      ]);

      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout)).toStrictEqual({
        authorization: `Basic ${Buffer.from("inherited-user:file-password").toString("base64")}`,
        method: "POST",
        sql,
        url: "https://test-connect.betterstackdata.com/"
      });
    }
  );

  it.each([
    {
      expected: {
        exitCode: 0,
        stderr:
          "Warning: skipped Better Stack table and source endpoint checks; could not load source metadata: Better Stack API request failed with HTTP 503.\n",
        stdout: "ok\n"
      },
      label: "unavailable",
      metadata: failedResponse
    },
    {
      expected: { exitCode: 1, stderr: "Invalid Better Stack metadata response.\n", stdout: "" },
      label: "malformed",
      metadata: { body: "PRIVATE_INVALID_JSON" }
    }
  ])("reports the query outcome when source metadata is $label", async ({ expected, metadata }) => {
    const result = await runWithResponses(
      [...queryArgs, "--token", "metadata-token"],
      { ...metadata, url: "https://telemetry.betterstack.com/api/v1/sources/1" },
      { body: "ok", url: "https://test-connect.betterstackdata.com/" }
    );

    expect(result).toStrictEqual(expected);
  });

  it.each([
    { args: ["--env-file", "missing.env"], env: {}, label: "--env-file" },
    { args: [], env: { BETTERSTACK_ENV_FILE: "missing.env" }, label: "BETTERSTACK_ENV_FILE" }
  ])(
    "rejects a missing file named by $label instead of using inherited credentials",
    async ({ args, env }) => {
      const result = await runWithEnv(
        { ...env, BETTER_STACK_TOKEN: "inherited-token" },
        ["source", "list", ...args],
        { body: '{"data":[]}' }
      );

      expect(result).toStrictEqual({
        exitCode: 1,
        stderr: "Env file not found: missing.env\n",
        stdout: ""
      });
    }
  );

  it("reports a query URL without HTTPS as one line", async () => {
    await expect(
      runWithResponses([...queryArgs, "--url", "http://test-connect.betterstackdata.com"])
    ).resolves.toStrictEqual({
      exitCode: 1,
      stderr: "Better Stack query URL must use HTTPS.\n",
      stdout: ""
    });
  });

  it("ignores missing Better Stack env files and propagates other read errors", async () => {
    const directory = makeTempDir("betterstack-env-read-errors");
    await expect(
      loadEnvFileIfPresent(path.join(directory, "missing.env"))
    ).resolves.toBeUndefined();
    await expect(loadEnvFileIfPresent(directory)).rejects.toMatchObject({ code: "EISDIR" });
  });
});

describe("Better Stack metadata output", () => {
  const source = {
    attributes: {
      data_region: "us",
      name: "Logs",
      table_name: "logs",
      team_id: 7,
      team_name: "Ops"
    },
    id: "37",
    type: "source"
  };

  const connection = {
    attributes: {
      host: "us-connect.betterstackdata.com",
      port: 443,
      team_ids: [7],
      team_names: ["Ops"],
      username: "reader"
    },
    id: "2",
    type: "connection"
  };

  const privateFields = {
    token: "PRIVATE_INGESTION_TOKEN",
    unfamiliar: { nested: "PRIVATE_NESTED" }
  };

  const rawSource = {
    ...source,
    ...privateFields,
    attributes: { ...source.attributes, ...privateFields }
  };

  const rawConnection = {
    ...connection,
    ...privateFields,
    attributes: { ...connection.attributes, password: "PRIVATE_PASSWORD", ...privateFields }
  };

  function pagination(resource: string) {
    const base = `https://telemetry.betterstack.com/api/v1/${resource}`;

    return {
      first: `${base}?page=1`,
      last: `${base}?page=3`,
      next: `${base}?page=2`,
      prev: null,
      total_count: 3
    };
  }

  it.each([
    {
      args: ["source", "get", "--id", "37"],
      expected: { data: source },
      raw: { data: rawSource, ...privateFields },
      url: "https://telemetry.betterstack.com/api/v1/sources/37"
    },
    {
      args: ["source", "list"],
      expected: { data: [source], pagination: pagination("sources") },
      raw: {
        data: [rawSource],
        pagination: { ...pagination("sources"), ...privateFields },
        ...privateFields
      },
      url: "https://telemetry.betterstack.com/api/v1/sources"
    },
    {
      args: ["connection", "list"],
      expected: { data: [connection], pagination: pagination("connections") },
      raw: {
        data: [rawConnection],
        pagination: { ...pagination("connections"), ...privateFields },
        ...privateFields
      },
      url: "https://telemetry.betterstack.com/api/v1/connections"
    }
  ])("prints only supported metadata for $args", async ({ args, expected, raw, url }) => {
    const { exitCode, stderr, stdout } = await runWithResponses(
      [...args, "--token", "metadata-token"],
      { body: JSON.stringify(raw), url }
    );

    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).not.toContain("PRIVATE_");
    expect(JSON.parse(stdout)).toStrictEqual(expected);
  });

  it.each([
    { args: ["source", "get", "--id", "1"], body: "PRIVATE_INVALID_JSON" },
    {
      args: ["source", "list"],
      body: JSON.stringify({ data: [rawSource, { attributes: privateFields }] })
    },
    {
      args: ["connection", "list"],
      body: JSON.stringify({ data: [rawConnection], pagination: { next: privateFields } })
    }
  ])(
    "rejects malformed metadata for $args without printing any payload",
    async ({ args, body }) => {
      await expect(
        runWithResponses([...args, "--token", "metadata-token"], { body })
      ).resolves.toStrictEqual({
        exitCode: 1,
        stderr: "Invalid Better Stack metadata response.\n",
        stdout: ""
      });
    }
  );

  it.each([
    { args: ["source", "list", "--token", "metadata-token"], status: 401 },
    { args: queryArgs, status: 503 }
  ])("reports only the HTTP status on failure for $args", async ({ args, status }) => {
    await expect(runWithResponses(args, { ...failedResponse, status })).resolves.toStrictEqual({
      exitCode: 1,
      stderr: `Better Stack API request failed with HTTP ${status}.\n`,
      stdout: ""
    });
  });
});
