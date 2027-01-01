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

function installFakeGh(
  sandbox: Sandbox,
  states: Record<number, string>,
  bases: Record<number, string> = {}
) {
  const cases = Object.entries(states)
    .map(([number, state]) => {
      const view = {
        baseRefName: bases[Number(number)] ?? "main",
        body: "",
        changedFiles: 1,
        headRefName: "feature/x",
        headRefOid: "1".repeat(40),
        isCrossRepository: false,
        mergeCommit: { oid: "2".repeat(40) },
        state
      };

      return `  ${prUrl(Number(number))}) echo '${JSON.stringify(view)}' ;;`;
    })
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

async function preparePolledMerge(scenario: "routine" | "deleted" | "verification" | "unreadable") {
  const sandbox = createSandbox();
  const sha = git(sandbox.source, ["rev-parse", "HEAD"]);
  git(sandbox.source, ["remote", "add", "origin", "git@github.com:o/r.git"]);
  git(sandbox.source, ["update-ref", "refs/remotes/origin/main", sha]);
  installRecordingCommand(sandbox, "docker");
  installRecordingCommand(
    sandbox,
    "gh",
    `case "$1 $2" in
      "pr view") echo '{"state":"MERGED","baseRefName":"main","body":"","changedFiles":1,"isCrossRepository":false,"headRefName":"feature/x","headRefOid":"${sha}","mergeCommit":{"oid":"${sha}"}}' ;;
      "api "*) echo '[[{"filename":"${scenario === "verification" ? "src/index.ts" : "docs/intro.md"}","status":"added"}]]' ;;
      "pr checks") echo '[{"bucket":"pass","state":"SUCCESS"}]' ;;
      *) exit 1 ;;
    esac`
  );

  const t3 = installRecordingCommand(
    sandbox,
    "t3",
    `case "$2" in
      start) echo verifier ;;
      show) if [ "${scenario}" = "unreadable" ]; then echo invalid; exit 0; fi
        if [ "${scenario}" = "deleted" ]; then echo 'Thread thread-1 is no longer available.' >&2; exit 1; fi
        if [ -e "${sandbox.home}/settled" ]; then settled=true; else settled=false; fi
        echo '{"thread":{"activeRunId":null,"threadId":"thread-1","status":"completed","settled":'"$settled"',"pendingRequestCount":0}}' ;;
      list) echo '[]' ;;
      *) exit 1 ;;
    esac`
  );

  await track(sandbox, 1);
  const runtime = prsRuntime(sandbox, process.platform, () => {});

  const poll = async () => {
    await runCliAsync(["prs", "poll"], {
      ...runtime,
      async execAsync(command, args, options) {
        if (command === "git" && args?.[0] === "fetch") {
          return await runtime.execAsync("git", ["version"]);
        }

        return await runtime.execAsync(command, args, options);
      }
    });
  };

  await poll();

  return { poll, sandbox, starts: () => t3().filter((call) => call[1] === "start") };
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

  it("ignores leaked parent GIT_DIR and GIT_WORK_TREE when binding gh to --checkout", async () => {
    const sandbox = createSandbox();

    const body = "![Before](./screen%20shot.png)";
    const attachment = "screen shot.png#Fallback";
    write(sandbox.media, "screen shot.png", "Caller media.\n");

    const ghCalls = installRecordingCommand(
      sandbox,
      "gh",
      `set -eu
test "$PWD" = '${sandbox.media}' || exit 1
cat "\${4%%#*}" > '${sandbox.bin}/attachment-read'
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
        "--attach",
        attachment,
        "--body",
        body,
        "-Tfeature.md"
      ],
      runtime
    );

    expect(ghCalls()).toStrictEqual([
      ["pr", "create", "--attach", attachment, "--body", body, "-Tfeature.md"]
    ]);
    expect(readFileSync(path.join(sandbox.bin, "attachment-read"), "utf-8")).toBe(
      "Caller media.\n"
    );
  });

  const stdinBody = "Body from stdin.\n![Before](./screen%20shot.png)\n";

  it.each([
    { args: ["--template=feature.md", "--body-file", "-"], expectedStdin: stdinBody },
    { args: ["-F", "-"], expectedStdin: stdinBody },
    { args: ["--body-file=-"], expectedStdin: stdinBody },
    { args: ["-F-"], expectedStdin: stdinBody },
    { args: ["-dF-"], expectedStdin: stdinBody },
    { args: ["--template", "feature.md", "--title", "--body-file=-"], expectedStdin: "" },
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

  it("keeps the created PR registered for retry when poll scheduling fails", async () => {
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

    expect(existsSync(plist)).toBe(false);
    // Retain the registration so `track` can retry scheduling without creating another PR.
    await expect(mt(sandbox, ["prs", "list"])).resolves.toContain(prUrl(661));
    installRecordingCommand(sandbox, "launchctl");
    await track(sandbox, 661, "darwin");
    expect(sandbox.launchctl().filter(([command]) => command === "bootstrap")).toHaveLength(2);
    expect(existsSync(plist)).toBe(true);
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
    expect(sandbox.launchctl().some(([command]) => command === "bootstrap")).toBe(true);
  });

  it.each(["deleted", "unreadable"] as const)(
    "retains the checkout and requests verification for a %s original thread",
    async (state) => {
      const { sandbox, starts } = await preparePolledMerge(state);
      expect(existsSync(sandbox.worktree)).toBe(true);
      expect(starts()).toHaveLength(1);
      await expect(mt(sandbox, ["prs", "list"])).resolves.toContain(prUrl(1));
    }
  );

  it("protects a checkout shared by two routine merges and hands them off together", async () => {
    const { poll, sandbox, starts } = await preparePolledMerge("routine");
    await mt(sandbox, [
      "prs",
      "track",
      prUrl(2),
      "--thread",
      "thread-1",
      "--checkout",
      sandbox.worktree
    ]);
    write(sandbox.home, "settled", "");
    await poll();
    expect(existsSync(sandbox.worktree)).toBe(true);
    expect(starts()).toHaveLength(1);
    const prompt = parseThreadStart(starts()[0]).positionals.at(-1);
    expect(prompt).toContain(prUrl(1));
    expect(prompt).toContain(prUrl(2));
  });

  it("reports retained cleanup for a failed GitHub read alongside independent results", async () => {
    const sandbox = createSandbox();
    installFakeGh(sandbox, { 1: "MERGED", 2: "MERGED" });
    installRecordingCommand(
      sandbox,
      "t3",
      `if [ "$2" = start ]; then echo verifier; else
      echo '{"thread":{"activeRunId":null,"threadId":"'"$6"'","status":"completed","settled":true,"pendingRequestCount":0}}'
    fi`
    );
    await track(sandbox, 1);
    await track(sandbox, 2);
    await mt(sandbox, ["prs", "poll"]);
    const list = await mt(sandbox, ["prs", "list"]);
    const batch = /batch (?<id>[a-f0-9-]+)/u.exec(list)?.groups?.id ?? "";
    installFakeGh(sandbox, { 2: "MERGED" });
    const result = await mt(sandbox, ["prs", "cleanup", "--batch", batch, prUrl(1), prUrl(2)]);
    expect(result).toContain(`Retained ${prUrl(1)}`);
    expect(result).toContain("cannot read");
    expect(result).toContain(`Retained ${prUrl(2)}`);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe(list);
  });

  it("asks to retry cleanup when T3 is missing and keeps the batch intact", async () => {
    const { sandbox, starts } = await preparePolledMerge("verification");
    const prompt = parseThreadStart(starts()[0]).positionals.at(-1);
    const batch = prompt?.match(/--batch (?<id>[a-f0-9-]+)/u)?.groups?.id ?? "";
    const runtime = prsRuntime(sandbox, process.platform, () => {});
    runtime.env.PATH = sandbox.media;
    await expect(
      runCliAsync(["prs", "cleanup", "--batch", batch, prUrl(1)], runtime)
    ).rejects.toThrow("Install T3 Code or add t3 to PATH, then retry.");
    await expect(mt(sandbox, ["prs", "list"])).resolves.toContain(`batch ${batch}`);
    expect(existsSync(sandbox.worktree)).toBe(true);
  });

  it("cleans a batch checkout only after settlement and keeps verification outstanding", async () => {
    const { sandbox, starts } = await preparePolledMerge("verification");
    expect(starts()).toHaveLength(1);
    const prompt = parseThreadStart(starts()[0]).positionals.at(-1);
    const batch = prompt?.match(/--batch (?<id>[a-f0-9-]+)/u)?.groups?.id ?? "";
    expect(prompt).toContain("base checked");
    const cleanup = ["prs", "cleanup", "--batch", batch, prUrl(1)];
    await expect(mt(sandbox, cleanup)).resolves.toContain(
      `Retained ${prUrl(1)} (T3 does not show original thread thread-1 as settled with no open work)`
    );
    expect(existsSync(sandbox.worktree)).toBe(true);
    write(sandbox.home, "settled", "");
    await expect(mt(sandbox, cleanup)).resolves.toContain("Cleaned");
    expect(existsSync(sandbox.worktree)).toBe(false);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toContain(prUrl(1));
  });

  it("silently cleans a routine merge once the original thread settles", async () => {
    const { poll, sandbox, starts } = await preparePolledMerge("routine");
    expect(existsSync(sandbox.worktree)).toBe(true);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toContain(prUrl(1));
    write(sandbox.home, "settled", "");
    await poll();
    expect(existsSync(sandbox.worktree)).toBe(false);
    expect(git(sandbox.source, ["branch", "--list", "feature/x"])).toBe("");
    expect(starts()).toHaveLength(0);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe("");
  });

  it("hands off a routine merge whose checkout holds an unsaved plan", async () => {
    const { poll, sandbox, starts } = await preparePolledMerge("routine");
    write(sandbox.source, ".git/info/exclude", "plans/\n");
    write(sandbox.worktree, "plans/stops.md", "Move stops first.");
    write(sandbox.home, "settled", "");
    await poll();
    expect(existsSync(path.join(sandbox.worktree, "plans/stops.md"))).toBe(true);
    expect(starts()).toHaveLength(1);
  });

  it("groups merges by base and joins later arrivals to the active batch", async () => {
    const sandbox = createSandbox();

    const calls = installRecordingCommand(
      sandbox,
      "t3",
      `if [ "$2" = show ]; then
        echo '{"thread":{"threadId":"'"$6"'","status":"running","settled":false}}'
      elif [ "$4" = "Verify #3" ]; then echo release-verifier
      else echo main-verifier; fi`
    );

    installFakeGh(sandbox, { 1: "MERGED", 2: "MERGED", 3: "MERGED", 4: "OPEN" }, { 3: "release" });

    for (const n of [1, 2, 3, 4]) {
      await track(sandbox, n);
    }

    await mt(sandbox, ["prs", "poll"]);
    expect(calls().filter((call) => call[1] === "start")).toHaveLength(2);
    const starts = calls().map((call) => parseThreadStart(call).positionals.at(-1));
    const main = starts.find((m) => m?.includes(prUrl(1)));
    expect(main).toContain(prUrl(2));
    expect(main).not.toContain(prUrl(3));
    const batch = main?.match(/--batch (?<id>[a-f0-9-]+)/u)?.groups?.id ?? "";
    const initial = await mt(sandbox, ["prs", "list"]);
    const entries = initial.split("\n");
    expect(entries.find((entry) => entry.startsWith(prUrl(1)))).toContain("verifier main-verifier");
    expect(entries.find((entry) => entry.startsWith(prUrl(3)))).toContain(
      "verifier release-verifier"
    );
    installFakeGh(sandbox, { 4: "MERGED" });
    await mt(sandbox, ["prs", "poll"]);
    await mt(sandbox, ["prs", "poll"]);
    expect(calls().filter((call) => call[1] === "start")).toHaveLength(2);
    await expect(mt(sandbox, ["prs", "finish", "--batch", batch, prUrl(3)])).rejects.toThrow(
      "is not in batch"
    );

    const remaining = await mt(sandbox, [
      "prs",
      "finish",
      "--batch",
      batch,
      prUrl(1).replace("/o/r/", "/O/R/"),
      prUrl(1),
      prUrl(2)
    ]);

    expect(remaining).toContain(prUrl(4));
    expect(remaining).toContain("thread-4");
    expect(remaining).not.toContain(prUrl(3));
    await mt(sandbox, ["prs", "finish", "--batch", batch, prUrl(4)]);
    const list = await mt(sandbox, ["prs", "list"]);
    expect(list).toContain(prUrl(3));
    expect(list).not.toContain(prUrl(4));
  });

  it.each(["interrupted", "deleted"])(
    "keeps %s verification recoverable without stranding new merges",
    async (state) => {
      const sandbox = createSandbox();

      const calls = installRecordingCommand(
        sandbox,
        "t3",
        `if [ "$2" = show ]; then
      if [ "${state}" = "deleted" ]; then echo 'Thread verifier is no longer available.' >&2; exit 1; fi
      echo '{"thread":{"threadId":"verifier","settled":true,"status":"interrupted"}}'
      else echo verifier; fi`
      );

      installFakeGh(sandbox, { 1: "MERGED" });
      await track(sandbox, 1);
      await mt(sandbox, ["prs", "poll"]);
      await track(sandbox, 2);
      installFakeGh(sandbox, { 2: "MERGED" });
      await mt(sandbox, ["prs", "poll"]);
      const starts = calls().filter((call) => call[1] === "start");
      expect(starts).toHaveLength(2);
      const prompt = parseThreadStart(starts[1]).positionals.at(-1);
      expect(prompt).toContain(prUrl(2));
      expect(prompt).not.toContain(prUrl(1));
      await expect(mt(sandbox, ["prs", "list"])).resolves.toContain(prUrl(1));
    }
  );

  it("starts verification in the PR repo while the original thread still owns another PR", async () => {
    const sandbox = createSandbox();
    installFakeGh(sandbox, { 1: "OPEN", 2: "CLOSED", 3: "MERGED" });
    const t3Calls = installRecordingCommand(sandbox, "t3", "echo verifier");
    await Promise.all([
      track(sandbox, 1),
      track(sandbox, 2),
      mt(sandbox, [
        "prs",
        "track",
        prUrl(3),
        "--thread",
        "thread-1",
        "--checkout",
        sandbox.worktree
      ])
    ]);

    await expect(
      mt(sandbox, ["prs", "poll"], process.platform, undefined, sandbox.monkeHome)
    ).resolves.toBe(`Started a thread for post-merge of ${prUrl(3)}\n`);
    const calls = t3Calls();
    expect(calls).toHaveLength(1);
    const { positionals, values } = parseThreadStart(calls[0]);

    expect(values).toStrictEqual({
      model: "claude-opus-5-6",
      option: ["effort=high"],
      provider: "claudeAgent",
      title: "Verify #3"
    });
    expect(positionals.slice(0, 3)).toStrictEqual(["thread", "start", sandbox.source]);
    const prompt = positionals.at(-1);
    expect(prompt).toContain(sandbox.skill);
    expect(prompt).toContain(`${prUrl(3)} (original thread thread-1, checkout ${sandbox.worktree}`);
    const list = await mt(sandbox, ["prs", "list"]);
    expect(list).toContain(`${prUrl(1)}\tthread thread-1\tcheckout ${sandbox.worktree}\n`);
    expect(list).not.toContain(prUrl(2));
    expect(list).toContain(`${prUrl(3)}\tthread thread-1\tcheckout ${sandbox.worktree}\tbatch `);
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
        "claudeAgent:claude-opus-5-6:high"
      ]);
      installFakeGh(sandbox, { 3: "MERGED" });
      const t3Calls = installRecordingCommand(sandbox, "t3", "exit 1");
      await track(sandbox, 3);

      await expect(mt(sandbox, ["prs", "poll"])).rejects.toThrow(`Could not hand off ${prUrl(3)}`);

      const calls = t3Calls();
      expect(calls.map((call) => call.slice(0, 2))).toStrictEqual([["thread", "start"]]);
      expect(parseThreadStart(calls[0]).values).toStrictEqual({
        model,
        option: [option],
        provider,
        title: "Verify #3"
      });
      await expect(mt(sandbox, ["prs", "list"])).resolves.toContain(prUrl(3));
    }
  );

  it("keeps a merged PR tracked when the Global monke config is invalid", async () => {
    const sandbox = createSandbox();
    installFakeGh(sandbox, { 4: "MERGED" });
    const t3Calls = installRecordingCommand(sandbox, "t3", "echo verifier");
    await track(sandbox, 4);
    write(sandbox.monkeHome, "config.yml", "version: 2\n");

    await expect(mt(sandbox, ["prs", "poll"])).rejects.toThrow(/version: must be 1/u);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toContain(prUrl(4));
    expect(t3Calls()).toStrictEqual([]);
  });

  it("leaves a PR re-tracked during a poll for the next poll", async () => {
    const sandbox = createSandbox();
    const state = path.join(sandbox.monkeHome, "tracked-prs.json");
    const t3Calls = installRecordingCommand(sandbox, "t3", "echo verifier");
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
      `Started a thread for post-merge of ${prUrl(5)}\n`
    );
    expect(parseThreadStart(t3Calls()[0]).positionals.at(-1)).toContain("original thread thread-6");
  });

  it("keeps a merged PR tracked when T3 cannot spawn", async () => {
    const sandbox = createSandbox();
    installFakeGh(sandbox, { 6: "MERGED" });
    writeExecutable(path.join(sandbox.bin, "t3"), "#!/nonexistent-monke-test-interpreter\n");
    await track(sandbox, 6);

    await expect(mt(sandbox, ["prs", "poll"])).rejects.toThrow(`Could not hand off ${prUrl(6)}`);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe(
      `${prUrl(6)}\tthread thread-6\tcheckout ${sandbox.worktree}\n`
    );

    installRecordingCommand(sandbox, "t3", "echo verifier");

    await expect(mt(sandbox, ["prs", "poll"])).resolves.toBe(
      `Started a thread for post-merge of ${prUrl(6)}\n`
    );
    await expect(mt(sandbox, ["prs", "list"])).resolves.toContain("\tbatch ");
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
          if (args?.[1] === "start") {
            untracked = await mt(sandbox, ["prs", "untrack", prUrl(8)], platform);
            stillScheduled = existsSync(job);
            concurrentPoll = await mt(sandbox, ["prs", "poll"], platform);
          }

          return await runtime.execAsync(command, args, options);
        }
      });

      await expect(poll).rejects.toThrow(`Could not hand off ${prUrl(7)}`);
      expect(untracked).toContain(`Untracked ${prUrl(8)}`);
      expect(stillScheduled).toBe(true);
      expect(concurrentPoll).toBe("");
      await expect(mt(sandbox, ["prs", "list"], platform)).resolves.toBe(
        `${prUrl(7)}\tthread thread-7\tcheckout ${sandbox.worktree}\n`
      );
      expect(existsSync(job)).toBe(true);

      installRecordingCommand(sandbox, "t3", "echo verifier");
      await expect(mt(sandbox, ["prs", "poll"], platform)).resolves.toBe(
        `Started a thread for post-merge of ${prUrl(7)}\n`
      );
      expect(existsSync(job)).toBe(false);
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
    installRecordingCommand(sandbox, "t3", "echo verifier");

    await expect(mt(sandbox, ["prs", "poll"])).resolves.toBe(
      `Started a thread for post-merge of ${prUrl(1)}\n`
    );
    await expect(mt(sandbox, ["prs", "list"])).resolves.toContain("\tbatch ");
  });

  it("keeps a PR tracked when GitHub cannot be read", async () => {
    const sandbox = createSandbox();
    installFakeGh(sandbox, {});
    const t3Calls = installRecordingCommand(sandbox, "t3", "echo verifier");
    await track(sandbox, 4);

    await expect(mt(sandbox, ["prs", "poll"])).rejects.toThrow(`Could not read ${prUrl(4)}`);
    expect(t3Calls()).toStrictEqual([]);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toContain(prUrl(4));
  });

  it("matches a tracked PR when its URL is typed in another letter case", async () => {
    const sandbox = createSandbox();
    const retyped = prUrl(1).replace("/o/r/", "/O/R/");
    await track(sandbox, 1);
    await mt(sandbox, [
      "prs",
      "track",
      retyped,
      "--thread",
      "thread-2",
      "--checkout",
      sandbox.worktree
    ]);
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe(
      `${retyped}\tthread thread-2\tcheckout ${sandbox.worktree}\n`
    );

    await expect(mt(sandbox, ["prs", "untrack", prUrl(1)])).resolves.toContain(
      `Untracked ${prUrl(1)} (thread thread-2`
    );
    await expect(mt(sandbox, ["prs", "list"])).resolves.toBe("");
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
    expect(existsSync(plist)).toBe(true);
    installFakeGh(sandbox, { 2: "MERGED" });
    installRecordingCommand(sandbox, "t3", "echo verifier");
    await mt(sandbox, ["prs", "poll"], "darwin");

    expect(existsSync(plist)).toBe(false);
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

    await expect(mt(sandbox, ["prs", "list"], "linux")).resolves.toBe(
      `${prUrl(1)}\tthread thread-1\tcheckout ${sandbox.worktree}\n`
    );
    await expect(mt(sandbox, ["prs", "untrack", prUrl(1)], "linux")).resolves.toBe(
      `Untracked ${prUrl(1)} (thread thread-1, checkout ${sandbox.worktree})\n`
    );
    await expect(mt(sandbox, ["prs", "list"], "linux")).resolves.toBe("");

    expect(existsSync(path.join(units, "mt-prs-poll.service"))).toBe(false);
    expect(existsSync(path.join(units, "mt-prs-poll.timer"))).toBe(false);
    expect(sandbox.systemctl()).toStrictEqual([
      ["--user", "daemon-reload"],
      ["--user", "enable", "--now", "mt-prs-poll.timer"],
      ["--user", "disable", "--now", "mt-prs-poll.timer"],
      ["--user", "daemon-reload"]
    ]);
  });
});
