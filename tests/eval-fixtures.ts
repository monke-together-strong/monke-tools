export function message(text: string) {
  return {
    content: [{ annotations: [], text, type: "output_text" }],
    id: "msg_1",
    role: "assistant",
    status: "completed",
    type: "message"
  };
}

export function read(path = "guide.md") {
  return {
    arguments: JSON.stringify({ path }),
    call_id: "call_1",
    name: "read_file",
    status: "completed",
    type: "function_call"
  };
}

export function grade(...verdicts: boolean[]) {
  return message(JSON.stringify({ verdicts }));
}

export function endpoint(...items: unknown[]) {
  const requests: string[] = [];

  const server = Bun.serve({
    async fetch(req) {
      if (
        req.method !== "POST" ||
        new URL(req.url).pathname !== "/v1/responses" ||
        req.headers.get("authorization") !== "Bearer stub"
      ) {
        return new Response(null, { status: 401 });
      }

      requests.push(await req.text());
      const item = items.shift();

      if (item === undefined) {
        return new Response("sensitive error", { status: 503 });
      }

      return Response.json({ output: [item], status: "completed" });
    },
    hostname: "127.0.0.1",
    port: 0
  });

  return {
    provider: { apiKey: "stub", baseUrl: `http://127.0.0.1:${server.port}/v1/`, model: "stub" },
    requests,
    [Symbol.asyncDispose]() {
      return server.stop(true);
    }
  };
}
