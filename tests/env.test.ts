import { existsSync, symlinkSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  rewriteManagedEnvFiles,
  seedWorktreeFiles,
  syncRootEnvFileWithRemovals
} from "../src/env.ts";
import type { AppConfig, RepoConfig } from "../src/types.ts";
import { captureThrowMessage, makeTempDir, read, write } from "./helpers.ts";

describe("environment rewriting", () => {
  it("discovers env and local agent files with seedWorktreeFiles while pruning managed and dependency trees", () => {
    const sandbox = makeTempDir("env-seed-discovery");
    const sourceRoot = path.join(sandbox, "source");
    const worktreeRoot = path.join(sandbox, "worktree");
    write(sourceRoot, ".env", "ROOT=1\n");
    write(sourceRoot, "apps/api/.env.local", "APP=1\n");
    write(sourceRoot, "CLAUDE.local.md", "claude\n");
    write(sourceRoot, "apps/api/AGENTS.override.md", "codex\n");
    write(sourceRoot, ".claude/settings.local.json", "{}\n");
    write(sourceRoot, "PR.md", "pr\n");
    write(sourceRoot, "monke.yml", "apps: {}\n");
    write(sourceRoot, ".git/.env", "GIT=1\n");
    write(sourceRoot, ".monke/.env.generated", "MONKE=1\n");
    write(sourceRoot, "node_modules/example/.env", "DEPENDENCY=1\n");
    symlinkSync(path.join(sourceRoot, "apps"), path.join(sourceRoot, "linked-apps"));

    seedWorktreeFiles(repoConfig(sourceRoot), worktreeRoot);

    expect(read(worktreeRoot, ".env")).toBe("ROOT=1\n");
    expect(read(worktreeRoot, "apps/api/.env.local")).toBe("APP=1\n");
    expect(read(worktreeRoot, "CLAUDE.local.md")).toBe("claude\n");
    expect(read(worktreeRoot, "apps/api/AGENTS.override.md")).toBe("codex\n");
    expect(read(worktreeRoot, ".claude/settings.local.json")).toBe("{}\n");
    expect(read(worktreeRoot, "PR.md")).toBe("pr\n");
    expect(read(worktreeRoot, "monke.yml")).toBe("apps: {}\n");
    expect(existsSync(path.join(worktreeRoot, ".git/.env"))).toBe(false);
    expect(existsSync(path.join(worktreeRoot, ".monke/.env.generated"))).toBe(false);
    expect(existsSync(path.join(worktreeRoot, "node_modules/example/.env"))).toBe(false);
    expect(existsSync(path.join(worktreeRoot, "linked-apps/api/.env.local"))).toBe(false);
  });

  it("updates numeric values, urls, dsns, and duplicate active assignments with rewriteManagedEnvFiles", () => {
    const sandbox = makeTempDir("env-rewrite");
    write(
      sandbox,
      "app/.env.local",
      `# prelude
PORT=3000
DATABASE_URL="postgres://user:pass@localhost:5432/app" # inline
DATABASE_URL='postgres://user:pass@localhost:5432/app-two'
API_URL=http://localhost:8080/path?x=1
IGNORED=keep
# DATABASE_URL=postgres://localhost:9999/ignored
`
    );

    rewriteAppEnv(
      sandbox,
      new Map([
        ["PORT", 11_000],
        ["DATABASE_URL", 11_001],
        ["API_URL", 11_002]
      ])
    );

    expect(read(sandbox, "app/.env.local")).toBe(`# prelude
PORT=11000
DATABASE_URL="postgres://user:pass@localhost:11001/app" # inline
DATABASE_URL='postgres://user:pass@localhost:11001/app-two'
API_URL=http://localhost:11002/path?x=1
IGNORED=keep
# DATABASE_URL=postgres://localhost:9999/ignored
`);
  });

  it("removes and rewrites empty root values in a CRLF file", () => {
    const sandbox = makeTempDir("env-root-empty-crlf");
    write(sandbox, ".env", "SLOT_ID=\r\nAPI_PORT=\r\nKEEP=ok\r\n");

    syncRootEnvFileWithRemovals(sandbox, [{ env: "API_PORT", value: "10000" }], ["SLOT_ID"]);

    expect(read(sandbox, ".env")).toBe("API_PORT=10000\nKEEP=ok\r\n");
  });

  it("keeps inline comments separate from values with syncRootEnvFileWithRemovals", () => {
    const sandbox = makeTempDir("env-root-comments");
    write(
      sandbox,
      ".env",
      `API_PORT=3000 # api port
WEB_PORT="3001"\t# web port
EMPTY_PORT= # assigned by Monke
PLACEHOLDER_PORT=#placeholder
KEEP=1 # untouched
`
    );

    syncRootEnvFileWithRemovals(sandbox, [
      { env: "API_PORT", value: "10000" },
      { env: "WEB_PORT", value: "10001" },
      { env: "EMPTY_PORT", value: "10002" },
      { env: "PLACEHOLDER_PORT", value: "10003" }
    ]);

    expect(read(sandbox, ".env")).toBe(`API_PORT=10000 # api port
WEB_PORT=10001\t# web port
EMPTY_PORT=10002 # assigned by Monke
PLACEHOLDER_PORT=10003 #placeholder
KEEP=1 # untouched
`);
  });

  it("redacts invalid managed env values in rewriteManagedEnvFiles errors", () => {
    const sandbox = makeTempDir("env-redacted-invalid");
    const envPath = path.join(sandbox, "app/.env.local");
    const unsupportedValue = "localhost:5432";
    const portless = "postgres://fake_user:secret@localhost/app";
    const malformedDsn = "postgres://fake_user:fake_password@[::1:5432/app";
    write(
      sandbox,
      "app/.env.local",
      `API_TOKEN=${unsupportedValue}
DATABASE_URL=${malformedDsn}
PORTLESS=${portless}
`
    );

    const portlessMessage = captureThrowMessage(() => {
      rewriteAppEnv(sandbox, new Map([["PORTLESS", 12_002]]));
    });

    expect(portlessMessage).toContain(`Expected explicit port at ${envPath}:PORTLESS`);
    expect(portlessMessage).toContain(`<redacted length=${portless.length}>`);
    expect(portlessMessage).not.toContain("secret");

    const unsupportedMessage = captureThrowMessage(() => {
      rewriteAppEnv(sandbox, new Map([["API_TOKEN", 12_000]]));
    });

    expect(unsupportedMessage).toContain(`Unsupported env value at ${envPath}:API_TOKEN`);
    expect(unsupportedMessage).toContain(`<redacted length=${unsupportedValue.length}>`);
    expect(unsupportedMessage).not.toContain(unsupportedValue);

    const malformedMessage = captureThrowMessage(() => {
      rewriteAppEnv(sandbox, new Map([["DATABASE_URL", 12_001]]));
    });

    expect(malformedMessage).toContain(`Malformed URL or DSN at ${envPath}:DATABASE_URL`);
    expect(malformedMessage).toContain(`<redacted length=${malformedDsn.length}>`);
    expect(malformedMessage).not.toContain(malformedDsn);
    expect(malformedMessage).not.toContain("fake_password");
  });
});

function repoConfig(sourceRoot: string, appsInOrder: AppConfig[] = []): RepoConfig {
  return {
    appsInOrder,
    configPath: path.join(sourceRoot, "monke.yml"),
    externalInOrder: [],
    externalMappingsInOrder: [],
    localPortOrder: [],
    resourceCommandsInOrder: [],
    resourceValuesInOrder: [],
    seedPaths: [],
    sourceRoot
  };
}

/** Rewrite `app/.env.local` in place, mapping each env name to a same-named port key. */
function rewriteAppEnv(root: string, ports: Map<string, number>) {
  const app: AppConfig = {
    absoluteAppPath: path.join(root, "app"),
    label: "app",
    localMappings: [...ports.keys()].map((env) => ({
      portKey: env,
      targetApp: "app",
      targetEnv: env
    })),
    relativeEnvFile: ".env.local"
  };

  rewriteManagedEnvFiles(repoConfig(root, [app]), root, ports, []);
}
