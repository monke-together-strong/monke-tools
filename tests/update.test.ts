import { hash } from "node:crypto";
import fs, {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync
} from "node:fs";
import path from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { saveGlobalMonkeConfig } from "../src/global-config.ts";
import { runCliAsync } from "../src/index.ts";
import {
  cleanupInactiveToolInstalls,
  reconcilePendingInstallBackups,
  writeCollisionRecovery
} from "../src/install-recovery.ts";
import { makeTempDir, write } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";
import {
  prepareActiveLocal,
  prepareActiveRelease,
  prepareReleaseAsset,
  release,
  SOURCE_COMMIT
} from "./update-fixtures.ts";

vi.mock(import("node:fs"), async (importOriginal) => {
  const actual = await importOriginal();

  return { ...actual, renameSync: vi.fn<typeof renameSync>(actual.renameSync) };
});

function releaseAssetResponse(contents: Uint8Array) {
  return new Response(contents);
}

describe("Release update", () => {
  it.each(["archive listing", "archive extraction", "mt", "install.sh"])(
    "preserves the active install when runtime verification fails at %s",
    async (stage) => {
      const sandbox = makeTempDir("release-update-verification-runtime");
      const monkeHome = path.join(sandbox, "monke-home");
      const installRoot = prepareActiveRelease(monkeHome, "1.2.3");
      const previousCurrent = readlinkSync(path.join(monkeHome, "current"));
      const candidate = prepareReleaseAsset(sandbox, "1.2.4");

      const runtime = createTestRuntime({
        architecture: "x64",
        cwd: sandbox,
        env: { HOME: path.join(sandbox, "home"), MONKE_HOME: monkeHome },
        onStderr() {},
        onStdout() {},
        platform: "linux",
        releaseDistribution: {
          async downloadReleaseAsset(url) {
            return releaseAssetResponse(
              url.endsWith(candidate.archiveName) ? candidate.archive : candidate.checksums
            );
          },
          async listReleases(page) {
            return page === 1 ? [candidate.metadata] : [];
          }
        },
        toolBuildIdentity: "1.2.3",
        toolInstallRoot: installRoot
      });

      const execute = runtime.exec;
      const failure = `injected ${stage} failure`;
      runtime.exec = (command, args, options) => {
        if (path.basename(command) === stage) {
          return { exitCode: 7, stderr: failure, stdout: "" };
        }

        const result = execute(command, args, options);

        if (path.basename(command) === "tar") {
          const operation = result.stdout.trim() ? "archive listing" : "archive extraction";

          if (operation === stage) {
            throw new Error(failure);
          }
        }

        return result;
      };

      await expect(runCliAsync(["update"], runtime)).rejects.toThrow(
        new RegExp(`Release archive verification failed: .*${failure}`, "u")
      );
      expect(readlinkSync(path.join(monkeHome, "current"))).toBe(previousCurrent);
      expect(existsSync(installRoot)).toBeTruthy();
    }
  );

  it("ignores stray backups and absent retained roots during install recovery", () => {
    const sandbox = makeTempDir("release-update-recovery-strays");
    const monkeHome = path.join(sandbox, "monke-home");
    const active = prepareActiveRelease(monkeHome, "1.2.3");
    const inactive = prepareActiveRelease(monkeHome, "1.2.2", false);
    const strayBackup = path.join(monkeHome, "install-backups", ".DS_Store");
    write(monkeHome, "install-backups/.DS_Store", "metadata\n");

    expect(() => {
      reconcilePendingInstallBackups(monkeHome);
    }).not.toThrow();
    cleanupInactiveToolInstalls(
      monkeHome,
      new Set([active, path.join(monkeHome, "installs", "missing-predecessor")])
    );

    expect(existsSync(strayBackup)).toBeTruthy();
    expect(existsSync(active)).toBeTruthy();
    expect(existsSync(inactive)).toBeFalsy();
  });

  it("resolves an Active tool install through a symlinked Monke home during check", async () => {
    const sandbox = makeTempDir("release-update-symlinked-home");
    const physicalRoot = path.join(sandbox, "physical-root");
    const aliasedRoot = path.join(sandbox, "aliased-root");
    mkdirSync(physicalRoot);
    symlinkSync(physicalRoot, aliasedRoot, "dir");
    const monkeHome = path.join(aliasedRoot, "monke-home");
    prepareActiveRelease(monkeHome, "1.2.3");
    let stderr = "";

    await runCliAsync(
      ["update", "--check"],
      createTestRuntime({
        architecture: "x64",
        cwd: sandbox,
        env: { HOME: path.join(sandbox, "home"), MONKE_HOME: monkeHome },
        onStderr(text) {
          stderr += text;
        },
        onStdout() {},
        platform: "linux",
        releaseDistribution: {
          async downloadReleaseAsset() {
            throw new Error("check must not download Release assets");
          },
          async listReleases(page) {
            return page === 1 ? [release("1.2.3")] : [];
          }
        },
        toolBuildIdentity: "1.2.3",
        toolInstallRoot: path.join(
          physicalRoot,
          "monke-home",
          "installs",
          "release-1.2.3-linux-x64"
        )
      })
    );

    expect(stderr).toContain(
      "Active tool install 1.2.3 already matches the selected stable Release"
    );
  });

  it("rejects a symbolic-link managed installs root during check", async () => {
    const sandbox = makeTempDir("release-update-symlinked-installs-root");
    const monkeHome = path.join(sandbox, "monke-home");
    const externalRoot = path.join(sandbox, "external-installs");
    mkdirSync(monkeHome);
    mkdirSync(externalRoot);
    symlinkSync(externalRoot, path.join(monkeHome, "installs"), "dir");
    prepareActiveRelease(monkeHome, "1.2.3");

    await expect(
      runCliAsync(
        ["update", "--check"],
        createTestRuntime({
          architecture: "x64",
          cwd: sandbox,
          env: { HOME: path.join(sandbox, "home"), MONKE_HOME: monkeHome },
          onStderr() {},
          onStdout() {},
          platform: "linux",
          releaseDistribution: {
            async downloadReleaseAsset() {
              throw new Error("rejected installs root must not download Release assets");
            },
            async listReleases() {
              throw new Error("rejected installs root must not query the Release catalog");
            }
          },
          toolBuildIdentity: "1.2.3",
          toolInstallRoot: path.join(externalRoot, "release-1.2.3-linux-x64")
        })
      )
    ).rejects.toThrow(/Managed installs root is not a real directory/u);

    expect(existsSync(path.join(externalRoot, "release-1.2.3-linux-x64"))).toBeTruthy();
  });

  it("retains the predecessor when updating through a symlinked Monke home", async () => {
    const sandbox = makeTempDir("release-update-symlinked-home-retention");
    const physicalRoot = path.join(sandbox, "physical-root");
    const aliasedRoot = path.join(sandbox, "aliased-root");
    mkdirSync(physicalRoot);
    symlinkSync(physicalRoot, aliasedRoot, "dir");
    const monkeHome = path.join(aliasedRoot, "monke-home");
    const predecessor = prepareActiveRelease(monkeHome, "1.2.3");
    const candidate = prepareReleaseAsset(sandbox, "1.2.4");

    await runCliAsync(
      ["update"],
      createTestRuntime({
        architecture: "x64",
        cwd: sandbox,
        env: {
          HOME: path.join(sandbox, "home"),
          MONKE_HOME: monkeHome,
          PATH: "/usr/bin:/bin",
          SHELL: "/bin/zsh"
        },
        onStderr() {},
        onStdout() {},
        platform: "linux",
        releaseDistribution: {
          async downloadReleaseAsset(url) {
            if (url.endsWith(candidate.archiveName)) {
              return releaseAssetResponse(candidate.archive);
            }

            if (url.endsWith(candidate.checksumsName)) {
              return releaseAssetResponse(candidate.checksums);
            }

            throw new Error(`Unexpected Release asset URL: ${url}`);
          },
          async listReleases(page) {
            return page === 1 ? [candidate.metadata] : [];
          }
        },
        toolBuildIdentity: "1.2.3",
        toolInstallRoot: path.join(
          physicalRoot,
          "monke-home",
          "installs",
          "release-1.2.3-linux-x64"
        )
      })
    );

    expect(existsSync(predecessor)).toBeTruthy();
    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "release-1.2.4-linux-x64")
    );
  });

  it("reports the highest compatible stable Release during check without changing installation", async () => {
    const sandbox = makeTempDir("release-update-check");
    const monkeHome = path.join(sandbox, "monke-home");
    prepareActiveRelease(monkeHome, "1.2.3");
    let stderr = "";

    await runCliAsync(
      ["update", "--check"],
      createTestRuntime({
        architecture: "x64",
        cwd: sandbox,
        env: { FORCE_COLOR: "1", HOME: path.join(sandbox, "home"), MONKE_HOME: monkeHome },
        onStderr(text) {
          stderr += text;
        },
        onStdout() {},
        platform: "linux",
        releaseDistribution: {
          async downloadReleaseAsset() {
            throw new Error("check must not download Release assets");
          },
          async listReleases(page) {
            if (page === 1) {
              return [
                { ...release("99.0.0"), tag_name: "@monke/other@99.0.0" },
                release("9.0.0", { draft: true }),
                release("2.0.0", { prerelease: true }),
                release("1.2.8")
              ];
            }

            return page === 2 ? [release("1.2.10"), release("1.2.9")] : [];
          }
        },
        toolBuildIdentity: "1.2.3",
        toolInstallRoot: path.join(monkeHome, "installs", "release-1.2.3-linux-x64")
      })
    );

    expect(stderr).toContain("Release update available: 1.2.3 -> 1.2.10");
    expect(stderr).not.toContain("Checking the stable");
    expect(stderr).not.toContain("\u001B[");
    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "release-1.2.3-linux-x64")
    );
    expect(existsSync(path.join(monkeHome, "install-staging"))).toBeFalsy();
  });

  it("shows colored progress for interactive checks while redirected output stays stable", async () => {
    const sandbox = makeTempDir("release-update-tty");
    const monkeHome = path.join(sandbox, "monke-home");
    const installRoot = prepareActiveRelease(monkeHome, "1.2.3");
    let stderr = "";

    await runCliAsync(
      ["update", "--check"],
      createTestRuntime({
        architecture: "x64",
        cwd: sandbox,
        env: {
          FORCE_COLOR: "1",
          HOME: path.join(sandbox, "home"),
          MONKE_HOME: monkeHome,
          NO_COLOR: undefined
        },
        onStderr(text) {
          stderr += text;
        },
        onStdout() {},
        platform: "linux",
        releaseDistribution: {
          async downloadReleaseAsset() {
            throw new Error("check must not download Release assets");
          },
          async listReleases(page) {
            return page === 1 ? [release("1.2.4")] : [];
          }
        },
        stderrIsTTY: true,
        toolBuildIdentity: "1.2.3",
        toolInstallRoot: installRoot
      })
    );

    expect(stderr).toContain("Checking the stable monke-tools Release catalog");
    expect(stderr).toContain("\u001B[");
  });

  it("verifies and atomically activates a complete Release during update while retaining its predecessor", async () => {
    const sandbox = makeTempDir("release-update-activate");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const predecessor = prepareActiveRelease(monkeHome, "1.2.3");
    const olderInstall = prepareActiveRelease(monkeHome, "1.2.2", false);

    const candidate = prepareReleaseAsset(sandbox, "1.2.4", {
      minimumCodiffVersion: "2.0.0"
    });

    const catalog = "https://api.github.com/repos/monke-together-strong/monke-tools/releases";

    const assets =
      "https://github.com/monke-together-strong/monke-tools/releases/download/monke-tools-v1.2.4";

    const responses = new Map<string, string | Uint8Array>([
      [`${catalog}?page=1&per_page=100`, JSON.stringify([candidate.metadata])],
      [`${catalog}?page=2&per_page=100`, "[]"],
      [`${assets}/${candidate.archiveName}`, candidate.archive],
      [`${assets}/${candidate.checksumsName}`, candidate.checksums]
    ]);

    const fetchRelease = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined)
      );

      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      expect(method.toUpperCase()).toBe("GET");
      expect(headers.get("Authorization")).toBe("Bearer fallback-token");
      expect(init?.signal ?? (input instanceof Request ? input.signal : undefined)).toBeInstanceOf(
        AbortSignal
      );
      const url = new URL(input instanceof Request ? input.url : input);
      url.searchParams.sort();

      const body = responses.get(url.href);

      return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
    });

    onTestFinished(() => {
      fetchRelease.mockRestore();
    });

    const stagingRoot = path.join(monkeHome, "install-staging");
    mkdirSync(path.join(stagingRoot, "update-interrupted"), { recursive: true });
    mkdirSync(path.join(stagingRoot, "release-interrupted"), { recursive: true });
    mkdirSync(path.join(stagingRoot, "manual-not-managed"), { recursive: true });
    write(stagingRoot, "public-bootstrap-live/.monke-tools-bootstrap-pid", `${process.pid}\n`);
    write(stagingRoot, "public-bootstrap-crashed/.monke-tools-bootstrap-pid", "2147483647\n");
    const abandonedBootstrap = path.join(stagingRoot, "public-bootstrap-abandoned");
    mkdirSync(abandonedBootstrap);
    const abandonedAt = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(abandonedBootstrap, abandonedAt, abandonedAt);
    const externalDirectory = path.join(sandbox, "external");
    mkdirSync(externalDirectory);
    symlinkSync(externalDirectory, path.join(stagingRoot, "update-external"), "dir");
    let stderr = "";

    await runCliAsync(
      ["update"],
      createTestRuntime({
        architecture: "x64",
        cwd: sandbox,
        env: {
          GH_TOKEN: "",
          GITHUB_TOKEN: "fallback-token",
          HOME: home,
          MONKE_HOME: monkeHome,
          PATH: "/usr/bin:/bin",
          SHELL: "/bin/zsh"
        },
        onStderr(text) {
          stderr += text;
        },
        onStdout() {},
        platform: "linux",
        toolBuildIdentity: "1.2.3",
        toolInstallRoot: predecessor
      })
    );

    const activeRoot = path.join(monkeHome, "installs", "release-1.2.4-linux-x64");
    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "release-1.2.4-linux-x64")
    );
    expect(
      JSON.parse(readFileSync(path.join(activeRoot, "install-manifest.json"), "utf-8"))
    ).toStrictEqual(candidate.manifest);
    expect(existsSync(predecessor)).toBeTruthy();
    expect(existsSync(olderInstall)).toBeFalsy();
    expect(readdirSync(path.join(monkeHome, "install-staging")).toSorted()).toStrictEqual([
      "manual-not-managed",
      "public-bootstrap-live",
      "update-external"
    ]);
    expect(stderr).toContain("Updated monke-tools to 1.2.4");
  });

  it("reports every changed guidance path of a Customized release install before lookup or staging", async () => {
    const sandbox = makeTempDir("release-update-customized");
    const monkeHome = path.join(sandbox, "monke-home");
    const installRoot = prepareActiveRelease(monkeHome, "1.2.3");
    write(installRoot, "skills/internal/example/SKILL.md", "modified\n");
    write(installRoot, "skills/internal/added.md", "added\n");
    rmSync(path.join(installRoot, "skills/references/internal/example.md"));
    let catalogCalled = false;

    const update = runCliAsync(
      ["update"],
      createTestRuntime({
        architecture: "x64",
        cwd: sandbox,
        env: { HOME: path.join(sandbox, "home"), MONKE_HOME: monkeHome },
        onStderr() {},
        onStdout() {},
        platform: "linux",
        releaseDistribution: {
          async downloadReleaseAsset() {
            throw new Error("Customized release install must not download assets");
          },
          async listReleases() {
            catalogCalled = true;

            return [];
          }
        },
        toolBuildIdentity: "1.2.3",
        toolInstallRoot: installRoot
      })
    );

    await expect(update).rejects.toThrow(
      /Customized release install[\s\S]*skills\/internal\/added\.md[\s\S]*skills\/internal\/example\/SKILL\.md[\s\S]*skills\/references\/internal\/example\.md/u
    );
    expect(catalogCalled).toBeFalsy();
    expect(existsSync(path.join(monkeHome, "install-staging"))).toBeFalsy();
  });

  it("stops update before activation when guidance is customized during download", async () => {
    const sandbox = makeTempDir("release-update-customized-during-download");
    const monkeHome = path.join(sandbox, "monke-home");
    const installRoot = prepareActiveRelease(monkeHome, "1.2.3");
    const candidate = prepareReleaseAsset(sandbox, "1.2.4");

    const update = runCliAsync(
      ["update"],
      createTestRuntime({
        architecture: "x64",
        cwd: sandbox,
        env: { HOME: path.join(sandbox, "home"), MONKE_HOME: monkeHome },
        onStderr() {},
        onStdout() {},
        platform: "linux",
        releaseDistribution: {
          async downloadReleaseAsset(url) {
            write(installRoot, "skills/internal/example/SKILL.md", "edited during download\n");

            return releaseAssetResponse(
              url.endsWith(candidate.archiveName) ? candidate.archive : candidate.checksums
            );
          },
          async listReleases(page) {
            return page === 1 ? [candidate.metadata] : [];
          }
        },
        toolBuildIdentity: "1.2.3",
        toolInstallRoot: installRoot
      })
    );

    await expect(update).rejects.toThrow(/Customized release install[\s\S]*example\/SKILL\.md/u);
    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "release-1.2.3-linux-x64")
    );
    expect(existsSync(path.join(monkeHome, "installs", "release-1.2.4-linux-x64"))).toBeFalsy();
    expect(readdirSync(path.join(monkeHome, "install-staging"))).toStrictEqual([]);
  });

  it.each([
    ["dirty", true, SOURCE_COMMIT],
    ["clean at the Release commit", false, SOURCE_COMMIT],
    ["clean at a different commit", false, "f".repeat(40)]
  ])(
    "replaces a %s Local tool install during a Release update without touching its source checkout",
    async (_state, sourceDirty, sourceCommit) => {
      const sandbox = makeTempDir("local-to-release-update");
      const home = path.join(sandbox, "home");
      const monkeHome = path.join(sandbox, "monke-home");
      const sourceCheckout = path.join(sandbox, "source checkout");
      write(sourceCheckout, "unfinished.txt", "maintainer work\n");
      prepareActiveRelease(monkeHome, "1.2.4", false);

      const localInstall = prepareActiveLocal(monkeHome, sourceCheckout, {
        sourceCommit,
        sourceDirty
      });

      const candidate = prepareReleaseAsset(sandbox, "1.2.4");
      let stderr = "";

      await runCliAsync(
        ["update"],
        createTestRuntime({
          architecture: "x64",
          cwd: sandbox,
          env: { HOME: home, MONKE_HOME: monkeHome, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
          onMultiSelect() {
            throw new Error("update must not prompt");
          },
          onStderr(text) {
            stderr += text;
          },
          onStdout() {},
          platform: "linux",
          releaseDistribution: {
            async downloadReleaseAsset(url) {
              return releaseAssetResponse(
                url.endsWith(candidate.archiveName) ? candidate.archive : candidate.checksums
              );
            },
            async listReleases(page) {
              return page === 1 ? [candidate.metadata] : [];
            }
          },
          toolBuildIdentity: `local+${sourceCommit.slice(0, 7)}${sourceDirty ? "-dirty" : ""}`,
          toolInstallRoot: localInstall
        })
      );

      expect(readFileSync(path.join(sourceCheckout, "unfinished.txt"), "utf-8")).toBe(
        "maintainer work\n"
      );
      expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
        path.join("installs", "release-1.2.4-linux-x64")
      );
      expect(stderr).toContain("Release install in place of the Local tool install");
      expect(stderr).toContain(sourceCheckout);
      expect(stderr).toContain("vpr install:local");
    }
  );

  it("preserves the Local tool install on a predictable projection collision", async () => {
    const sandbox = makeTempDir("local-to-release-partial-update");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const sourceCheckout = path.join(sandbox, "source");
    write(sourceCheckout, "unfinished.txt", "maintainer work\n");
    const localInstall = prepareActiveLocal(monkeHome, sourceCheckout);
    const candidate = prepareReleaseAsset(sandbox, "1.2.4");
    saveGlobalMonkeConfig(monkeHome, {
      skillInstallPreference: { targets: [{ kind: "codex" }] },
      version: 1
    });
    mkdirSync(path.join(home, ".codex", "skills", "monke-tools", "internal"), {
      recursive: true
    });
    let stderr = "";

    const update = runCliAsync(
      ["update"],
      createTestRuntime({
        architecture: "x64",
        cwd: sandbox,
        env: { HOME: home, MONKE_HOME: monkeHome, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
        onStderr(text) {
          stderr += text;
        },
        onStdout() {},
        platform: "linux",
        releaseDistribution: {
          async downloadReleaseAsset(url) {
            return releaseAssetResponse(
              url.endsWith(candidate.archiveName) ? candidate.archive : candidate.checksums
            );
          },
          async listReleases(page) {
            return page === 1 ? [candidate.metadata] : [];
          }
        },
        toolBuildIdentity: "local+0123456-dirty",
        toolInstallRoot: localInstall
      })
    );

    await expect(update).rejects.toThrow(/preflight failed[\s\S]*non-managed Skill folder/u);
    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "local-dirty")
    );
    expect(stderr).not.toContain("Release install in place of the Local tool install");
  });

  it.each([["update"], ["update", "--check"]])(
    "performs no replacement for %s on the matching clean Release install",
    async (...arguments_) => {
      const sandbox = makeTempDir("release-update-current");
      const monkeHome = path.join(sandbox, "monke-home");
      const installRoot = prepareActiveRelease(monkeHome, "1.2.3");
      const predecessor = prepareActiveRelease(monkeHome, "1.2.2", false);
      const oldestInstall = prepareActiveRelease(monkeHome, "1.2.1", false);
      const backupRoot = path.join(monkeHome, "install-backups", path.basename(installRoot));
      cpSync(installRoot, backupRoot, { recursive: true });
      writeCollisionRecovery(backupRoot, predecessor);
      let stderr = "";

      await runCliAsync(
        arguments_,
        createTestRuntime({
          architecture: "x64",
          cwd: sandbox,
          env: { HOME: path.join(sandbox, "home"), MONKE_HOME: monkeHome },
          onStderr(text) {
            stderr += text;
          },
          onStdout() {},
          platform: "linux",
          releaseDistribution: {
            async downloadReleaseAsset() {
              throw new Error("the matching Release install must not be downloaded again");
            },
            async listReleases(page) {
              return page === 1 ? [release("1.2.3")] : [];
            }
          },
          toolBuildIdentity: "1.2.3",
          toolInstallRoot: installRoot
        })
      );

      expect(stderr).toContain(
        "Active tool install 1.2.3 already matches the selected stable Release"
      );
      expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
        path.join("installs", "release-1.2.3-linux-x64")
      );
      expect(existsSync(path.join(monkeHome, "install-backups"))).toBe(
        arguments_.includes("--check")
      );
      expect(existsSync(predecessor)).toBeTruthy();
      expect(existsSync(oldestInstall)).toBe(arguments_.includes("--check"));
      expect(existsSync(path.join(monkeHome, "install-staging"))).toBeFalsy();
    }
  );

  it("preserves installs after a failed download while cleaning recognized stale staging", async () => {
    const sandbox = makeTempDir("release-update-download-failure");
    const monkeHome = path.join(sandbox, "monke-home");
    const predecessor = prepareActiveRelease(monkeHome, "1.2.3");
    const olderInstall = prepareActiveRelease(monkeHome, "1.2.2", false);
    const stagingRoot = path.join(monkeHome, "install-staging");
    mkdirSync(path.join(stagingRoot, "update-interrupted"), { recursive: true });

    const update = runCliAsync(
      ["update"],
      createTestRuntime({
        architecture: "x64",
        cwd: sandbox,
        env: { HOME: path.join(sandbox, "home"), MONKE_HOME: monkeHome },
        onStderr() {},
        onStdout() {},
        platform: "linux",
        releaseDistribution: {
          async downloadReleaseAsset() {
            throw new Error("injected download failure");
          },
          async listReleases(page) {
            return page === 1 ? [release("1.2.4")] : [];
          }
        },
        toolBuildIdentity: "1.2.3",
        toolInstallRoot: predecessor
      })
    );

    await expect(update).rejects.toThrow("injected download failure");
    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "release-1.2.3-linux-x64")
    );
    expect(existsSync(predecessor)).toBeTruthy();
    expect(existsSync(olderInstall)).toBeTruthy();
    expect(readdirSync(stagingRoot)).toStrictEqual([]);
  });

  it("serializes concurrent updates and rechecks the Active tool install in the follower", async () => {
    const sandbox = makeTempDir("release-update-concurrent");
    const home = path.join(sandbox, "home");
    const monkeHome = path.join(sandbox, "monke-home");
    const predecessor = prepareActiveRelease(monkeHome, "1.2.3");
    const candidate = prepareReleaseAsset(sandbox, "1.2.4");
    let catalogCalls = 0;
    let downloads = 0;
    let releaseFirstCatalog!: () => void;
    let markFirstCatalogStarted!: () => void;

    const firstCatalogStarted = new Promise<void>((resolve) => {
      markFirstCatalogStarted = resolve;
    });

    const firstCatalogGate = new Promise<void>((resolve) => {
      releaseFirstCatalog = resolve;
    });

    const distribution = {
      async downloadReleaseAsset(url: string) {
        downloads += 1;

        return releaseAssetResponse(
          url.endsWith(candidate.archiveName) ? candidate.archive : candidate.checksums
        );
      },
      async listReleases(page: number) {
        if (page !== 1) {
          return [];
        }

        catalogCalls += 1;

        if (catalogCalls === 1) {
          markFirstCatalogStarted();
          await firstCatalogGate;
        }

        return [candidate.metadata];
      }
    };

    const runtime = () =>
      createTestRuntime({
        architecture: "x64",
        cwd: sandbox,
        env: { HOME: home, MONKE_HOME: monkeHome, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
        onStderr() {},
        onStdout() {},
        platform: "linux",
        releaseDistribution: distribution,
        toolBuildIdentity: "1.2.3",
        toolInstallRoot: predecessor
      });

    const leader = runCliAsync(["update"], runtime());
    await firstCatalogStarted;
    const follower = runCliAsync(["update"], runtime());
    releaseFirstCatalog();
    await Promise.all([leader, follower]);

    expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
      path.join("installs", "release-1.2.4-linux-x64")
    );
    expect(catalogCalls).toBe(2);
    expect(downloads).toBe(2);
  });

  it("fails on an unsupported platform before catalog access or installation mutation", async () => {
    const sandbox = makeTempDir("release-update-unsupported");
    const monkeHome = path.join(sandbox, "monke-home");
    const installRoot = prepareActiveRelease(monkeHome, "1.2.3");
    let catalogCalled = false;

    const check = runCliAsync(
      ["update", "--check"],
      createTestRuntime({
        architecture: "x64",
        cwd: sandbox,
        env: { HOME: path.join(sandbox, "home"), MONKE_HOME: monkeHome },
        onStderr() {},
        onStdout() {},
        platform: "darwin",
        releaseDistribution: {
          async downloadReleaseAsset() {
            throw new Error("unsupported platforms must not download assets");
          },
          async listReleases() {
            catalogCalled = true;

            return [];
          }
        },
        toolBuildIdentity: "1.2.3",
        toolInstallRoot: installRoot
      })
    );

    await expect(check).rejects.toThrow(/macOS arm64, Linux x64/u);
    expect(catalogCalled).toBeFalsy();
    expect(existsSync(path.join(monkeHome, "install-staging"))).toBeFalsy();
    expect(existsSync(path.join(monkeHome, "locks"))).toBeFalsy();
  });

  it.each([
    ["catalog lookup", /injected catalog failure/u],
    ["GitHub digest", /digest does not match GitHub metadata/u],
    ["published checksum", /checksum mismatch/u],
    [
      "archive structure",
      /Release archive verification failed: [\s\S]*(?:archive format|gzip format|tar archive)/iu
    ],
    ["manifest provenance", /source commit does not match/u],
    ["manifest platform", /platform does not match linux-x64/u]
  ])(
    "preserves the complete previous installation after a %s failure",
    async (failure, expected) => {
      const sandbox = makeTempDir("release-update-failure");
      const monkeHome = path.join(sandbox, "monke-home");
      const predecessor = prepareActiveRelease(monkeHome, "1.2.3");
      const olderInstall = prepareActiveRelease(monkeHome, "1.2.2", false);
      let fixtureOptions: Parameters<typeof prepareReleaseAsset>[2] = {};

      if (failure === "manifest provenance") {
        fixtureOptions = { manifestSourceCommit: "f".repeat(40) };
      } else if (failure === "manifest platform") {
        fixtureOptions = { manifestPlatform: "macos-arm64" };
      }

      const candidate = prepareReleaseAsset(sandbox, "1.2.4", fixtureOptions);
      const [archiveAsset, checksumsAsset] = candidate.metadata.assets;

      if (!archiveAsset || !checksumsAsset) {
        throw new Error("Release test fixture assets are missing");
      }

      if (failure === "GitHub digest") {
        archiveAsset.digest = `sha256:${"0".repeat(64)}`;
      }

      if (failure === "published checksum") {
        candidate.checksums = new TextEncoder().encode(
          `${"0".repeat(64)}  ${candidate.archiveName}\n`
        );
        checksumsAsset.digest = `sha256:${hash("sha256", candidate.checksums, "hex")}`;
      }

      if (failure === "archive structure") {
        candidate.archive = new TextEncoder().encode("not a Release archive\n");
        candidate.checksums = new TextEncoder().encode(
          `${hash("sha256", candidate.archive, "hex")}  ${candidate.archiveName}\n`
        );
        archiveAsset.digest = `sha256:${hash("sha256", candidate.archive, "hex")}`;
        checksumsAsset.digest = `sha256:${hash("sha256", candidate.checksums, "hex")}`;
      }

      const update = runCliAsync(
        ["update"],
        createTestRuntime({
          architecture: "x64",
          cwd: sandbox,
          env: { HOME: path.join(sandbox, "home"), MONKE_HOME: monkeHome },
          onStderr() {},
          onStdout() {},
          platform: "linux",
          releaseDistribution: {
            async downloadReleaseAsset(url) {
              return releaseAssetResponse(
                url.endsWith(candidate.archiveName) ? candidate.archive : candidate.checksums
              );
            },
            async listReleases(page) {
              if (failure === "catalog lookup") {
                throw new Error("injected catalog failure");
              }

              return page === 1 ? [candidate.metadata] : [];
            }
          },
          toolBuildIdentity: "1.2.3",
          toolInstallRoot: predecessor
        })
      );

      await expect(update).rejects.toThrow(expected);
      expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
        path.join("installs", "release-1.2.3-linux-x64")
      );
      expect(existsSync(predecessor)).toBeTruthy();
      expect(existsSync(olderInstall)).toBeTruthy();
      expect(existsSync(path.join(monkeHome, "installs", "release-1.2.4-linux-x64"))).toBeFalsy();
      const stagingRoot = path.join(monkeHome, "install-staging");
      expect(existsSync(stagingRoot) ? readdirSync(stagingRoot) : []).toStrictEqual([]);
    }
  );

  it.each(["final-rename", "pointer-replacement"] as const)(
    "preserves the Active install and all predecessors after an injected %s failure",
    async (phase) => {
      const sandbox = makeTempDir(`release-update-${phase}`);
      const home = path.join(sandbox, "home");
      const monkeHome = path.join(sandbox, "monke-home");
      const predecessor = prepareActiveRelease(monkeHome, "1.2.3");
      const olderInstall = prepareActiveRelease(monkeHome, "1.2.2", false);
      const sameReleasePredecessor = prepareActiveRelease(monkeHome, "1.2.4", false);

      const strandedBackup = path.join(
        monkeHome,
        "install-backups",
        path.basename(sameReleasePredecessor)
      );

      mkdirSync(path.dirname(strandedBackup), { recursive: true });

      if (phase === "final-rename") {
        renameSync(sameReleasePredecessor, strandedBackup);
      } else {
        cpSync(sameReleasePredecessor, strandedBackup, { recursive: true });
      }

      write(strandedBackup, "instructions/GLOBAL.md", "Retained backup guidance.\n");
      writeCollisionRecovery(strandedBackup, predecessor);

      const current = path.join(monkeHome, "current");
      const staging = path.join(monkeHome, "install-staging");
      vi.mocked(renameSync).mockImplementation((from, to) => {
        if (
          phase === "pointer-replacement"
            ? to === current
            : to === sameReleasePredecessor && path.dirname(String(from)) === staging
        ) {
          throw new Error(`injected ${phase} failure`);
        }

        fs.renameSync(from, to);
      });
      onTestFinished(() => {
        vi.mocked(renameSync).mockReset();
      });
      const candidate = prepareReleaseAsset(sandbox, "1.2.4");

      const update = runCliAsync(
        ["update"],
        createTestRuntime({
          architecture: "x64",
          cwd: sandbox,
          env: { HOME: home, MONKE_HOME: monkeHome, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
          onStderr() {},
          onStdout() {},
          platform: "linux",
          releaseDistribution: {
            async downloadReleaseAsset(url) {
              return releaseAssetResponse(
                url.endsWith(candidate.archiveName) ? candidate.archive : candidate.checksums
              );
            },
            async listReleases(page) {
              return page === 1 ? [candidate.metadata] : [];
            }
          },
          toolBuildIdentity: "1.2.3",
          toolInstallRoot: predecessor
        })
      );

      await expect(update).rejects.toThrow(`injected ${phase} failure`);
      expect(readlinkSync(path.join(monkeHome, "current"))).toBe(
        path.join("installs", "release-1.2.3-linux-x64")
      );
      expect(existsSync(predecessor)).toBeTruthy();
      expect(existsSync(olderInstall)).toBeTruthy();
      expect(
        readFileSync(path.join(sameReleasePredecessor, "instructions/GLOBAL.md"), "utf-8")
      ).toBe("Retained backup guidance.\n");
      expect(existsSync(path.join(monkeHome, "install-backups"))).toBeFalsy();
      expect(
        readdirSync(monkeHome, { withFileTypes: true })
          .filter((entry) => entry.isSymbolicLink())
          .map((entry) => entry.name)
      ).toStrictEqual(["current"]);
      const stagingRoot = path.join(monkeHome, "install-staging");
      expect(existsSync(stagingRoot) ? readdirSync(stagingRoot) : []).toStrictEqual([]);
    }
  );

  it.each([
    ["exact versions", ["update", "1.2.4"]],
    ["force replacement", ["update", "--force"]],
    ["quiet mode", ["update", "--quiet"]],
    ["channels", ["update", "--channel", "stable"]]
  ])("rejects %s in the v1 CLI", async (_feature, arguments_) => {
    const sandbox = makeTempDir("release-update-cli-surface");
    let catalogCalled = false;

    const command = runCliAsync(
      arguments_,
      createTestRuntime({
        cwd: sandbox,
        env: { HOME: path.join(sandbox, "home"), MONKE_HOME: path.join(sandbox, "monke-home") },
        onStderr() {},
        onStdout() {},
        releaseDistribution: {
          async downloadReleaseAsset() {
            throw new Error("invalid update syntax must not download assets");
          },
          async listReleases() {
            catalogCalled = true;

            return [];
          }
        }
      })
    );

    await expect(command).rejects.toThrow(/too many arguments|unknown option/u);
    expect(catalogCalled).toBeFalsy();
  });

  it.each([
    [
      "missing checksums",
      (candidate: ReturnType<typeof release>) => {
        candidate.assets.pop();
      },
      /missing required asset/u
    ],
    [
      "invalid source provenance",
      (candidate: ReturnType<typeof release>) => {
        candidate.target_commitish = "main";
      },
      /full Git commit SHA/u
    ]
  ])(
    "rejects %s during check without downloading or staging",
    async (_failure, mutate, expected) => {
      const sandbox = makeTempDir("release-update-check-failure");
      const monkeHome = path.join(sandbox, "monke-home");
      const installRoot = prepareActiveRelease(monkeHome, "1.2.3");
      const candidate = release("1.2.4");
      mutate(candidate);

      const check = runCliAsync(
        ["update", "--check"],
        createTestRuntime({
          architecture: "x64",
          cwd: sandbox,
          env: { HOME: path.join(sandbox, "home"), MONKE_HOME: monkeHome },
          onStderr() {},
          onStdout() {},
          platform: "linux",
          releaseDistribution: {
            async downloadReleaseAsset() {
              throw new Error("check must not download malformed Release assets");
            },
            async listReleases(page) {
              return page === 1 ? [candidate] : [];
            }
          },
          toolBuildIdentity: "1.2.3",
          toolInstallRoot: installRoot
        })
      );

      await expect(check).rejects.toThrow(expected);
      expect(existsSync(path.join(monkeHome, "install-staging"))).toBeFalsy();
      expect(existsSync(path.join(monkeHome, "locks"))).toBeFalsy();
    }
  );
});
