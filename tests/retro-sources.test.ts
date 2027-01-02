import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { runCliAsync } from "../src/index.ts";
import { makeTempDir } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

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

  async function read(args: string[], monkeHome = home) {
    let output = "";
    await runCliAsync(
      ["retro", ...args],
      createTestRuntime({
        cwd,
        env: { MONKE_HOME: monkeHome },
        onStdout(text) {
          output += text;
        }
      })
    );

    return output.trim();
  }

  function run(args: string[], input: unknown[]) {
    const result = Bun.spawnSync([process.execPath, "--no-env-file", entry, "retro", ...args], {
      cwd,
      env: { ...process.env, MONKE_HOME: home },
      stdin: Buffer.from(JSON.stringify(input))
    });

    return {
      code: result.exitCode,
      stderr: result.stderr.toString(),
      stdout: result.stdout.toString().trim()
    };
  }

  return { cwd, file, guide, home, read, register, root, run, source };
}

describe("mt retro", () => {
  it("rejects parse errors without terminating the caller", async () => {
    const { read } = fixture();
    await expect(read(["guide"])).rejects.toThrow("missing required argument 'scope'");
    await expect(read(["sources", "h1", "--unknown"])).rejects.toThrow("unknown option");
    await expect(read(["sources", "h1"])).resolves.toContain('"host":"h1"');
  });

  it("discovers only owner registrations and opens guides separately", async () => {
    const { cwd, guide, read, register, source } = fixture();
    writeFileSync(path.join(cwd, "sources.json"), "invalid");
    expect(JSON.parse(await read(["sources", "h1"]))).toStrictEqual({
      coverage: [],
      gaps: [],
      host: "h1",
      sources: []
    });
    const optional = { ...source, activation: "on-request", id: "other", scope: "s2" };
    register({ guide, id: source.id, scope: source.scope }, { ...optional, guide });
    const inventory = await read(["sources", "h1"]);
    expect(JSON.parse(inventory)).toStrictEqual({
      coverage: [],
      gaps: [],
      host: "h1",
      sources: [source, optional]
    });
    await expect(read(["guide", "s1"])).resolves.toBe(guide);
    await expect(read(["guide", "s2"])).rejects.toThrow("Source guide unavailable");
    await expect(read(["guide", "s2", "--requested"])).resolves.toBe(guide);
  });

  it("uses the route ID when the registration omits a scope and reports only known failures", async () => {
    const { guide, read, register, run } = fixture();
    register({ activation: "on-request", guide, id: "messages" }, { guide: "bad", id: "archive" });
    const host: unknown = JSON.parse(await read(["sources", "h1"]));
    const result = run(["plan", end, "--requested", "messages", "archive"], [host]);
    expect(JSON.parse(result.stdout)).toMatchObject({
      gaps: [{ host: "h1", reason: "invalid registration", scope: "archive" }],
      selected: [{ host: "h1", scope: "messages" }]
    });
    await expect(read(["guide", "messages", "--requested"])).resolves.toBe(guide);
  });

  it("rejects unsafe files, ambiguous registrations and relative home overrides without echoing contents", async () => {
    const { file, guide, home, read, register, source } = fixture();
    const valid = { ...source, guide };
    register(
      valid,
      { ...valid, command: "private sample", scope: "s2" },
      { ...source, guide: "relative.md", scope: "s3" }
    );
    const inventory = await read(["sources", "h1"]);
    expect(JSON.parse(inventory)).toMatchObject({
      gaps: [{ scope: "s2" }, { scope: "s3" }],
      sources: [source]
    });
    expect(inventory).not.toContain("private sample");
    register(valid, valid);
    await expect(read(["guide", "s1"])).rejects.toThrow("Source guide unavailable");
    register(valid);
    await expect(read(["sources", "h1"], ".monke")).rejects.toThrow("absolute Monke home");
    chmodSync(file, 0o644);
    expect(JSON.parse(await read(["sources", "h1"]))).toMatchObject({
      gaps: [{ reason: "invalid registry" }],
      sources: []
    });
    chmodSync(file, 0o600);
    const link = path.join(home, "alias.md");
    symlinkSync(guide, link);
    register({ ...valid, guide: link });
    await expect(read(["guide", "s1"])).rejects.toThrow("Unsafe Retro Sweep file");
    register({ ...valid, guide: path.join(home, "gone.md") });
    await expect(read(["guide", "s1"])).rejects.toThrow("Source guide unavailable");
  });

  it("plans each scope once across hosts and resumes only the newly visible interval", async () => {
    const { guide, read, register, root, run, source } = fixture();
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
    const local: unknown = JSON.parse(await read(["sources", "h1"]));
    const second = fixture();
    second.register(
      { ...source, guide: second.guide },
      { ...source, guide: second.guide, scope: "s3" }
    );
    const remote: unknown = JSON.parse(await second.read(["sources", "h2"]));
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
        { reason: "not found on reachable hosts", scope: "s4" }
      ],
      selected: [{ scope: "s1" }, { scope: "s2", start }, { scope: "s3" }]
    });
  });

  it("keeps a malformed checkpoint local to its scope and holds an explicit backfill open", async () => {
    const { guide, read, register, root, run, source } = fixture();
    register({ ...source, guide }, { ...source, guide, scope: "s2" });
    writeFileSync(
      path.join(root, "reports", "2027-01-01T21-00-00Z-retro-sweep.md"),
      `Source coverage: s1 complete through ${start} checked through ${cutoff}\nSource coverage: s2 complete through ${cutoff}\n`
    );
    const local: unknown = JSON.parse(await read(["sources", "h1"]));
    expect(JSON.parse(run(["plan", end, "--start", start], [local]).stdout)).toMatchObject({
      gaps: [{ host: "h1", reason: "invalid checkpoint", scope: "s1" }],
      selected: [{ heldStart: start, scope: "s2", start }]
    });
  });

  it("keeps earlier holds across hosts until an exhaustive review covers them", async () => {
    const local = fixture();
    const peer = fixture();
    local.register({ ...local.source, guide: local.guide });
    const earlier = "2026-12-20T00:00:00Z";
    const later = "2026-12-25T00:00:00Z";
    const before = "2026-12-31T00:00:00Z";
    const recent = "2027-01-01T00:00:00Z";

    function report(root: string, at: string, line: string) {
      const stamp = at.replaceAll(":", "-");
      writeFileSync(
        path.join(root, "reports", `${stamp}-retro-sweep.md`),
        `Source coverage: s1 ${line}\n`
      );
    }

    async function expectWindow(heldStart: string, routine: string, reverse = false) {
      const hosts: unknown[] = [
        JSON.parse(await local.read(["sources", "h1"])),
        JSON.parse(await peer.read(["sources", "h2"]))
      ];

      const result = local.run(["plan", end], reverse ? hosts.toReversed() : hosts);
      expect(result.code).toBe(0);

      expect(JSON.parse(result.stdout)).toMatchObject({
        selected: [{ heldStart, start: routine }]
      });
    }

    report(local.root, before, `held start ${earlier} checked through ${before}`);
    report(peer.root, recent, `held start ${later} checked through ${recent}`);
    await expectWindow(earlier, recent);
    await expectWindow(earlier, recent, true);

    const ordinary = "2027-01-01T01:00:00Z";
    report(peer.root, ordinary, `complete through ${ordinary}`);
    await expectWindow(earlier, ordinary);

    report(peer.root, start, `complete through ${start} from ${later}`);
    await expectWindow(earlier, start);

    report(peer.root, cutoff, `complete through ${cutoff} from ${earlier}`);
    await expectWindow(cutoff, cutoff);

    const resumed = "2027-01-01T22:00:00Z";
    report(peer.root, resumed, `held start ${cutoff} checked through ${resumed}`);
    await expectWindow(cutoff, resumed);
  });

  it("uses the newest checkpoint even when the previous sweep ran on another host", async () => {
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
      JSON.parse(await remote.read(["sources", "h2"])),
      JSON.parse(await local.read(["sources", "h1"]))
    ];

    expect(JSON.parse(local.run(["plan", end], hosts).stdout)).toMatchObject({
      selected: [{ heldStart: start, host: "h2", scope: "s1", start: cutoff }]
    });
    const inventory = { coverage: [], gaps: [], host: "h2", sources: [] };
    expect(local.run(["plan", end], [inventory]).code).toBe(0);
    const invalid = local.run(["plan", end], [{ ...inventory, private: "sensitive" }]);
    expect(invalid.code).toBe(1);
    expect(invalid.stdout + invalid.stderr).not.toContain("sensitive");
  });
});
