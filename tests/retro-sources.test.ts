import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { makeTempDir } from "./helpers.ts";

const entry = path.resolve(import.meta.dirname, "../src/index.ts");
const start = "2027-01-01T19:00:00Z";
const cutoff = "2027-01-01T21:00:00Z";
const end = "2027-01-01T23:00:00Z";

function fixture() {
  const home = makeTempDir("sweep-home");
  const cwd = makeTempDir("unrelated-project");
  const root = path.join(home, "agent-retrospectives");
  const file = path.join(root, "sources.json");
  const guide = path.join(home, "SOURCE.md");
  mkdirSync(path.join(root, "reports"), { recursive: true });
  writeFileSync(guide, "read only");
  const source = { activation: "automatic", id: "messages", scope: "s1" };

  function register(...entries: object[]) {
    writeFileSync(file, JSON.stringify({ sources: entries, version: 1 }), { mode: 0o600 });
  }

  function run(args: string[], input: unknown[] = [], monkeHome = home) {
    const result = Bun.spawnSync([process.execPath, "--no-env-file", entry, "retro", ...args], {
      cwd,
      env: { ...process.env, MONKE_HOME: monkeHome },
      stdin: Buffer.from(JSON.stringify(input))
    });

    return {
      code: result.exitCode,
      stderr: result.stderr.toString(),
      stdout: result.stdout.toString().trim()
    };
  }

  return { cwd, file, guide, home, register, root, run, source };
}

describe("mt retro", () => {
  it("discovers only owner registrations and opens guides separately", () => {
    const { cwd, guide, register, run, source } = fixture();
    writeFileSync(path.join(cwd, "sources.json"), "invalid");
    expect(JSON.parse(run(["sources", "h1"]).stdout)).toStrictEqual({
      coverage: [],
      gaps: [],
      host: "h1",
      sources: []
    });
    const optional = { ...source, activation: "on-request", id: "other", scope: "s2" };
    register({ ...source, guide }, { ...optional, guide });
    const inventory = run(["sources", "h1"]);
    expect(inventory.code).toBe(0);
    expect(JSON.parse(inventory.stdout)).toStrictEqual({
      coverage: [],
      gaps: [],
      host: "h1",
      sources: [source, optional]
    });
    expect(run(["guide", "s1"]).stdout).toBe(guide);
    expect(run(["guide", "s2"]).code).toBe(1);
    expect(run(["guide", "s2", "--requested"]).stdout).toBe(guide);
  });

  it("rejects unsafe files, ambiguous registrations and relative home overrides without echoing contents", () => {
    const { file, guide, home, register, run, source } = fixture();
    const valid = { ...source, guide };
    register(
      valid,
      { ...valid, command: "private sample", scope: "s2" },
      { ...source, guide: "relative.md", scope: "s3" }
    );
    const inventory = run(["sources", "h1"]);
    expect(JSON.parse(inventory.stdout)).toMatchObject({
      gaps: [{ scope: "s2" }, { scope: "s3" }],
      sources: [source]
    });
    expect(inventory.stdout + inventory.stderr).not.toContain("private sample");
    register(valid, valid);
    expect(run(["guide", "s1"]).code).toBe(1);
    register(valid);
    expect(run(["sources", "h1"], [], ".monke").code).toBe(1);
    chmodSync(file, 0o644);
    expect(JSON.parse(run(["sources", "h1"]).stdout)).toMatchObject({
      gaps: [{ reason: "invalid registry" }],
      sources: []
    });
    chmodSync(file, 0o600);
    const link = path.join(home, "alias.md");
    symlinkSync(guide, link);
    register({ ...valid, guide: link });
    expect(run(["guide", "s1"]).code).toBe(1);
    register({ ...valid, guide: path.join(home, "gone.md") });
    expect(run(["guide", "s1"]).code).toBe(1);
  });

  it("plans each scope once across hosts and resumes only the newly visible interval", () => {
    const { guide, register, root, run, source } = fixture();
    register(
      { ...source, guide },
      { ...source, activation: "on-request", guide, id: "second", scope: "s2" }
    );
    const report = path.join(root, "reports", "2027-01-01T21-00-00Z-retro-sweep.md");
    writeFileSync(
      report,
      `# Retro sweep\nSource coverage: s1 held start ${start} checked through ${
        cutoff
      } (partial)\nSource coverage: s2 complete through ${start}\n`
    );
    writeFileSync(path.join(root, "reports", "2027-01-01T22-00-00Z-retro-sweep.md"), "# T3 only\n");
    const local: unknown = JSON.parse(run(["sources", "h1"]).stdout);
    const second = fixture();
    second.register(
      { ...source, guide: second.guide },
      { ...source, guide: second.guide, scope: "s3" }
    );
    const remote: unknown = JSON.parse(second.run(["sources", "h2"]).stdout);
    const hosts = [local, remote, { host: "h3", unavailable: true }];
    const result = run(["plan", end], hosts);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      gaps: [{ host: "h3", reason: "host unavailable" }],
      selected: [
        { end, heldStart: start, host: "h1", scope: "s1", start: cutoff },
        { end, host: "h2", scope: "s3", start: "2026-12-25T23:00:00.000Z" }
      ],
      skipped: [
        { reason: "on request", scope: "s2" },
        { reason: "duplicate", scope: "s1" }
      ]
    });
    const requested = run(["plan", end, "--requested", "s2", "s4"], hosts);
    expect(JSON.parse(requested.stdout)).toMatchObject({
      gaps: [
        { host: "h3", reason: "host unavailable" },
        { reason: "unregistered", scope: "s4" }
      ],
      selected: [{ scope: "s1" }, { scope: "s2", start }, { scope: "s3" }]
    });
  });

  it("keeps a malformed checkpoint local to its scope and holds an explicit backfill open", () => {
    const { guide, register, root, run, source } = fixture();
    register({ ...source, guide }, { ...source, guide, scope: "s2" });
    writeFileSync(
      path.join(root, "reports", "2027-01-01T21-00-00Z-retro-sweep.md"),
      `Source coverage: s1 complete through ${start} checked through ${cutoff}\nSource coverage: s2 complete through ${cutoff}\n`
    );
    const local: unknown = JSON.parse(run(["sources", "h1"]).stdout);
    expect(JSON.parse(run(["plan", end, "--start", start], [local]).stdout)).toMatchObject({
      gaps: [{ host: "h1", reason: "invalid checkpoint", scope: "s1" }],
      selected: [{ heldStart: start, scope: "s2", start }]
    });
  });

  it("uses the newest checkpoint even when the previous sweep ran on another host", () => {
    const local = fixture();
    const remote = fixture();
    remote.register({ ...remote.source, guide: remote.guide });
    writeFileSync(
      path.join(remote.root, "reports", "2027-01-01T19-00-00Z-retro-sweep.md"),
      `Source coverage: s1 complete through ${start}\n`
    );
    writeFileSync(
      path.join(local.root, "reports", "2027-01-01T21-00-00Z-retro-sweep.md"),
      `Source coverage: s1 held start ${start} checked through ${cutoff} (partial)\n`
    );
    writeFileSync(
      path.join(local.root, "reports", "2027-01-01T22-00-00Z-retro-sweep-evidence.md"),
      `Source coverage: s1 complete through ${end}\n`
    );

    const hosts: unknown[] = [
      JSON.parse(remote.run(["sources", "h2"]).stdout),
      JSON.parse(local.run(["sources", "h1"]).stdout)
    ];

    expect(JSON.parse(local.run(["plan", end], hosts).stdout)).toMatchObject({
      selected: [{ heldStart: start, host: "h2", scope: "s1", start: cutoff }]
    });
    expect(local.run(["plan", end], [{ host: "h2", private: "sensitive", sources: [] }]).code).toBe(
      1
    );
  });
});
