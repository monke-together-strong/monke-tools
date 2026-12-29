import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
  symlinkSync,
  unlinkSync
} from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { endpoint, grade, message, read } from "./eval-fixtures.ts";
import { createRepo, git, makeTempDir } from "./helpers.ts";

const cli = path.resolve("packages/evals/src/cli.ts");

function setup() {
  const home = makeTempDir("eval-sources");
  const root = createRepo(path.join(home, "project"), { "skills/write.md": "current guidance" });
  git(root, ["remote", "add", "origin", "git@github.com:team/project.git"]);
  const ssh = path.join(home, "ssh");
  writeFileSync(
    ssh,
    `#!/bin/sh
case "$*" in
  *team/checks.git*) exec git upload-pack "$HOME/team" ;;
  *reader/extra.git*) exec git upload-pack "$HOME/personal" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 }
  );

  const env = {
    ...process.env,
    GIT_SSH_COMMAND: JSON.stringify(ssh),
    GIT_SSH_VARIANT: "ssh",
    HOME: home,
    MONKE_EVALS_API_KEY: "stub",
    XDG_CACHE_HOME: path.join(home, "cache"),
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_STATE_HOME: path.join(home, "state")
  };

  const run = (cwd: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: "utf-8",
      env
    });

    const output = result.stdout + result.stderr;
    expect(output).not.toMatch(/hidden|answer key|reader\/extra|secret-case/u);

    return { code: result.status, output };
  };

  function collection(name: string, target = "team/project") {
    const files = {
      "controls.json": JSON.stringify([
        { answer: "wrong", case: 1, mustFail: [1], name: "hidden" }
      ]),
      "pack.yaml": JSON.stringify({
        suites: [
          {
            cases: ["secret-case.json"],
            controls: "controls.json",
            name: `hidden-${name}`,
            read: "skills/write.md",
            runs: 2,
            watch: ["skills/**"]
          }
        ],
        target
      }),
      "secret-case.json": JSON.stringify({
        evals: [{ assertions: ["answer key"], id: 1, prompt: "hidden request" }],
        skill_name: "write"
      })
    };

    const repo = createRepo(path.join(home, name), files);

    return git(repo, ["rev-parse", "HEAD"]);
  }

  function shared(rev: string, repo = "team/checks") {
    writeFileSync(
      path.join(root, "evals.yaml"),
      JSON.stringify({ collections: [{ repo, rev }], version: 1 })
    );
    git(root, ["add", "evals.yaml"]);
    git(root, ["commit", "-m", "Share team checks"]);
  }

  return { collection, env, home, root, run, shared, ssh };
}

function unavailable(result: { code: number | null; output: string }, expected: string) {
  expect(result.code).toBe(2);
  expect(result.output).toContain(expected);
}

describe("eval collections", () => {
  it("offers a comparison base only for affected suites", () => {
    const { root, run } = setup();
    expect(run(root, "all", "--help").output).not.toContain("--base");
    expect(run(root, "affected", "--help").output).toContain("--base");
    expect(run(root, "all", "--base", "HEAD", "--dry-run").code).toBe(2);
  }, 30_000);

  it("a cold team preview fetches once and a warm preview works offline", () => {
    const { collection, home, root, run, shared, ssh } = setup();
    shared(collection("team"));
    const preview = () => run(path.join(root, "skills"), "all", "--dry-run", "--json");
    const result = preview();
    expect(result.code).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({ cases: 1, repetitions: 2, suites: 1 });
    renameSync(ssh, path.join(home, "disabled"));
    expect(preview()).toStrictEqual(result);
    expect(git(root, ["status", "--porcelain"])).toBe("");
  }, 30_000);

  it("personal evals extend the team in linked worktrees and leave tracked files alone", () => {
    const { collection, home, root, run, shared } = setup();
    shared(collection("team"));
    const personal = collection("personal");
    const config = path.join(root, "evals.yaml");
    const original = readFileSync(config, "utf-8");
    const added = run(root, "add", "reader/extra", "--rev", personal);
    expect(added.code).toBe(0);
    const worktree = path.join(home, "linked");
    git(root, ["worktree", "add", "-b", "topic", worktree]);

    const preview = () => run(worktree, "affected", "--dry-run", "--json").output;

    expect(JSON.parse(preview())).toMatchObject({ suites: 0 });
    writeFileSync(path.join(worktree, "skills/write.md"), "edited guidance");
    expect(JSON.parse(preview())).toMatchObject({ cases: 2, repetitions: 4, suites: 2 });
    expect(readFileSync(config, "utf-8")).toBe(original);
    expect(git(root, ["status", "--porcelain"])).toBe("");
    const copy = path.join(home, "copy");
    git(home, ["clone", "-q", root, copy]);
    git(copy, ["remote", "set-url", "origin", "git@github.com:team/project.git"]);
    expect(JSON.parse(run(copy, "all", "--dry-run", "--json").output)).toMatchObject({ suites: 1 });
    expect(run(worktree, "remove", "reader/extra").code).toBe(0);
    expect(JSON.parse(preview())).toMatchObject({ suites: 1 });
  }, 30_000);

  it("keeps provider approval saved by another command during a cold add", () => {
    const { collection, home, root, run, ssh } = setup();
    const personal = collection("personal");
    const initial = run(root, "provider", "--base-url", "https://example.org/v1", "--model", "old");
    expect(initial.code).toBe(0);
    const original = readFileSync(ssh, "utf-8");
    writeFileSync(
      ssh,
      original.replace(
        "case ",
        `cd ${JSON.stringify(root)} || exit 1
${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} provider --base-url https://example.org/v1 --model new >/dev/null || exit 1
case `
      )
    );
    expect(run(root, "add", "reader/extra", "--rev", personal).code).toBe(0);
    const out = path.join(home, "export");
    expect(run(root, "export", "--output", out).code).toBe(0);
    const manifest: unknown = JSON.parse(readFileSync(path.join(out, "0/pack.yaml"), "utf-8"));
    expect(manifest).toMatchObject({ provider: { model: "new" } });
  }, 30_000);

  it("refuses to overwrite another writer's lock or report a successful edit", () => {
    const { collection, env, root, run } = setup();
    const rev = collection("personal");
    expect(run(root, "add", "reader/extra", "--rev", rev).code).toBe(0);
    const dir = path.join(env.XDG_CONFIG_HOME, "monke-evals");
    const [settings] = readdirSync(dir);
    const lock = path.join(dir, `${settings}.lock`);
    writeFileSync(lock, "in progress", { mode: 0o600 });
    unavailable(run(root, "remove", "reader/extra"), "Cannot lock");
    expect(readFileSync(lock, "utf-8")).toBe("in progress");
    expect(JSON.parse(run(root, "all", "--dry-run", "--json").output)).toMatchObject({ suites: 1 });
    unlinkSync(lock);
    expect(run(root, "remove", "reader/extra").code).toBe(0);
  }, 30_000);

  it("rejects revisions outside the default branch and linked files", () => {
    const { collection, home, root, run, shared } = setup();
    const rev = collection("team");
    const team = path.join(home, "team");
    git(team, ["switch", "-c", "other"]);
    git(team, ["commit", "--allow-empty", "-m", "Unapproved"]);
    shared(git(team, ["rev-parse", "HEAD"]));
    git(team, ["switch", "-"]);
    unavailable(run(root, "all", "--dry-run"), "approved eval revision");
    git(team, ["rm", "secret-case.json"]);
    symlinkSync("controls.json", path.join(team, "secret-case.json"));
    git(team, ["add", "secret-case.json"]);
    git(team, ["commit", "-m", "Linked case"]);
    shared(git(team, ["rev-parse", "HEAD"]));
    unavailable(run(root, "all", "--dry-run"), "missing or unsafe");
    shared(rev);
    expect(run(root, "all", "--dry-run").code).toBe(0);
  }, 30_000);

  it("missing access, a mismatched target and a cross-owner team source fail closed", () => {
    const { collection, root, run, shared } = setup();
    expect.hasAssertions();
    const rev = collection("team", "team/another");
    shared(rev);
    unavailable(run(root, "all", "--dry-run"), "different project");
    shared(rev, "team/denied");
    unavailable(run(root, "all", "--dry-run"), "GitHub access");
    shared(rev, "reader/extra");
    unavailable(run(root, "all", "--dry-run"), "project owner");
  }, 30_000);

  it("export writes an owner-only snapshot with the approved provider and no credentials", () => {
    const { collection, home, root, run, shared } = setup();
    shared(collection("team"));
    const out = path.join(home, "export");
    mkdirSync(out, { mode: 0o700 });

    const approve = run(
      root,
      "provider",
      "--base-url",
      "https://example.org/v1",
      "--model",
      "local"
    );

    expect(approve.code).toBe(0);
    const result = run(root, "export", "--checkout", root, "--output", out);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.output)).toStrictEqual({ collections: 1, version: 1 });
    const manifest: unknown = JSON.parse(readFileSync(path.join(out, "0/pack.yaml"), "utf-8"));
    expect(manifest).toMatchObject({
      provider: { baseUrl: "https://example.org/v1", model: "local" }
    });
    expect(readFileSync(path.join(out, "0/secret-case.json"), "utf-8")).toContain("hidden request");
    expect(statSync(path.join(out, "0")).mode.toString(8).slice(-3)).toBe("700");

    for (const file of ["pack.yaml", "secret-case.json", "controls.json"]) {
      const location = path.join(out, "0", file);
      expect(statSync(location).mode.toString(8).slice(-3)).toBe("600");
      expect(readFileSync(location, "utf-8")).not.toContain("stub");
    }

    const inside = path.join(root, "export");
    mkdirSync(inside, { mode: 0o700 });
    unavailable(run(root, "export", "--output", inside), "outside Git");
  }, 30_000);

  it("identifies invalid public arguments and configuration without echoing values", () => {
    const { root, run } = setup();
    expect.hasAssertions();
    unavailable(run(root, "add", "reader/extra", "--rev", "abc123"), "--rev");
    unavailable(run(root, "add", "hidden", "--rev", "a".repeat(40)), "owner/repo");
    unavailable(
      run(root, "provider", "--base-url", "http://hidden.invalid", "--model", "stub"),
      "--base-url"
    );
    writeFileSync(path.join(root, "evals.yaml"), "version: 2");
    unavailable(run(root, "all", "--dry-run"), "evals.yaml");
  }, 30_000);

  it("exits 1 when one repetition fails even if the other passes", async () => {
    const { collection, env, root, run, shared } = setup();
    shared(collection("team"));

    await using api = endpoint(
      grade(false),
      read("skills/write.md"),
      message("first"),
      grade(false),
      read("skills/write.md"),
      message("second"),
      grade(true)
    );

    expect(run(root, "provider", "--base-url", api.provider.baseUrl, "--model", "stub").code).toBe(
      0
    );

    const child = Bun.spawn([process.execPath, cli, "all", "--json"], {
      cwd: root,
      env,
      stderr: "pipe"
    });

    const [code, output, errors] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text()
    ]);

    expect(code).toBe(1);
    expect(errors).toBe("");
    expect(JSON.parse(output)).toStrictEqual({
      cases: 1,
      passed: 0,
      repetitions: 2,
      runner: "responses",
      status: 1,
      suites: 1
    });
  }, 30_000);

  it("live runs require provider approval and cannot expose symlinks or secret paths", () => {
    const { collection, root, run, shared } = setup();
    shared(collection("team"));
    const live = () => run(root, "all", "--json");
    unavailable(live(), "provider");
    expect(run(root, "provider", "--base-url", "http://127.0.0.1:1", "--model", "stub").code).toBe(
      0
    );
    writeFileSync(path.join(root, "skills/deploy.key"), "answer key");
    unavailable(live(), "input");
    unlinkSync(path.join(root, "skills/deploy.key"));
    symlinkSync("../evals.yaml", path.join(root, "skills/write-link"));
    unavailable(live(), "input");
  }, 30_000);
});
