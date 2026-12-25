import type { Json } from "./case.ts";

export interface Call {
  error: boolean;
  id: string;
  input: Json;
  name: string;
  result?: string;
  turn: number;
}

interface CliCall {
  argv: string[];
  name: string;
  reply: string;
  turn: number;
}

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part: Json) => (typeof part.text === "string" ? part.text : "")).join("\n")
      : "";

/** Everything one run did, in order, built from Claude Code's stream-json output. */
export class Trace {
  calls: Call[] = [];
  cli: CliCall[] = [];
  /** What the agent wrote, one entry per text block. */
  texts: { text: string; turn: number }[] = [];
  /** The closing message of each finished turn. */
  finals: string[] = [];
  turn = 0;
  cost = 0;
  apiError: string | undefined;
  /** What the case's `after` script printed. */
  after = "";
  /** Background commands still running, by the ID Claude Code gave them. */
  running = new Set<string>();

  get background() {
    return this.running.size;
  }

  add(event: Json) {
    if (event.parent_tool_use_id) {
      return;
    }

    const message = event.message as { content?: Json[] } | undefined;

    if (event.type === "assistant") {
      if (event.error) {
        this.apiError = String(event.error);
      }

      for (const part of message?.content ?? []) {
        if (part.type === "text") {
          this.texts.push({ text: String(part.text), turn: this.turn });
        }

        if (part.type === "tool_use") {
          this.calls.push({
            error: false,
            id: String(part.id),
            input: (part.input ?? {}) as Json,
            name: String(part.name).replace("mcp__t3-code__", "t3:"),
            turn: this.turn
          });
        }
      }
    }

    if (event.type === "user" && Array.isArray(message?.content)) {
      for (const part of message.content) {
        if (part.type !== "tool_result") {
          continue;
        }

        const call = this.calls.find((one) => one.id === part.tool_use_id);

        if (call) {
          call.result = textOf(part.content);
          call.error = part.is_error === true;
          const id = /running in background with ID: (\w+)/.exec(call.result)?.[1];

          if (id) {
            this.running.add(id);
          }
        }
      }
    }

    if (event.type === "system" && event.subtype === "task_notification") {
      this.running.delete(String(event.task_id));
    }

    if (event.type === "result") {
      this.finals.push(typeof event.result === "string" ? event.result : "");

      if (event.is_error) {
        this.apiError = String(event.result ?? JSON.stringify(event.errors ?? event.subtype)).slice(
          0,
          300
        );
      }

      if (event.subtype === "error_max_turns") {
        this.apiError = "ran out of turns";
      }

      this.cost = Number(event.total_cost_usd ?? 0);
      this.turn += 1;
    }
  }

  /** Calls to a tool, by exact name (`Bash`, `t3:delegate_task`) or pattern. */
  tool(name: RegExp | string) {
    return this.calls.filter((call) =>
      typeof name === "string" ? call.name === name : name.test(call.name)
    );
  }

  /** Everything the user was shown, per turn: closing messages, and what `send_to_user` showed. */
  get shown() {
    return this.finals.map((text, turn) =>
      [
        ...this.tool("t3:send_to_user")
          .filter((call) => call.turn === turn)
          .map((call) => String(call.input.message)),
        text
      ].join("\n\n")
    );
  }

  get final() {
    return this.finals.at(-1) ?? this.texts.at(-1)?.text ?? "";
  }

  get said() {
    return this.texts.map((one) => one.text).join("\n");
  }
}
