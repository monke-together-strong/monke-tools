import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { createTempDir } from "../packages/kit/src/temp.ts";

const cli = path.resolve(import.meta.dirname, "../packages/kit/src/cli/check-test-scripts.ts");

function check(cwd: string) {
  const result = Bun.spawnSync([process.execPath, cli], { cwd });

  return { code: result.exitCode, diagnostics: result.stderr.toString() };
}

describe("mts-check-test-scripts", () => {
  it("reports the unwrapped Bun command once at its definition, even after a wrapped command", async () => {
    await using repo = await createTempDir();

    const manifest = path.join(repo.path, "package.json");

    const scripts = {
      build: "bun build index.ts && bun install",
      ci: "bun run test",
      test: "mts-test-run -- bun test unit && CI=1 bun test --coverage"
    };

    await Bun.write(manifest, JSON.stringify({ scripts }));
    const result = check(repo.path);

    expect(result.code).toBe(1);
    expect(result.diagnostics.trim().split("\n")).toStrictEqual([
      'package.json: scripts.test (command 2): wrap "bun test" with mts-test-run --'
    ]);

    scripts.test = "mts-test-run -- bun test unit && CI=1 mts-test-run -- bun test --coverage";
    await Bun.write(manifest, JSON.stringify({ scripts }));
    expect(check(repo.path)).toStrictEqual({ code: 0, diagnostics: "" });
  });

  it("checks declared packages and excludes scripts that delegate, build, print, or show reports", async () => {
    await using repo = await createTempDir();

    const writePackage = (dir: string, scripts: Record<string, string>) =>
      Bun.write(path.join(repo.path, dir, "package.json"), JSON.stringify({ scripts }));

    await Bun.write(
      path.join(repo.path, "package.json"),
      JSON.stringify({
        scripts: {
          bun: "bun --bun test; bun --no-orphans test",
          check: "tsc && node --test 'scripts/*.test.ts' && pnpm run cli:check",
          demo: "echo 'run && bun test' && node build.js --test && playwright show-report && vp lint",
          e2e: "env CI=1 mts-test-run --graceful-timeout-ms 30000 -- playwright test",
          typed: "node --import tsx --test",
          unit: "bun --bun vp test run"
        },
        workspaces: { packages: ["apps/*", "!apps/ignored"] }
      })
    );
    await Bun.write(
      path.join(repo.path, "pnpm-workspace.yaml"),
      "packages: [packages/*, '!packages/ignored']\n"
    );
    await writePackage("apps/web", {
      browser: "E2E_STAGING=1 playwright test | tee log",
      test: "pnpm exec vitest run"
    });
    await writePackage("packages/api", {
      check: "vp -C packages/convex test run",
      unit: "bunx vitest"
    });
    await writePackage("packages/ignored", { test: "node --test" });
    await writePackage("apps/ignored", { test: "vitest" });
    await writePackage("fixtures", { test: "bun test" });

    const result = check(repo.path);
    expect(result.code).toBe(1);
    expect(result.diagnostics.trim().split("\n")).toStrictEqual([
      'package.json: scripts.bun (command 1): wrap "bun test" with mts-test-run --',
      'package.json: scripts.bun (command 2): wrap "bun test" with mts-test-run --',
      'package.json: scripts.check (command 2): wrap "node --test" with mts-test-run --',
      'package.json: scripts.typed (command 1): wrap "node --test" with mts-test-run --',
      'package.json: scripts.unit (command 1): wrap "vp test" with mts-test-run --',
      'apps/web/package.json: scripts.browser (command 1): wrap "playwright test" with mts-test-run --',
      'apps/web/package.json: scripts.test (command 1): wrap "vitest" with mts-test-run --',
      'packages/api/package.json: scripts.check (command 1): wrap "vp test" with mts-test-run --',
      'packages/api/package.json: scripts.unit (command 1): wrap "vitest" with mts-test-run --'
    ]);
  });

  it("distinguishes runner options from the executable and its arguments", async () => {
    await using repo = await createTempDir();
    await Bun.write(
      path.join(repo.path, "package.json"),
      JSON.stringify({
        scripts: {
          alias: "bun x --no-install --package @playwright/test playwright test",
          build: "bunx --bun tsc --project vitest",
          bunx: "bunx --bun vitest run",
          delegated: "bun --preload ./setup.ts test",
          npx: "npx -y vitest run && npx --yes -- mts-test-run -- vitest run",
          parallel: "node --test-concurrency 2 --test-reporter=spec --test",
          preload: "bun --preload=./setup.ts test",
          reporter: "node --test-reporter spec --test",
          script: "node --conditions dev build.js --test",
          separator: "node -- --test",
          version: "bunx vitest@1.6.0 run && npx playwright@latest test && ./vitest@local run",
          wrapped: "bunx --bun mts-test-run -- vitest run"
        }
      })
    );

    const result = check(repo.path);
    expect(result.code).toBe(1);
    expect(result.diagnostics.trim().split("\n")).toStrictEqual([
      'package.json: scripts.alias (command 1): wrap "playwright test" with mts-test-run --',
      'package.json: scripts.bunx (command 1): wrap "vitest" with mts-test-run --',
      'package.json: scripts.npx (command 1): wrap "vitest" with mts-test-run --',
      'package.json: scripts.parallel (command 1): wrap "node --test" with mts-test-run --',
      'package.json: scripts.preload (command 1): wrap "bun test" with mts-test-run --',
      'package.json: scripts.reporter (command 1): wrap "node --test" with mts-test-run --',
      'package.json: scripts.version (command 1): wrap "vitest" with mts-test-run --',
      'package.json: scripts.version (command 2): wrap "playwright test" with mts-test-run --'
    ]);
  });

  it("reports runners started through package managers unless a script or wrapper owns the call", async () => {
    await using repo = await createTempDir();

    const reported = {
      bin: "bun vitest run",
      bun: "bun run vitest",
      dlx: "pnpm dlx vitest@4 run",
      env: "env -u CI vitest run",
      flag: "bun run --bun vitest run",
      pnpm: "pnpm vitest run",
      silent: "yarn run --silent vitest run",
      vp: "vp exec -w vitest run",
      yarn: "yarn vitest run"
    };

    const scripts = {
      ...reported,
      delegated: "pnpm test && yarn test && bun run test",
      filtered: "bun run --filter=web vitest",
      other: "vp exec tsc && pnpm dlx cowsay vitest && env -u vitest tsc",
      wrapped: "vp exec mts-test-run -- vitest run && pnpm mts-test-run -- vitest run"
    };

    await Bun.write(
      path.join(repo.path, "package.json"),
      JSON.stringify({ scripts, workspaces: ["apps/*"] })
    );
    await Bun.write(
      path.join(repo.path, "apps/web/package.json"),
      JSON.stringify({
        scripts: {
          delegated: "pnpm vitest && yarn vitest && bun run --bun vitest && bun vitest",
          direct: "pnpm exec vitest run",
          vitest: "mts-test-run -- vitest run"
        }
      })
    );

    const result = check(repo.path);
    expect(result.code).toBe(1);
    expect(result.diagnostics.trim().split("\n")).toStrictEqual([
      ...Object.keys(reported).map(
        (name) => `package.json: scripts.${name} (command 1): wrap "vitest" with mts-test-run --`
      ),
      'apps/web/package.json: scripts.direct (command 1): wrap "vitest" with mts-test-run --'
    ]);
  });

  it("finds commands across lines and redirects without treating quoted text as a command", async () => {
    await using repo = await createTempDir();
    await Bun.write(
      path.join(repo.path, "package.json"),
      JSON.stringify({
        scripts: {
          continued: "echo ready \\\nbun test",
          lines: "echo ready\nbun test",
          quoted: "echo 'ready\nbun test' && echo \"ready\nnode --test\"",
          redirect: ">test.log bun test && node > out --test && vitest run >> log",
          wrapped: "2> errors mts-test-run -- bun test && echo ok > vitest"
        }
      })
    );

    const result = check(repo.path);
    expect(result.code).toBe(1);
    expect(result.diagnostics.trim().split("\n")).toStrictEqual([
      'package.json: scripts.lines (command 2): wrap "bun test" with mts-test-run --',
      'package.json: scripts.redirect (command 1): wrap "bun test" with mts-test-run --',
      'package.json: scripts.redirect (command 2): wrap "node --test" with mts-test-run --',
      'package.json: scripts.redirect (command 3): wrap "vitest" with mts-test-run --'
    ]);
  });

  it("names the manifest when a workspace cannot be checked", async () => {
    await using repo = await createTempDir();
    await Bun.write(
      path.join(repo.path, "package.json"),
      JSON.stringify({ workspaces: ["apps/*"] })
    );
    await Bun.write(path.join(repo.path, "apps/web/package.json"), "{");

    const result = check(repo.path);
    expect(result.code).toBe(2);
    expect(result.diagnostics).toContain("apps/web/package.json");
  });
});
