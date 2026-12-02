import { hash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { makeTempDir, write, writeExecutable } from "./helpers.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");

const SOURCE_COMMIT = "0123456789abcdef0123456789abcdef01234567";

function prepareBootstrapFixture(
  options: {
    catalogTag?: string;
    corruptCatalogDigest?: "archive" | "checksums";
    corruptChecksum?: boolean;
    failDownload?: boolean;
    failLookup?: boolean;
    invalidArchive?: boolean;
    machine?: string;
    missingAsset?: boolean;
    selectedVersion?: string;
    sourceCommit?: string;
    system?: string;
  } = {}
) {
  const sandbox = makeTempDir("release-bootstrap");
  const bin = path.join(sandbox, "bin");
  const responses = path.join(sandbox, "responses");
  const bundleRoot = path.join(sandbox, "bundle");
  const platform = options.system === "Darwin" ? "macos-arm64" : "linux-x64";
  const selectedVersion = options.selectedVersion ?? "1.2.3";
  const selectedTag = `monke-tools-v${selectedVersion}`;
  const archiveName = `${selectedTag}-${platform}.tar.gz`;
  const checksumName = `${selectedTag}-checksums.txt`;
  const archivePath = path.join(responses, archiveName);
  const checksumPath = path.join(responses, checksumName);
  const installLog = path.join(sandbox, "install.log");
  const bundlePathLog = path.join(sandbox, "bundle-path.log");
  const bootstrapOwnerLog = path.join(sandbox, "bootstrap-owner.log");
  const releaseIdentityLog = path.join(sandbox, "release-identity.log");
  const curlLog = path.join(sandbox, "curl.log");
  const expectedToken = "github-token-must-not-be-logged";
  const curlConfigLog = path.join(sandbox, "curl-config.log");
  mkdirSync(responses, { recursive: true });
  writeExecutable(
    path.join(bundleRoot, "install.sh"),
    `#!/bin/sh
printf '%s\n' "$0" > "$MONKE_BOOTSTRAP_TEST_BUNDLE_PATH_LOG"
cat "$(dirname "$(dirname "$0")")/.monke-tools-bootstrap-pid" > "$MONKE_BOOTSTRAP_TEST_OWNER_LOG"
printf '%s\n' \
  "$MONKE_TOOLS_EXPECTED_RELEASE_VERSION" \
  "$MONKE_TOOLS_EXPECTED_RELEASE_TAG" \
  "$MONKE_TOOLS_EXPECTED_ARTIFACT_NAME" \
  "$MONKE_TOOLS_EXPECTED_SOURCE_COMMIT" > "$MONKE_BOOTSTRAP_TEST_IDENTITY_LOG"
printf '%s\n' "$@" > "$MONKE_BOOTSTRAP_TEST_INSTALL_LOG"
`
  );

  if (options.invalidArchive) {
    write(responses, archiveName, "not a tar archive\n");
  } else {
    const tar = Bun.spawnSync({ cmd: ["tar", "-czf", archivePath, "-C", bundleRoot, "."] });

    if (tar.exitCode !== 0) {
      throw new Error(`Could not create Release bootstrap fixture: ${tar.stderr.toString()}`);
    }
  }

  const archiveHash = hash("sha256", readFileSync(archivePath), "hex");
  write(
    responses,
    checksumName,
    `${options.corruptChecksum ? "0".repeat(64) : archiveHash}  ${archiveName}\n`
  );

  const catalogArchiveHash =
    options.corruptCatalogDigest === "archive" ? "0".repeat(64) : archiveHash;

  const assetDigest = options.missingAsset ? "-" : `sha256:${catalogArchiveHash}`;
  const otherPlatformDigest = `sha256:${"0".repeat(64)}`;
  const macosDigest = platform === "macos-arm64" ? assetDigest : otherPlatformDigest;
  const linuxDigest = platform === "linux-x64" ? assetDigest : otherPlatformDigest;

  const checksumsDigest =
    options.corruptCatalogDigest === "checksums"
      ? "0".repeat(64)
      : hash("sha256", readFileSync(checksumPath), "hex");

  write(
    responses,
    "stable.tsv",
    `1\t${selectedVersion}\t${options.catalogTag ?? selectedTag}\t${options.sourceCommit ?? SOURCE_COMMIT}\t${macosDigest}\t${linuxDigest}\tsha256:${checksumsDigest}\n`
  );
  writeExecutable(
    path.join(bin, "uname"),
    `#!/bin/sh
case "$1" in
  -s) printf '%s\n' ${JSON.stringify(options.system ?? "Linux")} ;;
  -m) printf '%s\n' ${JSON.stringify(options.machine ?? "x86_64")} ;;
esac
`
  );
  writeExecutable(
    path.join(bin, "curl"),
    `#!/bin/sh
set -eu
arguments="$*"
output=
url=
read_config=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|--output) output=$2; shift 2 ;;
    --config) [ "$2" = - ] && read_config=true; shift 2 ;;
    http://*|https://*) url=$1; shift ;;
    *) shift ;;
  esac
done
printf '\\0' >> ${JSON.stringify(curlConfigLog)}
[ "$read_config" = false ] || cat >> ${JSON.stringify(curlConfigLog)}
printf '%s\n' "$arguments" >> ${JSON.stringify(curlLog)}
${options.failLookup ? 'case "$url" in *stable.tsv) exit 88 ;; esac' : ""}
${options.failDownload ? `case "$url" in *${archiveName}) exit 89 ;; esac` : ""}
case "$url" in
  https://raw.githubusercontent.com/monke-together-strong/monke-tools/monke-tools-release-catalog/stable.tsv) source=${JSON.stringify(path.join(responses, "stable.tsv"))} ;;
  https://github.com/monke-together-strong/monke-tools/releases/download/${selectedTag}/${archiveName}) source=${JSON.stringify(archivePath)} ;;
  https://github.com/monke-together-strong/monke-tools/releases/download/${selectedTag}/${checksumName}) source=${JSON.stringify(checksumPath)} ;;
  *) printf 'unexpected URL: %s\n' "$url" >&2; exit 91 ;;
esac
if [ -n "$output" ]; then cp "$source" "$output"; else cat "$source"; fi
`
  );

  return {
    archiveName,
    bin,
    bootstrapOwnerLog,
    bundlePathLog,
    curlConfigLog,
    curlLog,
    expectedToken,
    installLog,
    releaseIdentityLog,
    sandbox
  };
}

function runBootstrap(
  fixture: ReturnType<typeof prepareBootstrapFixture>,
  options: { args?: string[]; env?: Record<string, string> } = {}
) {
  return Bun.spawnSync({
    cmd: ["sh", path.join(repositoryRoot, "install.sh"), ...(options.args ?? [])],
    env: {
      HOME: path.join(fixture.sandbox, "home"),
      MONKE_BOOTSTRAP_TEST_BUNDLE_PATH_LOG: fixture.bundlePathLog,
      MONKE_BOOTSTRAP_TEST_IDENTITY_LOG: fixture.releaseIdentityLog,
      MONKE_BOOTSTRAP_TEST_INSTALL_LOG: fixture.installLog,
      MONKE_BOOTSTRAP_TEST_OWNER_LOG: fixture.bootstrapOwnerLog,
      MONKE_HOME: path.join(fixture.sandbox, "monke-home"),
      PATH: `${fixture.bin}:/usr/bin:/bin`,
      SHELL: "/bin/sh",
      ...options.env
    },
    stderr: "pipe",
    stdout: "pipe"
  });
}

describe("public Release bootstrap", () => {
  it.each(["GH_TOKEN", "GITHUB_TOKEN"])(
    "uses %s to fetch the published stable catalog and verify its Release",
    (token) => {
      const fixture = prepareBootstrapFixture();

      const result = runBootstrap(fixture, {
        args: ["--targets", "codex"],
        env: { [token]: fixture.expectedToken }
      });

      expect(result.exitCode).toBe(0);
      expect(readFileSync(fixture.installLog, "utf-8").split("\n").slice(0, -1)).toStrictEqual([
        "--targets",
        "codex"
      ]);
      const curlLog = readFileSync(fixture.curlLog, "utf-8");
      expect(curlLog).toContain("/monke-tools-release-catalog/stable.tsv");
      expect(curlLog).toContain("monke-tools-v1.2.3-linux-x64.tar.gz");
      expect(curlLog).not.toContain("api.github.com");
      expect(curlLog).not.toContain(fixture.expectedToken);
      const requestConfigs = readFileSync(fixture.curlConfigLog, "utf-8").split("\0").slice(1);
      expect(requestConfigs.length).toBeGreaterThan(0);

      for (const config of requestConfigs) {
        const headers = Array.from(
          config.matchAll(
            /^[\t ]*header(?:[\t ]*[=:][\t ]*|[\t ]+)"(?<header>[^"\r\n]+)"[\t ]*$/gmu
          ),
          (match) => match.groups?.header
        );

        expect(headers).toContain(`Authorization: Bearer ${fixture.expectedToken}`);
      }

      expect(readFileSync(fixture.bootstrapOwnerLog, "utf-8")).toBe(`${result.pid}\n`);
      expect(readFileSync(fixture.releaseIdentityLog, "utf-8").trim().split("\n")).toStrictEqual([
        "1.2.3",
        "monke-tools-v1.2.3",
        "monke-tools-v1.2.3-linux-x64.tar.gz",
        SOURCE_COMMIT
      ]);
      const monkeHome = path.join(fixture.sandbox, "monke-home");
      expect(
        readFileSync(fixture.bundlePathLog, "utf-8")
          .trim()
          .startsWith(path.join(monkeHome, "install-staging", "public-bootstrap-"))
      ).toBeTruthy();
      expect(readdirSync(path.join(monkeHome, "install-staging"))).toStrictEqual([]);
    }
  );

  it("maps Apple Silicon Macs to the macOS Release asset", () => {
    const fixture = prepareBootstrapFixture({ machine: "arm64", system: "Darwin" });
    const result = runBootstrap(fixture);

    expect(result.exitCode).toBe(0);
    expect(readFileSync(fixture.curlLog, "utf-8")).toContain(fixture.archiveName);
  });

  it("accepts arbitrarily large stable SemVer components without numeric conversion", () => {
    const selectedVersion = "9007199254740993.0.0";
    const fixture = prepareBootstrapFixture({ selectedVersion });
    const result = runBootstrap(fixture);

    expect(result.exitCode).toBe(0);
    expect(readFileSync(fixture.curlLog, "utf-8")).toContain(
      `monke-tools-v${selectedVersion}-linux-x64.tar.gz`
    );
  });

  it("fails on unsupported platforms before network access or installation changes", () => {
    const fixture = prepareBootstrapFixture({ machine: "x86_64", system: "Darwin" });
    const result = runBootstrap(fixture);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("macOS arm64, Linux x64");
    expect(existsSync(fixture.curlLog)).toBeFalsy();
    expect(existsSync(path.join(fixture.sandbox, "monke-home"))).toBeFalsy();
    expect(existsSync(fixture.installLog)).toBeFalsy();
  });

  it.each([
    {
      expected: "Release archive checksum does not match the published checksums",
      options: { corruptChecksum: true }
    },
    {
      expected: "Release checksums do not match stable catalog digest metadata",
      options: { corruptCatalogDigest: "checksums" as const }
    },
    {
      expected: "Release archive checksum does not match stable catalog digest metadata",
      options: { corruptCatalogDigest: "archive" as const }
    },
    { expected: "commit metadata is invalid", options: { sourceCommit: "main" } },
    { expected: "commit metadata is invalid", options: { sourceCommit: "abc" } },
    { expected: "commit metadata is invalid", options: { sourceCommit: "g".repeat(40) } },
    { expected: "catalog identity is invalid", options: { selectedVersion: "1.2.3-rc.1" } },
    { expected: "catalog identity is invalid", options: { catalogTag: "monke-tools-v9.9.9" } },
    { expected: "Stable Release catalog lookup failed", options: { failLookup: true } },
    { expected: "archive download failed", options: { failDownload: true } },
    { expected: "missing valid platform asset digest", options: { missingAsset: true } },
    { expected: "archive extraction failed", options: { invalidArchive: true } }
  ])("prevents installer delegation when $expected ($options)", ({ expected, options }) => {
    const fixture = prepareBootstrapFixture(options);
    const monkeHome = path.join(fixture.sandbox, "monke-home");
    const result = runBootstrap(fixture);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain(expected);
    expect(existsSync(fixture.installLog)).toBeFalsy();
    expect(readdirSync(path.join(monkeHome, "install-staging"))).toStrictEqual([]);
  });
});
