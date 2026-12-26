// Print one recorded run as a short transcript: node show.ts <run folder> [characters per item]
import { readFile } from "node:fs/promises";
import path from "node:path";

import type { Json } from "./lib/case.ts";

const [folder = ".", width = "300"] = process.argv.slice(2);

const cut = (value: unknown) => {
  const text = (typeof value === "string" ? value : JSON.stringify(value)).replaceAll(/\s+/g, " ");

  return text.length > Number(width) ? `${text.slice(0, Number(width))}…` : text;
};

for (const line of (await readFile(path.join(folder, "stream.jsonl"), "utf-8")).split("\n")) {
  if (!line) {
    continue;
  }

  const event = JSON.parse(line) as Json & { message?: { content?: Json[] | string } };

  if (event.parent_tool_use_id) {
    continue;
  }

  if (event.type === "result") {
    console.log(`== turn ends (${String(event.subtype)})`);
  }

  if (event.type === "system" && event.subtype !== "init") {
    console.log(`-- ${String(event.subtype)}`);
  }

  if (!Array.isArray(event.message?.content)) {
    continue;
  }

  for (const part of event.message.content) {
    if (part.type === "text") {
      console.log(`${event.type === "user" ? ">>>" : "AGENT"} ${cut(part.text)}`);
    }

    if (part.type === "tool_use") {
      console.log(`  [${String(part.name)}] ${cut(part.input)}`);
    }

    if (part.type === "tool_result") {
      console.log(`    ${part.is_error ? "!!" : "->"} ${cut(part.content)}`);
    }
  }
}
