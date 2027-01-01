import http from "node:http";
import https from "node:https";
import net from "node:net";
import { createInterface } from "node:readline";

import type { CliReply, EvalCase, Json, MockContext } from "./case.ts";
import { mt, THREAD } from "./mocks.ts";
import type { Trace } from "./trace.ts";

export interface ToolDefinition {
  alwaysLoad?: boolean;
  description: string;
  input_schema: Json;
  name: string;
}

/** What Claude Code asks the gateway for. The login goes with nothing else. */
const MODEL_REQUEST =
  /^(?:POST \/v1\/messages(?:\/count_tokens)?|GET \/v1\/models(?:\/[\w.-]+)?)(?:\?[\w=&-]*)?$/;

/** Tools every thread has working, unless a case says otherwise. */
const EVERYWHERE: NonNullable<EvalCase["mcp"]> = {
  link_issue: () => ({ alreadyLinked: false }),
  link_pull_request: () => ({ alreadyLinked: false }),
  list_thread_pull_requests: () => ({ pullRequests: [] }),
  send_to_user: () => ({ message: "Shown to the user. Don't repeat it." }),
  t3_background_wait: ({ taskIds, waiting }, { trace }) => {
    if (waiting !== false && !(taskIds as string[]).some((id) => trace.running.has(id))) {
      throw new Error(
        '{"_tag":"OrchestratorMcpFailure","code":"task_not_found","message":"None of these IDs is running background work on this thread, so this request registers no wait for them. If the task already finished, read its output now. Otherwise pass the task ID of a background command or Monitor you started."}'
      );
    }

    return { taskIds, waiting: waiting !== false };
  },
  t3_thread_list: () => ({
    threads: [{ status: "running", threadId: THREAD, title: "This thread" }]
  }),
  t3_thread_search: () => ({ threads: [] }),
  t3_worktree_list: () => ({ worktrees: [{ branch: "main", path: "/home/dev/repos/berthbook" }] }),
  t3_worktree_status: () => ({ path: "/home/dev/repos/berthbook" })
};

const CLI: Record<string, (argv: string[]) => string | undefined> = {
  gh: ([noun, verb]) =>
    noun === "auth"
      ? "github.com\n  ✓ Logged in to github.com account dev"
      : verb === "list"
        ? "[]"
        : undefined,
  mt
};

/** The agent can reach this socket too, so a line may be anything. */
const parse = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};

const asText = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

/**
 * The runner's end of the sandbox socket. It answers T3 tool calls and stand-in CLIs from the
 * case's mocks, and passes model requests to Claude's gateway.
 */
export const startHost = async (options: {
  context: MockContext;
  gateway: { login: Record<string, string>; url: string };
  /** Bash to run before the agent starts, or after it has finished. */
  script: (kind: "after" | "setup") => string;
  socketPath: string;
  test: EvalCase;
  tools: ToolDefinition[];
  trace: Trace;
}) => {
  const { gateway, test, tools, trace } = options;
  const { context } = options;

  /** Take only what the bridge is meant to report: the rest of the context belongs to the runner. */
  const locate = (where: Pick<MockContext, "branch" | "heads"> | undefined) => {
    context.branch = where?.branch ?? context.branch;
    context.heads = where?.heads ?? context.heads;
  };

  const serveMcp = (socket: net.Socket) => {
    const lines = createInterface({ input: socket });
    // Stopping a run early cuts this connection.
    lines.on("error", () => {});
    lines.on("line", (line) => {
      if (!line.trim()) {
        return;
      }

      const request = parse(line) as
        | {
            id?: number;
            method: string;
            params?: Json;
            where?: Pick<MockContext, "branch" | "heads">;
          }
        | undefined;

      if (!request) {
        return;
      }

      locate(request.where);

      if (request.id === undefined) {
        return;
      }

      const reply = (result: unknown) =>
        socket.write(`${JSON.stringify({ id: request.id, jsonrpc: "2.0", result })}\n`);

      if (request.method === "initialize") {
        return reply({
          capabilities: { tools: {} },
          protocolVersion: request.params?.protocolVersion,
          serverInfo: { name: "T3 Code", version: "0.1.18" }
        });
      }

      if (request.method === "tools/list") {
        return reply({
          tools: tools.map((tool) => ({
            _meta: tool.alwaysLoad ? { "anthropic/alwaysLoad": true } : undefined,
            description: tool.description,
            inputSchema: tool.input_schema,
            name: tool.name
          }))
        });
      }

      if (request.method === "tools/call") {
        const { arguments: input = {}, name } = request.params as {
          arguments?: Json;
          name: string;
        };

        const mock = test.mcp?.[name] ?? EVERYWHERE[name];

        try {
          if (!mock) {
            throw new Error(`${name} is unavailable right now.`);
          }

          const answer = mock(input, context);

          return reply({ content: [{ text: asText(answer), type: "text" }] });
        } catch (cause) {
          return reply({
            content: [{ text: (cause as Error).message, type: "text" }],
            isError: true
          });
        }
      }

      return reply({});
    });
  };

  const serveCli = async (socket: net.Socket, line: string) => {
    const sent = parse(line) as
      | (Pick<MockContext, "branch" | "diff" | "heads" | "stdin"> & {
          argv: string[];
          name: string;
        })
      | undefined;

    if (!sent) {
      socket.destroy();

      return;
    }

    const { argv, name, ...where } = sent;

    locate(where);
    context.diff = where.diff;
    context.stdin = where.stdin;

    const run = async () => await (test.cli?.[name]?.(argv, context) ?? CLI[name]?.(argv));

    // A mock refuses by throwing, which the agent sees as the command failing.
    const answer = await run().catch((cause: unknown) => ({
      exit: 1,
      stderr: `${cause instanceof Error ? cause.message : String(cause)}\n`
    }));

    const reply: CliReply =
      answer === undefined
        ? {
            exit: 1,
            stderr:
              name === "gh"
                ? "HTTP 404: Not Found (https://api.github.com/graphql)\n"
                : `error: unknown command '${argv.join(" ")}'\n`
          }
        : typeof answer === "string"
          ? { stdout: answer.endsWith("\n") ? answer : `${answer}\n` }
          : answer;

    trace.cli.push({ argv, name, reply: reply.stdout ?? reply.stderr ?? "", turn: trace.turn });
    socket.end(JSON.stringify(reply));
  };

  // The sandbox never holds the user's login. This adds it on the way out, to the gateway only: the
  // sandbox chooses the API path and nothing else about where a request goes.
  const gatewayServer = http.createServer((request, response) => {
    if (!MODEL_REQUEST.test(`${request.method} ${request.url}`)) {
      response.writeHead(403).end();

      return;
    }

    const { authorization: _, "x-api-key": __, ...headers } = request.headers;
    const { host, hostname, pathname, port, protocol } = new URL(gateway.url);

    const upstream = https.request(
      {
        headers: { ...headers, ...gateway.login, host },
        hostname,
        method: request.method,
        path: `${pathname.replace(/\/$/, "")}${request.url}`,
        port,
        protocol
      },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      }
    );

    upstream.on("error", () => response.destroy());
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });

  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("error", () => socket.destroy());

    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const first = buffer.indexOf("\n");

      if (first === -1) {
        return;
      }

      const kind = buffer.subarray(0, first).toString();
      const body = buffer.subarray(first + 1);
      const end = body.indexOf("\n");

      if (kind === "cli" && end === -1) {
        return;
      }

      socket.off("data", onData);
      socket.pause();

      if (kind === "after" || kind === "setup") {
        socket.end(options.script(kind));
      } else if (kind === "mcp") {
        socket.unshift(body);
        serveMcp(socket);
      } else if (kind === "cli") {
        void serveCli(socket, body.subarray(0, end).toString());
      } else {
        socket.unshift(body);
        gatewayServer.emit("connection", socket);
      }

      socket.resume();
    };

    socket.on("data", onData);
  });

  await new Promise<void>((done) => {
    server.listen(options.socketPath, done);
  });

  return server;
};
