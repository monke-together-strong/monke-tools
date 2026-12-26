import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Check } from "./case.ts";
import { CLAUDE, loginEnv } from "./run.ts";
import type { Trace } from "./trace.ts";

const SCHEMA = JSON.stringify({
  additionalProperties: false,
  properties: { pass: { type: "boolean" }, why: { type: "string" } },
  required: ["why", "pass"],
  type: "object"
});

const ask = async (prompt: string) => {
  // Its own home, so it reads none of the user's settings, instructions or other variables.
  const home = await mkdtemp(path.join(tmpdir(), "agent-eval-judge-"));

  const { ANTHROPIC_AUTH_TOKEN = "", ANTHROPIC_BASE_URL = "https://api.anthropic.com" } =
    await loginEnv();

  const env = { ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL, HOME: home, PATH: "/usr/bin:/bin" };

  const answer = await new Promise<string>((done, fail) => {
    const child = spawn(
      CLAUDE,
      [
        "--print",
        "--model",
        "claude-opus-5-6",
        "--effort",
        "low",
        "--output-format",
        "json",
        "--tools",
        "",
        "--strict-mcp-config",
        "--setting-sources",
        "",
        "--no-session-persistence",
        "--system-prompt",
        "You grade transcripts against one criterion. Judge only that criterion, and quote the deciding words.",
        "--json-schema",
        SCHEMA
      ],
      { cwd: home, env, stdio: ["pipe", "pipe", "ignore"] }
    );

    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("error", fail);
    child.on("close", () => {
      done(out);
    });
    child.stdin.end(prompt);
  });

  await rm(home, { force: true, recursive: true });

  return answer;
};

/** A check only a reader can make. Use it for wording; check actions in code. */
export const judge = (
  name: string,
  criterion: string,
  pick = (trace: Trace) => trace.final
): Check => ({
  name,
  run: async (trace) => {
    const text = pick(trace);

    if (!text.trim()) {
      return "nothing was written";
    }

    const prompt = `Criterion (pass is true only when it holds):\n${criterion}\n\n<agent_output>\n${text}\n</agent_output>`;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const reply = JSON.parse((await ask(prompt)) || "{}") as {
        structured_output?: { pass: boolean; why: string };
      };

      if (reply.structured_output) {
        return reply.structured_output.pass || reply.structured_output.why;
      }
    }

    throw new Error("the judge did not answer");
  }
});
