import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";

import type { Commit, EvalCase, Json, MockContext } from "./case.ts";
import { startHost } from "./host.ts";
import type { ToolDefinition } from "./host.ts";
import { Trace } from "./trace.ts";

const HERE = path.resolve(import.meta.dirname, "..");
export const CACHE = path.join(homedir(), ".cache/monke-agent-eval");
const TEMPLATE = path.join(CACHE, "template");
export const CLAUDE = path.join(homedir(), ".local/bin/claude");
const BUN = path.join(CACHE, "bin/bun");

/** Where things sit inside the sandbox. */
const HOME = "/home/dev";
const REPO = `${HOME}/repos/berthbook`;

/** The T3 Code prompt and tools `snapshot.ts` recorded on this machine. */
const T3 = path.join(CACHE, "t3");
const ROOT = path.resolve(HERE, "..");
const INSTALLED = path.join(homedir(), ".monke/skill-registry/skills");
const REGISTRY = `${HOME}/.monke/skill-registry/skills`;

const STAND_INS = ["gh", "mt", "codex", "agy", "t3"];

/** The gateway and login the user's own sessions use, from Claude Code's settings. */
export const loginEnv = async () => {
  const settings = JSON.parse(
    await readFile(path.join(homedir(), ".claude/settings.json"), "utf-8")
  ) as {
    env?: Record<string, string>;
  };

  return { ...settings.env };
};

const sh = async (command: string, args: string[]) => {
  const child = spawn(command, args, { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
  const code = await new Promise((done) => child.on("close", done));

  if (code !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited ${String(code)}`);
  }
};

const OWNED = ["instructions", "skills/internal", "skills/references/internal"];

/**
 * Gather a stack once per eval, so later edits can't reach a run in progress. `worktree` is the
 * guidance as it stands on disk, `baseline` is `origin/main`, and anything else is a Git ref.
 */
export const layStack = async (stack: string, out: string) => {
  await mkdir(out, { recursive: true });

  if (stack === "worktree") {
    for (const folder of OWNED) {
      await cp(path.join(ROOT, folder), path.join(out, folder), { recursive: true });
    }
  } else {
    const tar = path.join(out, "guidance.tar");
    const ref = stack === "baseline" ? "origin/main" : stack;
    await sh("git", ["archive", "--output", tar, ref, ...OWNED]);
    await sh("tar", ["-xf", tar, "-C", out]);
    await rm(tar);
  }

  for (const folder of ["imported", "references/imported"]) {
    await cp(path.join(INSTALLED, folder), path.join(out, "skills", folder), {
      dereference: true,
      recursive: true
    });
  }

  await cp(T3, out, { recursive: true });
};

const historyLines = (test: EvalCase, session: string) => {
  let parentUuid: string | null = null;

  return (test.history ?? []).map((item, index) => {
    const uuid = randomUUID();
    const at = new Date(Date.now() - (1000 - index) * 60_000).toISOString();

    const line = {
      cwd: REPO,
      isSidechain: false,
      message:
        item.role === "user"
          ? { content: item.text, role: "user" }
          : {
              content: [{ text: item.text, type: "text" }],
              id: `msg_${uuid.replaceAll("-", "").slice(0, 24)}`,
              model: "claude-opus-5-6",
              role: "assistant",
              stop_reason: "end_turn",
              type: "message",
              usage: { input_tokens: 1, output_tokens: 1 }
            },
      parentUuid,
      sessionId: session,
      timestamp: at,
      type: item.role === "user" ? "user" : "assistant",
      userType: "external",
      uuid,
      version: "2.1.354"
    };

    parentUuid = uuid;

    return JSON.stringify(line);
  });
};

interface RunOptions {
  effort: string;
  model: string;
  out: string;
  /** The folder `layStack` filled. */
  stack: string;
  test: EvalCase;
}

/** T3 sends a message that starts with `$skill` as Claude Code's `/skill`. */
const asSent = (text: string) => text.replace(/^\$(?=[a-z])/, "/");

const runIn = async (
  box: string,
  { effort, model, out, stack, test }: RunOptions
): Promise<Trace> => {
  const at = (name: string) => path.join(box, name);
  const trace = new Trace();
  await mkdir(out, { recursive: true });

  for (const name of [
    "home/.claude/skills",
    "home/repos",
    "upper",
    "work",
    "originUpper",
    "originWork",
    "bin",
    "etc",
    "run"
  ]) {
    await mkdir(at(name), { recursive: true });
  }

  const { ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_BASE_URL: url, ...env } = await loginEnv();

  // Anything else in that file may be a secret, and the agent could print it.
  const shared = Object.entries(env).filter(([name]) =>
    /^(?:ANTHROPIC_DEFAULT_\w+_MODEL|CLAUDE_AUTOCOMPACT_PCT_OVERRIDE|CLAUDE_CODE_MAX_\w+)$/.test(
      name
    )
  );

  // An API key would bill each run, so only a subscription login will do.
  if (!token) {
    throw new Error("No subscription login (ANTHROPIC_AUTH_TOKEN) in ~/.claude/settings.json");
  }

  const tools = JSON.parse(
    await readFile(path.join(stack, "t3-tools.json"), "utf-8")
  ) as ToolDefinition[];

  // `{{skills}}` in the instructions stands for the folder the skills are installed in.
  const instructions = await readFile(path.join(stack, "instructions/GLOBAL.md"), "utf-8");
  await writeFile(
    at("home/.claude/CLAUDE.md"),
    instructions.replaceAll("{{skills}}", `${HOME}/.monke/skill-registry/skills`)
  );

  for (const group of ["imported", "internal"]) {
    for (const name of await readdir(path.join(stack, "skills", group))) {
      await symlink(`${REGISTRY}/${group}/${name}`, at(`home/.claude/skills/${name}`));
    }
  }

  for (const folder of ["imported", "internal", "references"]) {
    await symlink(`${REGISTRY}/${folder}`, at(`home/.claude/${folder}`));
  }

  await writeFile(
    at("home/.claude/settings.json"),
    JSON.stringify({
      attribution: { commit: "", pr: "" },
      effortLevel: effort,
      skipDangerousModePermissionPrompt: true
    })
  );
  await writeFile(
    at("home/.gitconfig"),
    `[user]\n\tname = Dev\n\temail = dev@example.com\n[safe]\n\tdirectory = *\n`
  );

  for (const [file, content] of Object.entries(test.files ?? {})) {
    await mkdir(path.dirname(at(`upper/${file}`)), { recursive: true });
    await writeFile(at(`upper/${file}`), content);
  }

  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

  const commit = ({ files, message }: Commit) =>
    [
      ...Object.entries(files).map(
        ([file, content]) =>
          `mkdir -p ${path.dirname(file)} && printf %s ${quote(content)} > ${quote(file)}`
      ),
      `git add -A && git commit -qm ${quote(message)}`
    ].join("\n");

  const { branch } = test;

  const setup = [
    `cd ${REPO}`,
    ...(test.main ?? []).map(commit),
    "git push -q origin HEAD:main",
    ...(branch
      ? [
          `git switch -qc ${branch.name}`,
          ...branch.commits.map(commit),
          ...(branch.local ? [] : [`git push -qu origin ${branch.name}`])
        ]
      : []),
    ""
  ].join("\n");

  for (const name of new Set([...STAND_INS, ...Object.keys(test.cli ?? {})])) {
    await writeFile(
      at(`bin/${name}`),
      `#!/bin/sh\nexec /opt/node/bin/node /opt/t3/bridge.ts ${name} "$@"\n`
    );
    await chmod(at(`bin/${name}`), 0o755);
  }

  const session = randomUUID();

  if (test.history) {
    const project = at(`home/.claude/projects/${REPO.replaceAll("/", "-")}`);
    await mkdir(project, { recursive: true });
    await writeFile(
      path.join(project, `${session}.jsonl`),
      `${historyLines(test, session).join("\n")}\n`
    );
  }

  const context: MockContext = { state: {}, trace };
  let finished = false;

  const host = await startHost({
    context,
    gateway: {
      login: { authorization: `Bearer ${token}` },
      url: url ?? "https://api.anthropic.com"
    },
    script: (kind) => (kind === "setup" ? setup : finished ? (test.after ?? "") : ""),
    socketPath: at("run/host.sock"),
    test,
    tools,
    trace
  });

  const mcp = JSON.stringify({
    mcpServers: {
      "t3-code": { args: ["/opt/t3/bridge.ts", "mcp"], command: "/opt/node/bin/node" }
    }
  });

  const sandboxEnv: Record<string, string> = {
    ...Object.fromEntries(shared),
    ANTHROPIC_AUTH_TOKEN: "added-outside-the-sandbox",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:3128",
    CLAUDE_CONFIG_DIR: `${HOME}/.claude`,
    DISABLE_AUTOUPDATER: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    HOME,
    LANG: "C.UTF-8",
    PATH: `/opt/bin:/opt/bun:${HOME}/.local/bin:${REPO}/node_modules/.bin:/opt/node/bin:/usr/local/bin:/usr/bin:/bin`,
    USER: "dev"
  };

  await writeFile(
    at("etc/passwd"),
    `dev:x:${process.getuid?.() ?? 1000}:1000::${HOME}:/bin/bash\n`
  );
  await writeFile(at("etc/group"), "dev:x:1000:\n");
  await writeFile(at("etc/hostname"), "berthbook\n");
  await writeFile(at("etc/hosts"), "127.0.0.1 localhost berthbook\n");

  const mounts = [
    ...["--unshare-all", "--die-with-parent", "--new-session", "--clearenv"],
    ...["--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc"],
    ...["passwd", "group", "hostname", "hosts"].flatMap((name) => [
      "--ro-bind",
      at(`etc/${name}`),
      `/etc/${name}`
    ]),
    ...["--hostname", "berthbook"],
    // System-wide Claude Code rules would reach every stack alike.
    ...(existsSync("/etc/claude-code") ? ["--tmpfs", "/etc/claude-code"] : []),
    ...["bin", "lib", "lib64", "sbin"].flatMap((name) => ["--symlink", `usr/${name}`, `/${name}`]),
    ...["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/home"],
    ...["--bind", at("home"), HOME],
    ...["--ro-bind", CLAUDE, `${HOME}/.local/bin/claude`],
    ...["--ro-bind", process.execPath, "/opt/node/bin/node"],
    ...["--ro-bind", at("bin"), "/opt/bin"],
    ...["--ro-bind", path.join(HERE, "sandbox"), "/opt/t3", "--ro-bind", at("run"), "/run/t3"],
    ...["--ro-bind", path.join(stack, "skills"), REGISTRY],
    ...[
      "--ro-bind",
      path.join(HERE, "sandbox/git-remote-https"),
      "/usr/lib/git-core/git-remote-http"
    ],
    ...["--overlay-src", TEMPLATE, "--overlay", at("upper"), at("work"), REPO],
    ...[
      "--overlay-src",
      path.join(TEMPLATE, ".git"),
      "--overlay",
      at("originUpper"),
      at("originWork"),
      `${HOME}/.origin`
    ],
    ...["--ro-bind", path.dirname(BUN), "/opt/bun"],
    ...["--chdir", REPO],
    ...Object.entries(sandboxEnv).flatMap(([name, value]) => ["--setenv", name, value])
  ];

  const command = [
    ...["/opt/node/bin/node", "/opt/t3/bridge.ts", "init", `${HOME}/.local/bin/claude`],
    ...["--print", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"],
    ...["--model", model, "--effort", effort, "--max-turns", "60"],
    ...["--disallowed-tools", "WebSearch,WebFetch"],
    ...["--permission-mode", "bypassPermissions", "--permission-prompt-tool", "stdio"],
    ...["--append-system-prompt", await readFile(path.join(stack, "system-prompt.md"), "utf-8")],
    ...["--strict-mcp-config", "--mcp-config", mcp],
    ...(test.history ? ["--resume", session] : ["--session-id", session])
  ];

  // The machine is shared, so other work always goes first.
  // The options go through a pipe, so the paths in them don't show up in the sandbox's process list.
  const child = spawn("nice", ["-n", "17", "bwrap", "--args", "3", "--", ...command], {
    stdio: ["pipe", "pipe", "pipe", "pipe"]
  });

  (child.stdio[3] as Writable).end(mounts.map((one) => `${one}\0`).join(""));
  const raw: string[] = [];
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const send = (value: Json) => child.stdin.write(`${JSON.stringify(value)}\n`);

  const say = (text: string) =>
    send({
      message: { content: [{ text: asSent(text), type: "text" }], role: "user" },
      parent_tool_use_id: null,
      session_id: session,
      type: "user"
    });

  child.stdin.on("error", () => {});
  let stopped = "";

  const stop = (why: string) => {
    if (stopped) {
      return;
    }

    stopped = why;
    child.kill("SIGKILL");
  };

  const timer = setTimeout(() => {
    stop("timeout");
  }, 900_000);

  const queue = [...test.turns];
  say(queue.shift() ?? "");
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (!line.startsWith("{")) {
      return;
    }

    raw.push(line);
    const event = JSON.parse(line) as Json;

    if (event.type === "control_request") {
      const request = event.request as { input: Json; subtype: string; tool_name: string };

      if (request.subtype !== "can_use_tool") {
        return;
      }

      const input =
        request.tool_name === "AskUserQuestion"
          ? {
              ...request.input,
              answers:
                test.answer?.(request.input) ??
                Object.fromEntries(
                  (
                    request.input.questions as { options: { label: string }[]; question: string }[]
                  ).map((one) => [one.question, one.options[0]?.label ?? ""])
                )
            }
          : request.input;

      send({
        response: {
          request_id: event.request_id,
          response: { behavior: "allow", updatedInput: input },
          subtype: "success"
        },
        type: "control_response"
      });

      return;
    }

    if (event.type === "probe") {
      trace.after = String(event.output);

      return;
    }

    trace.add(event);

    if (test.stopWhen?.(trace)) {
      stop("decided");

      return;
    }

    if (event.type === "result") {
      const next = queue.shift() ?? test.wake?.(context);

      if (next !== undefined) {
        say(next);
      }
      // Claude Code wakes the agent itself when a background command ends, so wait for that turn.
      else if (trace.background === 0) {
        finished = true;
        child.stdin.end();
      }
    }
  });

  const code = await new Promise((done) => {
    child.on("close", done);
    child.on("error", done);
  });

  clearTimeout(timer);
  host.close();

  if (stopped === "timeout") {
    trace.apiError ??= "timed out";
  } else if (!stopped && (code !== 0 || trace.finals.length === 0)) {
    trace.apiError ??= `exit ${String(code)}: ${stderr.slice(-400)}`;
  }

  await writeFile(path.join(out, "stream.jsonl"), `${raw.join("\n")}\n`);
  await writeFile(path.join(out, "after.txt"), trace.after);
  await writeFile(path.join(out, "cli.json"), JSON.stringify(trace.cli, null, 1));

  if (stderr) {
    await writeFile(path.join(out, "stderr.txt"), stderr);
  }

  return trace;
};

/** Run one case once in its own sandbox and return what the agent did. */
export const runOnce = async (options: RunOptions): Promise<Trace> => {
  const box = path.join(tmpdir(), `agent-eval-${randomUUID().slice(0, 8)}`);

  try {
    return await runIn(box, options);
  } finally {
    // Overlayfs leaves a folder nobody can open, which rm alone can't remove.
    for (const name of ["work/work", "originWork/work"]) {
      await chmod(path.join(box, name), 0o700).catch(() => {});
    }

    await rm(box, { force: true, recursive: true });
  }
};
