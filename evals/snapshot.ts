// Record T3 Code's system prompt and tool definitions, as Claude Code last saw them on this machine.
// They belong to T3 Code, so they stay in the cache and out of this repository.
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { Json } from "./lib/case.ts";

const OUT = path.join(homedir(), ".cache/monke-agent-eval/t3");
const TRANSCRIPTS = path.join(homedir(), ".claude/projects");
const PREFIX = "mcp__t3-code__";

/** T3 always sends these; Claude Code loads the rest through ToolSearch. */
const ALWAYS = new Set(["request_secret", "send_to_user", "t3_background_wait"]);

const transcripts = async () => {
  const files: { at: number; file: string }[] = [];

  for (const project of await readdir(TRANSCRIPTS)) {
    const folder = path.join(TRANSCRIPTS, project);

    if (!(await stat(folder)).isDirectory()) {
      continue;
    }

    for (const name of await readdir(folder)) {
      if (name.endsWith(".jsonl")) {
        const file = path.join(folder, name);
        files.push({ at: (await stat(file)).mtimeMs, file });
      }
    }
  }

  return files.toSorted((a, b) => a.at - b.at).map((one) => one.file);
};

interface Recorded {
  description: string;
  input_schema: Json;
  name: string;
}

const tools = new Map<string, Recorded>();
let prompt = "";

for (const file of await transcripts()) {
  for (const line of (await readFile(file, "utf-8")).split("\n")) {
    if (!line.includes(PREFIX) && !line.includes("<runtime_info>")) {
      continue;
    }

    if (!/"(?:deferred_tools_record|api-request-shape)"/.test(line)) {
      continue;
    }

    const record = JSON.parse(line) as {
      attachment?: { entries?: Recorded[] };
      shape?: { system: { text: string }[]; tools: Recorded[] };
    };

    for (const tool of [...(record.attachment?.entries ?? []), ...(record.shape?.tools ?? [])]) {
      if (tool.name.startsWith(PREFIX)) {
        tools.set(tool.name.slice(PREFIX.length), tool);
      }
    }

    const text = record.shape?.system.at(-1)?.text ?? "";

    // Some threads get a block naming their own folders, which mean nothing in the sandbox.
    if (text.includes("<runtime_info>") && !text.includes(homedir())) {
      prompt = text.slice(text.indexOf("<runtime_info>"));
    }
  }
}

if (!prompt || tools.size === 0) {
  throw new Error("No recorded T3 prompt or tools in ~/.claude/projects");
}

await mkdir(OUT, { recursive: true });

await writeFile(path.join(OUT, "system-prompt.md"), prompt);

await writeFile(
  path.join(OUT, "t3-tools.json"),
  JSON.stringify(
    [...tools].map(([name, { description, input_schema }]) => ({
      name,
      ...(ALWAYS.has(name) ? { alwaysLoad: true } : {}),
      description,
      input_schema
    })),
    null,
    2
  )
);

console.log(`${tools.size} T3 tools, ${prompt.length} characters of T3 prompt`);
