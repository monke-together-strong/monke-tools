import { existsSync, symlinkSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { rewriteManagedEnvFiles, seedWorktreeFiles } from "../src/env.ts";
import type { AppConfig, RepoConfig } from "../src/types.ts";
import { makeTempDir, read, write } from "./helpers.ts";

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
    expect(existsSync(path.join(worktreeRoot, ".git/.env"))).toBeFalsy();
    expect(existsSync(path.join(worktreeRoot, ".monke/.env.generated"))).toBeFalsy();
    expect(existsSync(path.join(worktreeRoot, "node_modules/example/.env"))).toBeFalsy();
    expect(existsSync(path.join(worktreeRoot, "linked-apps/api/.env.local"))).toBeFalsy();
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

  it("fails rewriteManagedEnvFiles when a mapped target is missing", () => {
    const sandbox = makeTempDir("env-missing");
    write(sandbox, "app/.env.local", "PORT=3000\n");

    expect(() => {
      rewriteAppEnv(sandbox, new Map([["DATABASE_URL", 12_000]]));
    }).toThrow(/Missing mapped env vars/u);
  });

  it("rejects malformed or portless values in rewriteManagedEnvFiles", () => {
    const sandbox = makeTempDir("env-invalid");
    write(
      sandbox,
      "app/.env.local",
      "DATABASE_URL=postgres://localhost/app\nBROKEN=localhost:5432\n"
    );

    expect(() => {
      rewriteAppEnv(sandbox, new Map([["DATABASE_URL", 12_000]]));
    }).toThrow(/Expected explicit port/u);

    expect(() => {
      rewriteAppEnv(sandbox, new Map([["BROKEN", 12_001]]));
    }).toThrow(/Unsupported env value/u);
  });

  it("redacts invalid managed env values in rewriteManagedEnvFiles errors", () => {
    const sandbox = makeTempDir("env-redacted-invalid");
    const envPath = path.join(sandbox, "app/.env.local");
    const unsupportedValue = "fake_token_without_scheme_123";
    const malformedDsn = "postgres://fake_user:fake_password@[::1:5432/app";
    write(
      sandbox,
      "app/.env.local",
      `API_TOKEN=${unsupportedValue}
DATABASE_URL=${malformedDsn}
`
    );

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

function captureThrowMessage(action: () => void) {
  try {
    action();
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }

  throw new Error("Expected action to throw");
}
