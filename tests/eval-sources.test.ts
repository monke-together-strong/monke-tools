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
    MTS_EVALS_EXPORT_LOCAL: "",
    MTS_EVALS_PINNED: "",
    XDG_CACHE_HOME: path.join(home, "cache"),
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_STATE_HOME: path.join(home, "state")
  };

  const invoke = (cwd: string, args: string[]) => {
    const result = spawnSync(process.execPath, args, {
      cwd,
      encoding: "utf-8",
      env
    });

    const output = result.stdout + result.stderr;
    expect(output).not.toMatch(/hidden|answer key|reader\/extra|secret-case/u);

    return { code: result.status, output };
  };

  const run = (cwd: string, ...args: string[]) => invoke(cwd, [cli, ...args]);

  const mt = (cwd: string, ...args: string[]) =>
    invoke(cwd, [path.resolve("src/index.ts"), "evals", ...args]);

  function collection(name: string, target = "team/project") {
    const files = {
      "controls.json": JSON.stringify([
        { answer: `wrong ${name}`, case: 1, mustFail: [1], name: "hidden" }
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

  function shared(rev?: string, repo = "team/checks") {
    writeFileSync(
      path.join(root, "evals.yaml"),
      JSON.stringify({ collections: [{ repo, rev }], version: 1 })
    );
    git(root, ["add", "evals.yaml"]);
    git(root, ["commit", "-m", "Share team checks"]);
  }

  function sibling(name = "team", repo = "team/checks") {
    const dir = path.join(home, path.basename(repo));
    git(home, ["clone", "-q", path.join(home, name), dir]);
    git(dir, ["remote", "set-url", "origin", `https://github.com/${repo}.git`]);

    for (const key of ["user.name", "user.email"]) {
      git(dir, ["config", key, git(root, ["config", key])]);
    }

    return dir;
  }

  return { collection, env, home, mt, root, run, shared, sibling, ssh };
}

function unavailable(result: { code: number | null; output: string }, expected: string) {
  expect(result.code).toBe(2);
  expect(result.output).toContain(expected);
}

describe("eval collections", () => {
  it("runs the same private collection through mt evals and mts-evals", () => {
    const { collection, mt, root, run, shared, sibling } = setup();
    shared(collection("team"));
    const dir = sibling();
    const args = ["affected", "--dry-run", "--json", "--base", "HEAD"];
    writeFileSync(path.join(dir, "controls.json"), '[{"case":1,"answer":"test","mustFail":[]}]');
    const preview = mt(path.join(root, "skills"), ...args);
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.output)).toMatchObject({ cases: 1, localCollections: 1 });
    expect(preview).toStrictEqual(run(root, ...args));
    unavailable(mt(root, "all"), "provider command");
    expect(mt(root, ...args, "--pinned")).toStrictEqual(run(root, ...args, "--pinned"));
    writeFileSync(path.join(dir, "pack.yaml"), "hidden: invalid");
    unavailable(mt(root, ...args), "invalid");
    expect(mt(root, "all", "--base", "HEAD").code).toBe(2);
  }, 30_000);

  it("rejects unknown suite names without revealing private names", () => {
    const { collection, mt, root, run, shared } = setup();
    shared(collection("team"));
    expect(mt(root, "all", "--dry-run", "--suite", "hidden-team").output).toContain("1 suite");
    unavailable(mt(root, "all", "--dry-run", "--suite", "hidden"), "Unknown eval suite");
    unavailable(run(root, "affected", "--suite", "hidden"), "Unknown eval suite");
  }, 30_000);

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

  it("follows the latest default-branch commit when no revision is registered", () => {
    const { collection, home, root, run, shared, ssh } = setup();
    const first = collection("team");
    shared();
    const preview = (...args: string[]) => run(root, "all", "--dry-run", ...args);
    expect(JSON.parse(preview("--json").output)).toMatchObject({ latest: [first], repetitions: 2 });
    const team = path.join(home, "team");
    const manifest = path.join(team, "pack.yaml");
    writeFileSync(manifest, readFileSync(manifest, "utf-8").replace('"runs":2', '"runs":3'));
    git(team, ["commit", "-am", "Increase repetitions"]);
    const second = git(team, ["rev-parse", "HEAD"]);
    const updated = { latest: [second], repetitions: 3 };
    expect(JSON.parse(preview("--json").output)).toMatchObject(updated);
    expect(preview().output).toContain(`Using evals at ${second.slice(0, 7)}.`);

    renameSync(ssh, path.join(home, "disabled"));
    expect(JSON.parse(preview("--json").output)).toMatchObject({ ...updated, offline: 1 });
    expect(preview().output).toContain("Cannot reach GitHub");
    renameSync(path.join(home, "cache"), path.join(home, "old-cache"));
    unavailable(preview(), "GitHub access");
  }, 30_000);

  it("compares local edits with the latest commit when no revision is registered", () => {
    const { collection, home, root, run, shared, sibling } = setup();
    collection("team");
    shared();
    const dir = sibling();
    const preview = () => run(root, "affected", "--dry-run", "--json").output;
    expect(JSON.parse(preview())).toMatchObject({ suites: 0 });
    const team = path.join(home, "team");
    const manifest = path.join(team, "pack.yaml");
    writeFileSync(manifest, readFileSync(manifest, "utf-8").replace('"runs":2', '"runs":3'));
    git(team, ["commit", "-am", "Increase repetitions"]);
    expect(JSON.parse(preview())).toMatchObject({ suites: 0 });
    git(dir, ["pull", "-q", team]);
    expect(JSON.parse(preview())).toMatchObject({ suites: 0 });
    const file = path.join(dir, "secret-case.json");
    writeFileSync(file, readFileSync(file, "utf-8").replace("request", "edit"));
    expect(JSON.parse(preview())).toMatchObject({ localCollections: 1, repetitions: 3, suites: 1 });
  }, 30_000);

  it("a personal collection can follow the latest commit or return to a fixed one", () => {
    const { collection, home, root, run } = setup();
    const rev = collection("personal");
    expect(run(root, "add", "reader/extra").code).toBe(0);
    git(path.join(home, "personal"), ["commit", "--allow-empty", "-m", "Newer"]);
    const latest = git(path.join(home, "personal"), ["rev-parse", "HEAD"]);
    const preview = () => run(root, "all", "--dry-run", "--json").output;
    expect(JSON.parse(preview())).toMatchObject({ latest: [latest], suites: 1 });
    expect(run(root, "add", "reader/extra", "--rev", rev).code).toBe(0);
    expect(JSON.parse(preview())).not.toHaveProperty("latest");
  }, 30_000);

  it("selects an eval-only edit offline before and after commit, unless pinned", () => {
    const { collection, home, root, run, shared, sibling, ssh } = setup();
    shared(collection("team"));
    const dir = sibling();
    const file = path.join(dir, "secret-case.json");
    const preview = (...args: string[]) => run(root, "affected", "--dry-run", "--json", ...args);
    const pinned = preview("--pinned");
    expect(JSON.parse(pinned.output)).toMatchObject({ suites: 0 });
    renameSync(ssh, path.join(home, "disabled"));
    writeFileSync(file, readFileSync(file, "utf-8").replace("request", "edit"));
    const edited = preview();
    expect(JSON.parse(edited.output)).toMatchObject({ cases: 1, localCollections: 1, suites: 1 });
    git(dir, ["add", "."]);
    expect(preview()).toStrictEqual(edited);
    git(dir, ["commit", "-m", "Update case"]);
    expect(preview()).toStrictEqual(edited);
    expect(preview("--pinned")).toStrictEqual(pinned);
  }, 30_000);

  it("pairs by full branch across unrelated worktree paths and isolates unmatched edits", () => {
    const { collection, home, root, run, shared, sibling } = setup();
    shared(collection("team"));
    const dir = sibling();
    const project = path.join(home, "sessions", "project", "topic");
    const matching = path.join(home, "elsewhere", "uuid");
    git(root, ["worktree", "add", "-b", "feature/topic", project]);
    git(dir, ["worktree", "add", "-b", "bugfix/topic", matching]);
    writeFileSync(path.join(dir, "pack.yaml"), "invalid");

    const preview = () => run(project, "affected", "--dry-run", "--json").output;

    expect(JSON.parse(preview())).toMatchObject({ skippedLocal: 1, suites: 0 });
    git(matching, ["branch", "-m", "feature/topic"]);
    writeFileSync(
      path.join(matching, "controls.json"),
      '[{"case":1,"answer":"test","mustFail":[]}]'
    );
    expect(JSON.parse(preview())).toMatchObject({ localCollections: 1, suites: 1 });
    git(project, ["switch", "--detach"]);
    expect(JSON.parse(preview())).toMatchObject({ skippedLocal: 1, suites: 0 });
  }, 30_000);

  it("keeps old exports pinned and identifies changed personal suites for newer readers", () => {
    const { collection, env, home, root, run, shared, sibling } = setup();
    shared(collection("team"));
    const rev = collection("personal");
    const dir = sibling("personal", "reader/extra");
    const file = "secret-case.json";
    writeFileSync(
      path.join(dir, file),
      readFileSync(path.join(dir, file), "utf-8").replace("request", "local")
    );
    expect(run(root, "add", "reader/extra", "--rev", rev).code).toBe(0);

    function snapshot(name: string, ...options: string[]) {
      const out = path.join(home, name);
      const result = run(root, "export", "--output", out, ...options);
      const receipt: unknown = JSON.parse(result.output);

      return {
        local: readFileSync(path.join(out, "1", file), "utf-8").includes("local"),
        receipt
      };
    }

    const pinned = { local: false, receipt: { collections: 2, version: 1 } };
    expect(snapshot("legacy")).toStrictEqual(pinned);
    env.MTS_EVALS_EXPORT_LOCAL = "1";
    expect(snapshot("new")).toStrictEqual({
      local: true,
      receipt: { collections: 2, local: [{ changed: [0], index: 1 }], version: 1 }
    });
    expect(snapshot("forced", "--pinned")).toStrictEqual(pinned);
    env.MTS_EVALS_PINNED = "1";
    expect(snapshot("script")).toStrictEqual(pinned);
  }, 30_000);

  it("uses newer pins for clean stale clones and refuses to hide conflicting local edits", () => {
    const { collection, home, root, run, shared, sibling } = setup();
    collection("team");
    const upstream = path.join(home, "team");
    writeFileSync(path.join(upstream, ".env.example"), "MODEL=example");
    git(upstream, ["add", ".env.example"]);
    git(upstream, ["commit", "-m", "Document the environment"]);
    const dir = sibling();
    const manifest = path.join(upstream, "pack.yaml");
    writeFileSync(manifest, readFileSync(manifest, "utf-8").replace('"runs":2', '"runs":3'));
    git(upstream, ["commit", "-am", "Increase repetitions"]);
    shared(git(upstream, ["rev-parse", "HEAD"]));
    const preview = (...args: string[]) => run(root, "all", "--dry-run", "--json", ...args);
    const pinned = preview("--pinned");
    expect(JSON.parse(pinned.output)).toMatchObject({ repetitions: 3 });
    expect(preview()).toStrictEqual(pinned);
    writeFileSync(path.join(dir, ".env.example"), "MODEL=edited");
    unavailable(preview(), "--pinned");
    git(dir, ["restore", ".env.example"]);
    writeFileSync(path.join(dir, "controls.json"), "[]");
    unavailable(preview(), "--pinned");
    expect(preview("--pinned")).toStrictEqual(pinned);
  }, 30_000);

  it("loads new case files only from the registered origin and refuses ignored or linked data", () => {
    const { collection, root, run, shared, sibling } = setup();
    shared(collection("team"));
    const dir = sibling();
    const manifest = path.join(dir, "pack.yaml");
    const original = path.join(dir, "secret-case.json");
    const added = path.join(dir, "new.json");
    writeFileSync(added, readFileSync(original));
    writeFileSync(
      manifest,
      readFileSync(manifest, "utf-8").replace("secret-case.json", "new.json")
    );
    const preview = () => run(root, "affected", "--dry-run", "--json");
    expect(JSON.parse(preview().output)).toMatchObject({ localCollections: 1, suites: 1 });
    const updated = readFileSync(manifest, "utf-8");
    writeFileSync(path.join(dir, ".env.example"), readFileSync(original));
    writeFileSync(manifest, updated.replace("new.json", ".env.example"));
    unavailable(preview(), "unsafe");
    writeFileSync(manifest, updated);
    writeFileSync(path.join(dir, ".gitignore"), "new.json");
    unavailable(preview(), "unsafe");
    unlinkSync(path.join(dir, ".gitignore"));
    unlinkSync(added);
    symlinkSync(original, added);
    unavailable(preview(), "unsafe");
    git(dir, ["remote", "set-url", "origin", "git@github.com:other/checks.git"]);
    expect(JSON.parse(preview().output)).toMatchObject({ suites: 0 });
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

    const preview = (...args: string[]) =>
      run(worktree, "affected", "--dry-run", "--json", ...args).output;

    expect(JSON.parse(preview())).toMatchObject({ suites: 0 });
    expect(JSON.parse(preview("--suite", "hidden-personal"))).toMatchObject({ suites: 0 });
    writeFileSync(path.join(worktree, "skills/write.md"), "edited guidance");
    expect(JSON.parse(preview())).toMatchObject({ cases: 2, repetitions: 4, suites: 2 });
    expect(JSON.parse(preview("--suite", "hidden-personal"))).toMatchObject({
      cases: 1,
      repetitions: 2,
      suites: 1
    });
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
    // GitKraken leaves a .git directory that holds only its own config.
    mkdirSync(path.join(home, ".git/gk"), { recursive: true });
    writeFileSync(path.join(home, ".git/gk/config"), "");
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

  it("calibrates only the selected suite and exits 1 when one repetition fails", async () => {
    const { collection, env, root, run, shared } = setup();
    shared(collection("team"));
    expect(run(root, "add", "reader/extra", "--rev", collection("personal")).code).toBe(0);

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

    const child = Bun.spawn(
      [process.execPath, cli, "all", "--suite", "hidden-personal", "--json"],
      {
        cwd: root,
        env,
        stderr: "pipe"
      }
    );

    const [code, output, errors] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text()
    ]);

    expect(api.requests[0]).toContain("wrong personal");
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
