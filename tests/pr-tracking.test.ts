import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { describe, expect, it } from "vite-plus/test";

import { runCliAsync } from "../src/index.ts";
import { createRepo, git, makeTempDir, write, writeExecutable } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

const prUrl = (number: number) => `https://github.com/o/r/pull/${number}`;

interface Sandbox {
  bin: string;
  home: string;
  launchctl: () => string[][];
  media: string;
  monkeHome: string;
  skill: string;
  source: string;
  systemctl: () => string[][];
  worktree: string;
}

function createSandbox(): Sandbox {
  const root = makeTempDir("pr-tracking");
  const source = createRepo(path.join(root, "source"), { "README.md": "Source.\n" });
  const worktree = path.join(root, "worktree");
  git(source, ["worktree", "add", "-b", "feature/x", worktree]);
  const media = path.join(root, "media");
  write(media, ".keep", "");
  const monkeHome = path.join(root, "monke");
  const skill = path.join(monkeHome, "skill-registry/skills/internal/post-merge/SKILL.md");
  writeExecutable(skill, "Post-merge.\n");

  const sandbox: Sandbox = {
    bin: path.join(root, "bin"),
    home: path.join(root, "home"),
    launchctl: () => [],
    media: realpathSync.native(media),
    monkeHome,
    skill,
    source: realpathSync.native(source),
    systemctl: () => [],
    worktree: realpathSync.native(worktree)
  };

  // Fake schedulers keep tracking from loading a real launchd or systemd job.
  sandbox.launchctl = installRecordingCommand(sandbox, "launchctl");
  sandbox.systemctl = installRecordingCommand(sandbox, "systemctl");
  installRecordingCommand(sandbox, "mt");

  return sandbox;
}

function prsRuntime(
  sandbox: Sandbox,
  platform: NodeJS.Platform,
  onStdout: (text: string) => void,
  cwd: string = sandbox.source
) {
  return createTestRuntime({
    cwd,
    env: {
      HOME: sandbox.home,
      MONKE_HOME: sandbox.monkeHome,
      PATH: `${sandbox.bin}${path.delimiter}${process.env.PATH ?? ""}`,
      // The runtime inherits the process environment, so pin systemd's user directory too.
      XDG_CONFIG_HOME: path.join(sandbox.home, ".config")
    },
    onStdout,
    platform
  });
}

async function mt(
  sandbox: Sandbox,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  onStdout?: (text: string) => void,
  cwd: string = sandbox.source
): Promise<string> {
  let stdout = "";

  const runtime = prsRuntime(
    sandbox,
    platform,
    (text) => {
      stdout += text;
      onStdout?.(text);
    },
    cwd
  );

  await runCliAsync(args, runtime);

  return stdout;
}

function installRecordingCommand(sandbox: Sandbox, name: string, body = "exit 0") {
  const log = path.join(sandbox.bin, `${name}.log`);
  writeExecutable(
    path.join(sandbox.bin, name),
    `#!/bin/sh\nfor arg in "$@"; do printf '%s\\0' "$arg" >> '${log}'; done\nprintf '__MT_CALL_END__\\0' >> '${log}'\n${body}\n`
  );

  return () => {
    if (!existsSync(log)) {
      return [];
    }

    const calls: string[][] = [];
    let current: string[] = [];

    for (const token of readFileSync(log, "utf-8").split("\0").slice(0, -1)) {
      if (token === "__MT_CALL_END__") {
        calls.push(current);
        current = [];
      } else {
        current.push(token);
      }
    }

    return calls;
  };
}

function parseThreadStart(call: string[] | undefined) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    args: call ?? [],
    options: {
      model: { type: "string" },
      option: { multiple: true, type: "string" },
      provider: { type: "string" },
      title: { type: "string" }
    }
  });

  return { positionals, values: { ...values } };
}

function installFakeGh(sandbox: Sandbox, states: Record<number, string>) {
  const cases = Object.entries(states)
    .map(([number, state]) => `  ${prUrl(Number(number))}) printf '{"state":"${state}"}\\n' ;;`)
    .join("\n");

  installRecordingCommand(
    sandbox,
    "gh",
    `case "$3" in\n${cases}\n  *) echo "cannot read $3" >&2; exit 1 ;;\nesac`
  );
}

async function track(sandbox: Sandbox, number: number, platform?: NodeJS.Platform) {
  await mt(
    sandbox,
    ["prs", "track", prUrl(number), "--thread", `thread-${number}`, "--checkout", sandbox.worktree],
    platform
  );
}

describe("mt prs", () => {
  it("keeps gh in the invocation directory, binds Git to the PR checkout, and registers tracking", async () => {
    const sandbox = createSandbox();

    write(sandbox.source, "body.md", "Body from invocation directory.\n");
    write(sandbox.source, "screen shot.png", "Attachment from invocation directory.\n");
    write(sandbox.worktree, "screen shot.png", "Wrong checkout.\n");

    const ghCalls = installRecordingCommand(
      sandbox,
      "gh",
      `set -eu
cat "$8" > '${sandbox.bin}/body-read'
cat "\${10}" > '${sandbox.bin}/attachment-read'
test "$PWD" = '${sandbox.source}' || exit 1
test "$(git rev-parse --show-toplevel)" = '${sandbox.worktree}' || exit 1
test "$(git rev-parse --abbrev-ref HEAD)" = 'feature/x' || exit 1
printf '${prUrl(661)}\\n'`
    );

    const args = [
      "--base",
      "main",
      "--title",
      "One rule",
      "--body-file",
      "body.md",
      "--attach",
      "screen shot.png"
    ];

    await expect(
      mt(sandbox, [
        "prs",
        "create",
        "--thread",
        "thread-661",
        "--checkout",
        sandbox.worktree,
        "--",
        ...args
      ])
    ).resolves.toBe(`Tracking ${prUrl(661)}\n`);
    expect(readFileSync(path.join(sandbox.bin, "body-read"), "utf-8")).toBe(
      "Body from invocation directory.\n"
    );
    expect(readFileSync(path.join(sandbox.bin, "attachment-read"), "utf-8")).toBe(
      "Attachment from invocation directory.\n"
    );
    expect(ghCalls()).toStrictEqual([["pr", "create", ...args]]);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe(
      `${prUrl(661)}\tthread thread-661\tcheckout ${sandbox.worktree}\n`
    );
    expect([...sandbox.launchctl(), ...sandbox.systemctl()].length).toBeGreaterThan(0);
  });

  it.each(["body", "body-file", "stdin"] as const)(
    "resolves inline Markdown image references and --attach to the same non-repo media file via %s",
    async (mode) => {
      const sandbox = createSandbox();
      const bodyText = "First paragraph.\n\n![Before](./screen%20shot.png)\n\nSecond paragraph.\n";

      write(sandbox.media, "screen shot.png", "Caller media.\n");
      write(sandbox.media, "body.md", bodyText);
      write(sandbox.worktree, "screen shot.png", "Wrong checkout.\n");

      const bodyArg =
        mode === "body"
          ? ["--body", bodyText]
          : mode === "body-file"
            ? ["-F", "body.md"]
            : ["-F", "-"];

      const args = ["--attach", "screen shot.png#Fallback", ...bodyArg];
      const resultFile = path.join(sandbox.bin, `matched-${mode}`);

      // Mirror gh's filepath.Abs matching of --attach and Markdown destinations against gh's cwd.
      const ghCalls = installRecordingCommand(
        sandbox,
        "gh",
        `set -eu
test "$PWD" = '${sandbox.media}' || exit 1
test "$(git rev-parse --show-toplevel)" = '${sandbox.worktree}' || exit 1
test "$(git rev-parse --abbrev-ref HEAD)" = 'feature/x' || exit 1
'${process.execPath}' -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const args = process.argv.slice(1);
  const attach = args[args.indexOf("--attach") + 1].split("#")[0];
  let body;
  if (args.includes("--body")) {
    body = args[args.indexOf("--body") + 1];
  } else {
    const file = args[args.indexOf("-F") + 1];
    body = file === "-" ? fs.readFileSync(0, "utf-8") : fs.readFileSync(file, "utf-8");
  }
  const match = /!\\[Before\\]\\(([^)]+)\\)/.exec(body);
  if (!match) process.exit(2);
  const refPath = path.resolve(decodeURIComponent(match[1]));
  const attachPath = path.resolve(attach);
  if (refPath !== attachPath) process.exit(3);
  fs.writeFileSync(${JSON.stringify(resultFile)}, fs.readFileSync(refPath, "utf-8"));
' -- "$@"
printf '${prUrl(661)}\\n'`
      );

      let exitCode = 0;
      let stdout: string;
      let stderr = "";

      if (mode === "stdin") {
        const child = Bun.spawn(
          [
            process.execPath,
            path.resolve(import.meta.dirname, "../src/index.ts"),
            "prs",
            "create",
            "--thread",
            "thread-661",
            "--checkout",
            sandbox.worktree,
            "--",
            ...args
          ],
          {
            cwd: sandbox.media,
            env: {
              ...process.env,
              HOME: sandbox.home,
              MONKE_HOME: sandbox.monkeHome,
              PATH: `${sandbox.bin}${path.delimiter}${process.env.PATH ?? ""}`,
              XDG_CONFIG_HOME: path.join(sandbox.home, ".config")
            },
            stderr: "pipe",
            stdin: new TextEncoder().encode(bodyText),
            stdout: "pipe"
          }
        );

        [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text()
        ]);
      } else {
        stdout = await mt(
          sandbox,
          [
            "prs",
            "create",
            "--thread",
            "thread-661",
            "--checkout",
            sandbox.worktree,
            "--",
            ...args
          ],
          process.platform,
          undefined,
          sandbox.media
        );
      }

      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      expect(stdout).toBe(`Tracking ${prUrl(661)}\n`);
      expect(readFileSync(resultFile, "utf-8")).toBe("Caller media.\n");
      expect(ghCalls()).toStrictEqual([["pr", "create", ...args]]);
    }
  );

  it("ignores leaked parent GIT_DIR and GIT_WORK_TREE when binding gh to --checkout", async () => {
    const sandbox = createSandbox();

    const ghCalls = installRecordingCommand(
      sandbox,
      "gh",
      `set -eu
test "$PWD" = '${sandbox.media}' || exit 1
test "$(git rev-parse --show-toplevel)" = '${sandbox.worktree}' || exit 1
test "$(git rev-parse --abbrev-ref HEAD)" = 'feature/x' || exit 1
printf '${prUrl(661)}\\n'`
    );

    const runtime = createTestRuntime({
      cwd: sandbox.media,
      env: {
        GIT_DIR: path.join(sandbox.source, ".git"),
        GIT_WORK_TREE: sandbox.source,
        HOME: sandbox.home,
        MONKE_HOME: sandbox.monkeHome,
        PATH: `${sandbox.bin}${path.delimiter}${process.env.PATH ?? ""}`,
        XDG_CONFIG_HOME: path.join(sandbox.home, ".config")
      }
    });

    await runCliAsync(
      [
        "prs",
        "create",
        "--thread",
        "thread-661",
        "--checkout",
        sandbox.worktree,
        "--",
        "--title",
        "From hook",
        "--body",
        "Body"
      ],
      runtime
    );

    expect(ghCalls()).toStrictEqual([["pr", "create", "--title", "From hook", "--body", "Body"]]);
  });

  it.each([["--template", "feature.md"], ["--template=feature.md"], ["-Tfeature.md"]])(
    "preserves template selectors with %s",
    async (...args) => {
      const sandbox = createSandbox();
      const ghCalls = installRecordingCommand(sandbox, "gh", `printf '${prUrl(661)}\\n'`);

      await mt(sandbox, [
        "prs",
        "create",
        "--thread",
        "thread-661",
        "--checkout",
        sandbox.worktree,
        "--",
        ...args
      ]);
      expect(ghCalls()).toStrictEqual([["pr", "create", ...args]]);
    }
  );

  const stdinBody = "Body from stdin.\nSecond line.\n";

  it.each([
    { args: ["--body-file", "-"], expectedStdin: stdinBody },
    { args: ["-F", "-"], expectedStdin: stdinBody },
    { args: ["--body-file=-"], expectedStdin: stdinBody },
    { args: ["-F-"], expectedStdin: stdinBody },
    { args: ["-dF-"], expectedStdin: stdinBody },
    { args: ["--title", "--body-file=-"], expectedStdin: "" },
    {
      args: [
        "--title",
        "--body-file",
        "--body",
        "--attach=literal.png",
        "--",
        "--body-file",
        "literal.md",
        "-F-"
      ],
      expectedStdin: ""
    }
  ])("forwards $args to gh with stdin only when requested", async ({ args, expectedStdin }) => {
    const sandbox = createSandbox();

    const ghCalls = installRecordingCommand(
      sandbox,
      "gh",
      `set -eu\ncat > '${sandbox.bin}/stdin-read'\nprintf '${prUrl(661)}\\n'`
    );

    const child = Bun.spawn(
      [
        process.execPath,
        path.resolve(import.meta.dirname, "../src/index.ts"),
        "prs",
        "create",
        "--thread",
        "thread-661",
        "--checkout",
        sandbox.worktree,
        "--",
        ...args
      ],
      {
        cwd: sandbox.source,
        env: {
          ...process.env,
          HOME: sandbox.home,
          MONKE_HOME: sandbox.monkeHome,
          PATH: `${sandbox.bin}${path.delimiter}${process.env.PATH ?? ""}`,
          XDG_CONFIG_HOME: path.join(sandbox.home, ".config")
        },
        stderr: "pipe",
        stdin: new TextEncoder().encode(stdinBody),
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
    expect(stdout).toBe(`Tracking ${prUrl(661)}\n`);
    expect(readFileSync(path.join(sandbox.bin, "stdin-read"), "utf-8")).toBe(expectedStdin);
    expect(ghCalls()).toStrictEqual([["pr", "create", ...args]]);
  });

  it("rejects publishing when GitHub created the PR but poll scheduling fails", async () => {
    const sandbox = createSandbox();
    const ghCalls = installRecordingCommand(sandbox, "gh", `printf '${prUrl(661)}\\n'`);
    installRecordingCommand(sandbox, "launchctl", '[ "$1" = "bootstrap" ] && exit 1\nexit 0');
    let stdout = "";

    await expect(
      mt(
        sandbox,
        [
          "prs",
          "create",
          "--thread",
          "thread-661",
          "--checkout",
          sandbox.worktree,
          "--",
          "--title",
          "One rule",
          "--body",
          "Description"
        ],
        "darwin",
        (text) => {
          stdout += text;
        }
      )
    ).rejects.toThrow(
      `Created ${prUrl(661)}, but post-merge tracking is incomplete: Command failed: launchctl bootstrap`
    );
    expect(stdout).toBe("");
    expect(ghCalls()).toHaveLength(1);

    const plist = path.join(
      sandbox.home,
      "Library/LaunchAgents/com.monke-together-strong.mt-prs-poll.plist"
    );

    expect(existsSync(plist)).toBeFalsy();
    // Retain the registration so `track` can retry scheduling without creating another PR.
    await expect(mt(sandbox, ["prs", "list"])).resolves.toContain(prUrl(661));
    installRecordingCommand(sandbox, "launchctl");
    await track(sandbox, 661, "darwin");
    expect(sandbox.launchctl().filter(([command]) => command === "bootstrap")).toHaveLength(2);
    expect(existsSync(plist)).toBeTruthy();
    expect(ghCalls()).toHaveLength(1);
  });

  it("leaves no registration when GitHub creation fails", async () => {
    const sandbox = createSandbox();
    installRecordingCommand(sandbox, "gh", 'echo "creation failed" >&2\nexit 1');

    await expect(
      mt(sandbox, [
        "prs",
        "create",
        "--thread",
        "thread-661",
        "--checkout",
        sandbox.worktree,
        "--",
        "--title",
        "One rule",
        "--body",
        "Description"
      ])
    ).rejects.toThrow("creation failed");
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe("");
    expect([...sandbox.launchctl(), ...sandbox.systemctl()]).toStrictEqual([]);
  });

  it("tracks a PR whose URL gh pr create prints before exiting with an error", async () => {
    const sandbox = createSandbox();
    installRecordingCommand(
      sandbox,
      "gh",
      `printf '${prUrl(661)}\\n'\necho "pull request update failed" >&2\nexit 1`
    );

    await expect(
      mt(
        sandbox,
        [
          "prs",
          "create",
          "--thread",
          "thread-661",
          "--checkout",
          sandbox.worktree,
          "--",
          "--title",
          "One rule"
        ],
        "darwin"
      )
    ).rejects.toThrow(
      `Created and tracked ${prUrl(661)}, but gh pr create failed: pull request update failed`
    );
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe(
      `${prUrl(661)}\tthread thread-661\tcheckout ${sandbox.worktree}\n`
    );
    expect(sandbox.launchctl().some(([command]) => command === "bootstrap")).toBeTruthy();
  });

  it("tracks a PR with its thread and checkout until it is untracked", async () => {
    const sandbox = createSandbox();
    await track(sandbox, 7);

    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe(
      `${prUrl(7)}\tthread thread-7\tcheckout ${sandbox.worktree}\n`
    );
    await expect(mt(sandbox, ["prs", "untrack", prUrl(7)])).resolves.toBe(
      `Untracked ${prUrl(7)} (thread thread-7, checkout ${sandbox.worktree})\n`
    );
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe("");
  });

  it("sends externally merged PRs to their thread and drops closed ones", async () => {
    const sandbox = createSandbox();
    installFakeGh(sandbox, { 1: "OPEN", 2: "CLOSED", 3: "MERGED" });
    const t3Calls = installRecordingCommand(sandbox, "t3");
    await Promise.all([1, 2, 3].map((number) => track(sandbox, number)));

    await expect(mt(sandbox, ["prs", "poll"])).resolves.toBe(
      `Sent post-merge for ${prUrl(3)} to thread thread-3\n`
    );
    expect(t3Calls()).toStrictEqual([
      [
        "thread",
        "send",
        "thread-3",
        `${prUrl(3)} was merged outside this thread. Follow ${sandbox.skill} for it. Its checkout was ${sandbox.worktree}.`
      ]
    ]);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe(
      `${prUrl(1)}\tthread thread-1\tcheckout ${sandbox.worktree}\n`
    );
  });

  it("starts a thread in the source checkout when the PR's thread rejects the message", async () => {
    const sandbox = createSandbox();
    installFakeGh(sandbox, { 3: "MERGED" });
    const t3Calls = installRecordingCommand(sandbox, "t3", '[ "$2" = "send" ] && exit 1\nexit 0');
    await track(sandbox, 3);

    await expect(mt(sandbox, ["prs", "poll"])).resolves.toBe(
      `Started a thread for post-merge of ${prUrl(3)}\n`
    );
    const calls = t3Calls();
    expect(calls.map((call) => call.slice(0, 2))).toStrictEqual([
      ["thread", "send"],
      ["thread", "start"]
    ]);

    const { positionals, values } = parseThreadStart(calls[1]);

    expect(values).toStrictEqual({
      model: "claude-opus-5-5",
      option: ["effort=high"],
      provider: "claudeAgent",
      title: "Verify #3"
    });
    expect(positionals).toStrictEqual([
      "thread",
      "start",
      sandbox.source,
      `This thread runs post-merge for ${prUrl(3)}. Follow ${sandbox.skill} for it. Its checkout was ${sandbox.worktree}.`
    ]);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe("");
  });

  it.each([
    ["antigravity", "gemini-4-neon", "thought_level=xhigh"],
    ["codex", "gpt-6.2-sol", "reasoningEffort=xhigh"]
  ])(
    "attempts only the configured %s model and keeps a failed PR tracked",
    async (provider, model, option) => {
      const sandbox = createSandbox();
      await mt(sandbox, [
        "models",
        "set",
        "post-merge",
        `${provider}:${model}:xhigh`,
        "claudeAgent:claude-opus-5-5:high"
      ]);
      installFakeGh(sandbox, { 3: "MERGED" });
      const t3Calls = installRecordingCommand(sandbox, "t3", "exit 1");
      await track(sandbox, 3);

      await expect(mt(sandbox, ["prs", "poll"])).rejects.toThrow(`Could not hand off ${prUrl(3)}`);

      const calls = t3Calls();
      expect(calls.map((call) => call.slice(0, 2))).toStrictEqual([
        ["thread", "send"],
        ["thread", "start"]
      ]);
      expect(parseThreadStart(calls[1]).values).toStrictEqual({
        model,
        option: [option],
        provider,
        title: "Verify #3"
      });
      await expect(mt(sandbox, ["prs", "list"])).resolves.toContain(prUrl(3));
    }
  );

  it("keeps a merged PR tracked when a new thread needs an invalid Global monke config", async () => {
    const sandbox = createSandbox();
    installFakeGh(sandbox, { 4: "MERGED" });
    const t3Calls = installRecordingCommand(sandbox, "t3", '[ "$2" = "send" ] && exit 1\nexit 0');
    await track(sandbox, 4);
    write(sandbox.monkeHome, "config.yml", "version: 2\n");

    await expect(mt(sandbox, ["prs", "poll"])).rejects.toThrow(/version: must be 1/u);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toContain(prUrl(4));
    expect(t3Calls().map((call) => call.slice(0, 2))).toStrictEqual([["thread", "send"]]);
  });

  it("leaves a PR re-tracked during a poll for the next poll", async () => {
    const sandbox = createSandbox();
    const state = path.join(sandbox.monkeHome, "tracked-prs.json");
    const t3Calls = installRecordingCommand(sandbox, "t3");
    await track(sandbox, 5);

    // While poll waits on a stale CLOSED read, the PR is reopened and re-tracked with another thread.
    installRecordingCommand(
      sandbox,
      "gh",
      `sed 's/thread-5/thread-6/' '${state}' > '${state}.new' && mv '${state}.new' '${state}'\nprintf '{"state":"CLOSED"}\\n'`
    );

    await expect(mt(sandbox, ["prs", "poll"])).resolves.toBe("");
    await expect(mt(sandbox, ["prs", "list"])).resolves.toContain("thread thread-6");

    installFakeGh(sandbox, { 5: "MERGED" });

    await expect(mt(sandbox, ["prs", "poll"])).resolves.toBe(
      `Sent post-merge for ${prUrl(5)} to thread thread-6\n`
    );
    expect(t3Calls().map((call) => call.slice(0, 3))).toStrictEqual([
      ["thread", "send", "thread-6"]
    ]);
  });

  it.each(["send", "start"])("keeps a merged PR tracked when T3 %s cannot spawn", async (stage) => {
    const sandbox = createSandbox();
    installFakeGh(sandbox, { 6: "MERGED" });

    if (stage === "send") {
      writeExecutable(path.join(sandbox.bin, "t3"), "#!/nonexistent-monke-test-interpreter\n");
    } else {
      installRecordingCommand(
        sandbox,
        "t3",
        `printf '#!/nonexistent-monke-test-interpreter\\n' > "$0"\nexit 1`
      );
    }

    await track(sandbox, 6);

    await expect(mt(sandbox, ["prs", "poll"])).rejects.toThrow(`Could not hand off ${prUrl(6)}`);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe(
      `${prUrl(6)}\tthread thread-6\tcheckout ${sandbox.worktree}\n`
    );

    installRecordingCommand(sandbox, "t3");

    await expect(mt(sandbox, ["prs", "poll"])).resolves.toBe(
      `Sent post-merge for ${prUrl(6)} to thread thread-6\n`
    );
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe("");
  });

  it.each(["darwin", "linux"] as const)(
    "keeps retries scheduled on %s and skips the active handoff when another PR is untracked",
    async (platform) => {
      const sandbox = createSandbox();
      installFakeGh(sandbox, { 7: "MERGED", 8: "OPEN" });
      installRecordingCommand(sandbox, "t3", "exit 1");
      await track(sandbox, 7, platform);
      await track(sandbox, 8, platform);

      const job = path.join(
        sandbox.home,
        platform === "darwin"
          ? "Library/LaunchAgents/com.monke-together-strong.mt-prs-poll.plist"
          : ".config/systemd/user/mt-prs-poll.timer"
      );

      const runtime = prsRuntime(sandbox, platform, () => {});
      let untracked = "";
      let stillScheduled = false;
      let concurrentPoll: string | undefined;

      const poll = runCliAsync(["prs", "poll"], {
        ...runtime,
        async execAsync(command, args, options) {
          if (args?.[1] === "send") {
            untracked = await mt(sandbox, ["prs", "untrack", prUrl(8)], platform);
            stillScheduled = existsSync(job);
            concurrentPoll = await mt(sandbox, ["prs", "poll"], platform);
          }

          return await runtime.execAsync(command, args, options);
        }
      });

      await expect(poll).rejects.toThrow(`Could not hand off ${prUrl(7)}`);
      expect(untracked).toContain(`Untracked ${prUrl(8)}`);
      expect(stillScheduled).toBeTruthy();
      expect(concurrentPoll).toBe("");
      await expect(mt(sandbox, ["prs", "list"], platform)).resolves.toBe(
        `${prUrl(7)}\tthread thread-7\tcheckout ${sandbox.worktree}\n`
      );
      expect(existsSync(job)).toBeTruthy();

      installRecordingCommand(sandbox, "t3");
      await expect(mt(sandbox, ["prs", "poll"], platform)).resolves.toBe(
        `Sent post-merge for ${prUrl(7)} to thread thread-7\n`
      );
      expect(existsSync(job)).toBeFalsy();
    }
  );

  it("retries a handoff after its poll exits", async () => {
    const sandbox = createSandbox();

    const pr = {
      checkout: sandbox.worktree,
      handoffPid: Bun.spawnSync(["/bin/sh", "-c", "exit 0"]).pid,
      number: 1,
      repo: "o/r",
      sourceCheckout: sandbox.source,
      thread: "thread-1",
      trackedAt: "2026-01-01T00:00:00Z",
      url: prUrl(1)
    };

    write(sandbox.monkeHome, "tracked-prs.json", JSON.stringify({ prs: [pr], version: 1 }));
    installFakeGh(sandbox, { 1: "MERGED" });
    installRecordingCommand(sandbox, "t3");

    await expect(mt(sandbox, ["prs", "poll"])).resolves.toBe(
      `Sent post-merge for ${prUrl(1)} to thread thread-1\n`
    );
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe("");
  });

  it("keeps a PR tracked when GitHub cannot be read", async () => {
    const sandbox = createSandbox();
    installFakeGh(sandbox, {});
    const t3Calls = installRecordingCommand(sandbox, "t3");
    await track(sandbox, 4);

    await expect(mt(sandbox, ["prs", "poll"])).rejects.toThrow(`Could not read ${prUrl(4)}`);
    expect(t3Calls()).toStrictEqual([]);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toContain(prUrl(4));
  });

  it("schedules the poll with launchd while any PR is tracked", async () => {
    const sandbox = createSandbox();

    const plist = path.join(
      sandbox.home,
      "Library/LaunchAgents/com.monke-together-strong.mt-prs-poll.plist"
    );

    await track(sandbox, 1, "darwin");
    await track(sandbox, 2, "darwin");

    expect(readFileSync(plist, "utf-8").replaceAll(/>\s+</gu, "><")).toContain(
      `<key>ProgramArguments</key><array><string>${path.join(sandbox.bin, "mt")}</string><string>prs</string><string>poll</string></array>`
    );
    expect(readFileSync(plist, "utf-8").replaceAll(/>\s+</gu, "><")).toContain(
      "<key>StartInterval</key><integer>300</integer>"
    );
    expect(sandbox.launchctl().map((call) => call[0])).toStrictEqual(["bootout", "bootstrap"]);

    await mt(sandbox, ["prs", "untrack", prUrl(1)], "darwin");
    expect(existsSync(plist)).toBeTruthy();
    installFakeGh(sandbox, { 2: "MERGED" });
    installRecordingCommand(sandbox, "t3");
    await mt(sandbox, ["prs", "poll"], "darwin");

    expect(existsSync(plist)).toBeFalsy();
    expect(sandbox.launchctl().map((call) => call[0])).toStrictEqual([
      "bootout",
      "bootstrap",
      "bootout"
    ]);
  });

  it("schedules the poll with a systemd user timer on Linux", async () => {
    const sandbox = createSandbox();
    const units = path.join(sandbox.home, ".config/systemd/user");
    await track(sandbox, 1, "linux");

    expect(readFileSync(path.join(units, "mt-prs-poll.service"), "utf-8")).toContain(
      `ExecStart="${path.join(sandbox.bin, "mt")}" prs poll`
    );
    expect(readFileSync(path.join(units, "mt-prs-poll.timer"), "utf-8")).toContain(
      "OnCalendar=*:0/5"
    );

    await mt(sandbox, ["prs", "untrack", prUrl(1)], "linux");

    expect(existsSync(path.join(units, "mt-prs-poll.service"))).toBeFalsy();
    expect(existsSync(path.join(units, "mt-prs-poll.timer"))).toBeFalsy();
    expect(sandbox.systemctl()).toStrictEqual([
      ["--user", "daemon-reload"],
      ["--user", "enable", "--now", "mt-prs-poll.timer"],
      ["--user", "disable", "--now", "mt-prs-poll.timer"],
      ["--user", "daemon-reload"]
    ]);
  });
});
