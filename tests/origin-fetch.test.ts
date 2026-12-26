import { chmodSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { resolveStartRef } from "../src/git.ts";
import { createOriginFetcher } from "../src/origin-fetch.ts";
import { createConfiguredRepo, git, makeTempDir, write } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

// Recorded from `ssh -G` (OpenSSH 10.5p1), reduced to the lines that name the host, a proxy, or a
// limit.
const SSH_DEFAULTS = [
  "nohostauthenticationforproxycommand no",
  "proxyusefdpass no",
  "connecttimeout none"
];

function writeExecutable(root: string, name: string, script: string) {
  write(root, name, `#!/bin/sh\n${script}`);
  const executable = path.join(root, name);
  chmodSync(executable, 0o755);

  return executable;
}

/** Publish the repo to a bare origin. */
function addOrigin(repoRoot: string) {
  const origin = `${repoRoot}-origin.git`;
  git(repoRoot, ["init", "--bare", origin]);
  git(repoRoot, ["remote", "add", "origin", origin]);
  git(repoRoot, ["push", "origin", "main"]);
}

/** Repos whose origins are reached by a fake ssh, which records its options and then fails. */
function createSshFixture(
  options: { config?: string[]; env?: Record<string, string>; reason?: string } = {}
) {
  const sandbox = makeTempDir("origin-fetch-ssh");
  const log = path.join(sandbox, "ssh.log");
  write(sandbox, "ssh.log", "");

  writeExecutable(
    path.join(sandbox, "bin"),
    "ssh",
    `port=22
for argument; do
  case $argument in *@*) host=\${argument#*@} ;; esac
  [ "$previous" = -p ] && port=$argument
  previous=$argument
done
if [ "$1" = -G ]; then
  printf '%s\\n' "hostname $host" "port $port" ${(options.config ?? SSH_DEFAULTS).map((line) => `'${line}'`).join(" ")}
  exit 0
fi
printf '%s\\n' "$*" >> '${log}'
echo "ssh: connect to host $host port $port: ${options.reason ?? "Operation timed out"}" >&2
exit 255
`
  );

  const stderr: string[] = [];

  const runtime = createTestRuntime({
    cwd: sandbox,
    env: {
      GIT_SSH: undefined,
      GIT_SSH_COMMAND: undefined,
      GIT_SSH_VARIANT: undefined,
      PATH: `${path.join(sandbox, "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
      ...options.env
    },
    onStderr: (text) => {
      stderr.push(text);
    }
  });

  return {
    addRepo(name: string, host = "example.test") {
      const repoRoot = createConfiguredRepo(path.join(sandbox, name), {});
      git(repoRoot, ["remote", "add", "origin", `ssh://git@${host}/${name}.git`]);

      return repoRoot;
    },
    connectLimits: () =>
      readFileSync(log, "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((line) => /ConnectTimeout=(?<limit>\d+)/u.exec(line)?.groups?.limit),
    origin: createOriginFetcher(runtime),
    runtime,
    sandbox,
    stderr
  };
}

describe("origin fetches for spawn", () => {
  it("gives up sooner on a host that already did not answer, but still asks it", () => {
    const f = createSshFixture();

    const repos = [
      f.addRepo("first"),
      f.addRepo("second"),
      f.addRepo("other-host", "other.test"),
      f.addRepo("other-port", "example.test:2222"),
      f.addRepo("third")
    ];

    expect(repos.map((repo) => f.origin.refresh(repo))).toStrictEqual(repos.map(() => false));
    expect(f.connectLimits()).toStrictEqual(["10", "2", "10", "10", "2"]);
  });

  it("keeps the full limit for a host that answered", () => {
    const f = createSshFixture({ reason: "Connection refused" });

    f.origin.refresh(f.addRepo("first"));
    f.origin.refresh(f.addRepo("second"));

    expect(f.connectLimits()).toStrictEqual(["10", "10"]);
  });

  it.each([
    {
      config: SSH_DEFAULTS.with(2, "connecttimeout 60"),
      name: "the user's own ConnectTimeout"
    },
    {
      config: [...SSH_DEFAULTS, "proxycommand login-proxy %h"],
      name: "a proxy command that may wait for a login"
    },
    {
      config: [...SSH_DEFAULTS, "proxyjump login.test"],
      name: "a jump host that may wait for a login"
    },
    {
      config: [...SSH_DEFAULTS.with(2, "connecttimeout 60"), "setenv A=connecttimeout none"],
      name: "the user's own ConnectTimeout next to text that looks like the default"
    }
  ])("sets no connect limit over $name", ({ config }) => {
    const f = createSshFixture({ config });

    f.origin.refresh(f.addRepo("root"));

    expect(f.connectLimits()).toStrictEqual([undefined]);
  });

  it("limits the targeted fetch for a --from ref that origin's branches do not have", () => {
    const f = createSshFixture();
    const root = f.addRepo("root");

    expect(() => resolveStartRef(f.runtime, root, "missing", f.origin)).toThrow(
      /Could not resolve --from ref "missing"/u
    );
    expect(f.connectLimits()).toStrictEqual(["10", "2"]);
  });

  it("runs the user's core.sshCommand unchanged", () => {
    const f = createSshFixture();
    const root = f.addRepo("root");
    const log = path.join(f.sandbox, "custom.log");

    git(root, [
      "config",
      "core.sshCommand",
      writeExecutable(f.sandbox, "custom-ssh", `echo "$*" >> '${log}'\nexit 255\n`)
    ]);
    f.origin.refresh(root);

    expect(f.connectLimits()).toStrictEqual([]);
    expect(readFileSync(log, "utf-8")).not.toContain("ConnectTimeout");
  });

  it("warns that local refs may be out of date without repeating Git's message", () => {
    const f = createSshFixture();
    const root = f.addRepo("root");

    f.origin.refresh(root);

    expect(f.stderr.join("")).toContain(`could not fetch origin for ${root}`);
    // It can hold credentials from the origin URL.
    expect(f.stderr.join("")).not.toContain("connect to host");
  });

  it("does not warn about a repo without an origin", () => {
    const f = createSshFixture();
    const root = createConfiguredRepo(path.join(f.sandbox, "root"), {});

    expect(f.origin.refresh(root)).toBe(false);
    expect(f.stderr).toStrictEqual([]);
  });

  it("warns about an origin that only a legacy remotes file configures", () => {
    const f = createSshFixture();
    const root = createConfiguredRepo(path.join(f.sandbox, "root"), {});
    write(root, ".git/remotes/origin", "URL: ssh://git@example.test/root.git\n");

    f.origin.refresh(root);

    expect(f.stderr.join("")).toContain(`could not fetch origin for ${root}`);
  });

  it.each([
    { name: "the environment", options: { env: { GIT_SSH_COMMAND: "ssh -4" } } },
    { config: ["ssh.variant", "ssh"], name: "ssh.variant" },
    {
      // A submodule can have an SSH command of its own.
      config: ["submodule.module.url", "ssh://git@example.test/module.git"],
      name: "a submodule"
    }
  ])("leaves the SSH command alone because of $name", ({ config, options }) => {
    const f = createSshFixture(options);
    const root = f.addRepo("root");

    if (config) {
      git(root, ["config", ...config]);
    }

    f.origin.refresh(root);

    expect(f.connectLimits()).toStrictEqual([undefined]);
  });

  it("ignores a timeout message from a fetch that worked", () => {
    const f = createSshFixture();
    const working = createConfiguredRepo(path.join(f.sandbox, "working"), {});
    addOrigin(working);
    git(working, [
      "config",
      "remote.origin.uploadpack",
      writeExecutable(
        f.sandbox,
        "noisy-pack",
        `echo 'ssh: connect to host example.test port 22: Operation timed out' >&2
exec git-upload-pack "$@"
`
      )
    ]);

    expect(f.origin.refresh(working)).toBe(true);
    f.origin.refresh(f.addRepo("root"));

    expect(f.connectLimits()).toStrictEqual(["10"]);
  });

  it.each([
    { name: "with fetch.pruneTags", setting: ["fetch.pruneTags", "true"] },
    {
      name: "with a refspec for tags",
      setting: ["--add", "remote.origin.fetch", "+refs/tags/*:refs/tags/*"]
    }
  ])("keeps local tags after another repo's fetch failed, $name", ({ setting }) => {
    const f = createSshFixture();
    const dependency = createConfiguredRepo(path.join(f.sandbox, "dependency"), {});
    addOrigin(dependency);
    git(dependency, ["config", ...setting]);
    git(dependency, ["tag", "local-only"]);

    f.origin.refresh(f.addRepo("root"));

    expect(f.origin.refresh(dependency)).toBe(true);
    expect(git(dependency, ["tag", "--list"])).toBe("local-only");
  });

  it("still prunes branches after another repo's fetch failed", () => {
    const f = createSshFixture();
    const dependency = createConfiguredRepo(path.join(f.sandbox, "dependency"), {});
    addOrigin(dependency);
    git(dependency, ["update-ref", "refs/remotes/origin/deleted", "HEAD"]);

    f.origin.refresh(f.addRepo("root"));
    f.origin.refresh(dependency);

    expect(git(dependency, ["branch", "--remotes", "--list", "origin/deleted"])).toBe("");
  });
});
