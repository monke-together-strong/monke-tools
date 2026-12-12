import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { loadResolvedGraph } from "../src/config.ts";
import { createRuntime } from "../src/runtime.ts";
import { captureThrowMessage, createFiles, createRepo, makeTempDir, write } from "./helpers.ts";

describe("configuration", () => {
  it("resolves ordered Seed paths and local and external port mappings in dependency order", () => {
    const sandbox = makeTempDir("config-valid");

    const depRoot = createRepo(path.join(sandbox, "dep"), {
      "monke.yml": `apps:
  db:
    path: services/db
    envFile: .env.local
    mappings:
      - port: DEP_POSTGRES_PORT
        env: PORT
`,
      "services/db/.env.local": "PORT=5432\n"
    });

    const root = createFiles(path.join(sandbox, "root"), {
      "..api/..env": "PORT=3000\n",
      "apps/consumer/.env.local": "DATABASE_URL=postgres://localhost:5432/app\n",
      "apps/web/.env.local": "API_URL=http://localhost:3000\n",
      "monke.yml": `seedPaths:
  - scripts/bootstrap.sh
  - ..seed
  - apps/frostbite-crawler/data/sessions
apps:
  api:
    path: ..api
    envFile: ..env
    mappings:
      - port: API_PORT
        env: PORT
  web:
    path: apps/web
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: API_URL
  consumer:
    path: apps/consumer
    envFile: .env.local
    mappings: []
external:
  dep:
    path: ../dep
    pathEnv: DEP_DIR
    mappings:
      - port: DEP_POSTGRES_PORT
        app: consumer
        env: DATABASE_URL
`
    });

    const graph = loadResolvedGraph(createRuntime({ cwd: root }), root);

    expect(graph.reposInMaterializationOrder.map((repo) => repo.sourceRoot)).toStrictEqual([
      depRoot,
      root
    ]);
    const repo = graph.reposByRoot.get(root);
    expect(repo?.localPortOrder).toStrictEqual(["API_PORT"]);
    expect(repo?.appsInOrder.flatMap((app) => app.localMappings)).toStrictEqual([
      { portKey: "API_PORT", targetApp: "api", targetEnv: "PORT" },
      { portKey: "API_PORT", targetApp: "web", targetEnv: "API_URL" }
    ]);
    expect(repo?.externalMappingsInOrder).toStrictEqual([
      { portKey: "DEP_POSTGRES_PORT", targetApp: "consumer", targetEnv: "DATABASE_URL" }
    ]);
    expect(repo?.externalInOrder[0]?.pathEnv).toBe("DEP_DIR");
    expect(repo?.bootstrapCommand).toBeUndefined();
    expect(repo?.appsInOrder.find((app) => app.label === "api")?.absoluteAppPath).toBe(
      path.join(root, "..api")
    );
    expect(repo?.appsInOrder.find((app) => app.label === "api")?.relativeEnvFile).toBe("..env");
    expect(repo?.seedPaths).toStrictEqual([
      "scripts/bootstrap.sh",
      "..seed",
      "apps/frostbite-crawler/data/sessions"
    ]);
  });

  it("reports invalid commands, Seed list and dependency pathEnv fields together", () => {
    const root = makeTempDir("config-invalid-fields");
    write(
      root,
      "monke.yml",
      `bootstrapCommand: { nested: nope }
cleanupCommand: ""
seedPaths: not-a-list
external:
  missing:
    path: ../db
    mappings: [{ port: DB_PORT, app: api, env: DB_URL }]
  lowercase:
    path: ../web
    pathEnv: web_dir
    mappings: [{ port: WEB_PORT, app: api, env: WEB_URL }]
`
    );

    const message = captureThrowMessage(() => {
      loadResolvedGraph(createRuntime(), root);
    });

    expect(message).toContain("bootstrapCommand: must be a non-empty string");
    expect(message).toContain("cleanupCommand: must be a non-empty string");
    expect(message).toContain("seedPaths: must be an array");
    expect(message).toContain("external.missing.pathEnv: must be an uppercase env name");
    expect(message).toContain("external.lowercase.pathEnv: must be an uppercase env name");
  });

  it.each([
    {
      expected: /bootstrapCommand.*non-empty string/u,
      name: "empty bootstrapCommand",
      prefix: 'bootstrapCommand: "   "'
    },
    {
      expected: /seedPaths\[0\].*must resolve inside/u,
      name: "seedPaths that escape the repo root",
      prefix: "seedPaths:\n  - ../shared/sessions"
    },
    {
      expected: /Duplicate Seed path/u,
      name: "duplicate normalized seedPaths",
      prefix:
        "seedPaths:\n  - apps/frostbite-crawler/data/sessions\n  - apps/frostbite-crawler/data/../data/sessions"
    },
    {
      expected: /Seed path "." is not allowed/u,
      name: "seedPaths that point at the repo root",
      prefix: "seedPaths:\n  - ."
    },
    {
      expected: /Seed path "." is not allowed/u,
      name: "seedPaths normalizing to the repo root",
      prefix: "seedPaths:\n  - apps/.."
    }
  ])("rejects $name in loadResolvedGraph", ({ expected, prefix }) => {
    const root = makeTempDir("config-invalid-repo");
    write(root, "monke.yml", prefix);
    expect(() => loadResolvedGraph(createRuntime(), root)).toThrow(expected);
  });

  it("rejects duplicate external pathEnv names in loadResolvedGraph", () => {
    const sandbox = makeTempDir("config-duplicate-pathenv");
    createRepo(path.join(sandbox, "dep-a"), {
      "monke.yml": `apps:
  a:
    path: services/a
    envFile: .env.local
    mappings:
      - port: DEP_A_PORT
        env: PORT
`,
      "services/a/.env.local": "PORT=5432\n"
    });
    createRepo(path.join(sandbox, "dep-b"), {
      "monke.yml": `apps:
  b:
    path: services/b
    envFile: .env.local
    mappings:
      - port: DEP_B_PORT
        env: PORT
`,
      "services/b/.env.local": "PORT=6432\n"
    });

    const root = createFiles(path.join(sandbox, "root"), {
      "apps/api/.env.local":
        "DATABASE_URL=postgres://localhost:5432/app\nCACHE_URL=redis://localhost:6432/0\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings: []
external:
  dep-a:
    path: ../dep-a
    pathEnv: SHARED_DEP_DIR
    mappings:
      - port: DEP_A_PORT
        app: api
        env: DATABASE_URL
  dep-b:
    path: ../dep-b
    pathEnv: SHARED_DEP_DIR
    mappings:
      - port: DEP_B_PORT
        app: api
        env: CACHE_URL
`
    });

    expect(() => loadResolvedGraph(createRuntime({ cwd: root }), root)).toThrow(
      /Duplicate external pathEnv SHARED_DEP_DIR/u
    );
  });

  it("rejects duplicate rewrite targets in loadResolvedGraph", () => {
    const sandbox = makeTempDir("config-duplicate-targets");

    createRepo(path.join(sandbox, "dep"), {
      "monke.yml": `apps:
  db:
    path: services/db
    envFile: .env.local
    mappings:
      - port: DEP_POSTGRES_PORT
        env: PORT
`,
      "services/db/.env.local": "PORT=5432\n"
    });

    const root = createFiles(path.join(sandbox, "root"), {
      "apps/api/.env.local": "PORT=3000\nDATABASE_URL=postgres://localhost:5432/app\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: DATABASE_URL
external:
  dep:
    path: ../dep
    pathEnv: DEP_DIR
    mappings:
      - port: DEP_POSTGRES_PORT
        app: api
        env: DATABASE_URL
`
    });

    expect(() => loadResolvedGraph(createRuntime({ cwd: root }), root)).toThrow(
      /Duplicate rewrite target/u
    );
  });

  it("rejects direct dependency references to non-local ports in loadResolvedGraph", () => {
    const sandbox = makeTempDir("config-direct-only");

    createRepo(path.join(sandbox, "leaf"), {
      "monke.yml": `apps:
  leaf:
    path: services/leaf
    envFile: .env.local
    mappings:
      - port: LEAF_PORT
        env: PORT
`,
      "services/leaf/.env.local": "PORT=9000\n"
    });

    createRepo(path.join(sandbox, "dep"), {
      "monke.yml": `apps:
  dep:
    path: services/dep
    envFile: .env.local
    mappings:
      - port: DEP_PORT
        env: PORT
external:
  leaf:
    path: ../leaf
    pathEnv: LEAF_DIR
    mappings:
      - port: LEAF_PORT
        app: dep
        env: LEAF_URL
`,
      "services/dep/.env.local": "PORT=5432\nLEAF_URL=http://localhost:9000\n"
    });

    const root = createFiles(path.join(sandbox, "root"), {
      "apps/api/.env.local": "DATABASE_URL=postgres://localhost:5432/app\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings: []
external:
  dep:
    path: ../dep
    pathEnv: DEP_DIR
    mappings:
      - port: LEAF_PORT
        app: api
        env: DATABASE_URL
`
    });

    expect(() => loadResolvedGraph(createRuntime({ cwd: root }), root)).toThrow(
      /not owned locally/u
    );
  });

  it("rejects unused zero-port apps in loadResolvedGraph", () => {
    const sandbox = makeTempDir("config-unused-zero-port");

    const root = createFiles(path.join(sandbox, "root"), {
      "apps/api/.env.local": "PORT=3000\n",
      "apps/consumer/.env.local": "DATABASE_URL=postgres://localhost:5432/app\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
  consumer:
    path: apps/consumer
    envFile: .env.local
    mappings: []
`
    });

    expect(() => loadResolvedGraph(createRuntime({ cwd: root }), root)).toThrow(
      /has no Local mappings/u
    );
  });

  it("rejects duplicate local port keys across the resolved session graph in loadResolvedGraph", () => {
    const sandbox = makeTempDir("config-duplicate-port-keys");
    createRepo(path.join(sandbox, "dep"), {
      "monke.yml": `apps:
  db:
    path: services/db
    envFile: .env.local
    mappings:
      - port: SHARED_PORT
        env: PORT
`,
      "services/db/.env.local": "PORT=5432\n"
    });

    const root = createFiles(path.join(sandbox, "root"), {
      "apps/api/.env.local": "PORT=3000\n",
      "apps/consumer/.env.local": "DATABASE_URL=postgres://localhost:5432/app\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: SHARED_PORT
        env: PORT
  consumer:
    path: apps/consumer
    envFile: .env.local
    mappings: []
external:
  dep:
    path: ../dep
    pathEnv: DEP_DIR
    mappings:
      - port: SHARED_PORT
        app: consumer
        env: DATABASE_URL
`
    });

    expect(() => loadResolvedGraph(createRuntime({ cwd: root }), root)).toThrow(/owned by both/u);
  });

  it("rejects dependency cycles in loadResolvedGraph instead of returning cached partial config", () => {
    const sandbox = makeTempDir("config-cycle");
    const root = path.join(sandbox, "root");
    const dep = path.join(sandbox, "dep");

    createRepo(root, {
      "apps/api/.env.local": "PORT=3000\nDATABASE_URL=postgres://localhost:5432/app\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: .env.local
    mappings:
      - port: API_PORT
        env: PORT
external:
  dep:
    path: ../dep
    pathEnv: DEP_DIR
    mappings:
      - port: DEP_PORT
        app: api
        env: DATABASE_URL
`
    });

    createRepo(dep, {
      "apps/db/.env.local": "PORT=5432\nDATABASE_URL=postgres://localhost:3000/dep\n",
      "monke.yml": `apps:
  db:
    path: apps/db
    envFile: .env.local
    mappings:
      - port: DEP_PORT
        env: PORT
external:
  root:
    path: ../root
    pathEnv: ROOT_DIR
    mappings:
      - port: API_PORT
        app: db
        env: DATABASE_URL
`
    });

    expect(() => loadResolvedGraph(createRuntime({ cwd: root }), root)).toThrow(
      /Dependency cycle includes.*Update the external declarations in monke.yml/u
    );
  });

  it("rejects envFile paths that escape the app directory in loadResolvedGraph", () => {
    const sandbox = makeTempDir("config-envfile-escape");

    const root = createFiles(path.join(sandbox, "root"), {
      ".env.root": "DATABASE_URL=postgres://localhost:5432/root\n",
      "apps/api/.env.local": "PORT=3000\n",
      "monke.yml": `apps:
  api:
    path: apps/api
    envFile: ../../.env.root
    mappings:
      - port: DB_PORT
        env: DATABASE_URL
`
    });

    expect(() => loadResolvedGraph(createRuntime({ cwd: root }), root)).toThrow(
      /envFile.*must resolve inside/u
    );
  });
});
