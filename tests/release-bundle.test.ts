import { spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  buildReleaseBundle,
  deriveNextReleaseVersion,
  verifyReleaseAssets,
  writeReleaseChecksums,
  writeStableReleaseCatalog
} from "../src/release-bundle.ts";
import {
  releaseArchiveName,
  releaseChecksumsName,
  verifyReleaseArchive
} from "../src/release-contract.ts";
import { createFiles, createRepo, git, makeTempDir } from "./helpers.ts";

const RELEASE_BUNDLE_BUILD_TIMEOUT_MS = 120_000;

const RELEASE_VERSION = "1.2.3";
const SOURCE_COMMIT = "0123456789abcdef0123456789abcdef01234567";

interface ManifestOverrides {
  artifactDigest?: string;
  createdAt?: string;
  guidanceHashes?: Record<string, string>;
  minimumCodiffVersion?: string;
  platform?: "linux-x64" | "macos-arm64";
  schemaVersion?: number;
  toolBuildIdentity?: string;
}

interface ReleaseFixtureOptions {
  executableContents?: string;
  executableVersion?: string;
  extraPath?: string;
  legacySkillLock?: string;
  manifest?: ManifestOverrides;
  missingPath?: string;
  platform?: "linux-x64" | "macos-arm64";
  sandbox?: string;
  tamperGlobalInstructions?: boolean;
}

function makeReleaseArchive(options: ReleaseFixtureOptions = {}) {
  const sandbox = options.sandbox ?? makeTempDir("release-bundle");
  const platform = options.platform ?? "macos-arm64";
  const bundleRoot = path.join(sandbox, `bundle-${platform}`);
  const archiveName = `monke-tools-v${RELEASE_VERSION}-${platform}.tar.gz`;
  const archivePath = path.join(sandbox, archiveName);
  const skillContents = "# Example skill\n";
  const referenceContents = "# Example reference\n";

  const executableContents =
    options.executableContents ??
    `#!/bin/sh\nprintf '%s\\n' '${options.executableVersion ?? RELEASE_VERSION}'\n`;

  mkdirSync(path.join(bundleRoot, "instructions"), { recursive: true });
  mkdirSync(path.join(bundleRoot, "skills", "codex"), { recursive: true });
  mkdirSync(path.join(bundleRoot, "skills", "internal", "example"), { recursive: true });
  mkdirSync(path.join(bundleRoot, "skills", "imported"), { recursive: true });
  mkdirSync(path.join(bundleRoot, "skills", "references", "internal"), { recursive: true });
  writeFileSync(
    path.join(bundleRoot, "skills", "internal", "example", "SKILL.md"),
    skillContents,
    "utf-8"
  );
  writeFileSync(
    path.join(bundleRoot, "skills", "references", "internal", "example.md"),
    referenceContents,
    "utf-8"
  );
  writeFileSync(path.join(bundleRoot, "instructions", "GLOBAL.md"), "# Global\n", "utf-8");
  writeFileSync(path.join(bundleRoot, "mt"), executableContents);
  writeFileSync(path.join(bundleRoot, "install.sh"), "#!/bin/sh\nexit 0\n");
  chmodSync(path.join(bundleRoot, "mt"), 0o755);
  chmodSync(path.join(bundleRoot, "install.sh"), 0o755);

  if (options.legacySkillLock !== undefined) {
    writeFileSync(path.join(bundleRoot, "skills.lock.json"), options.legacySkillLock);
  }

  writeFileSync(
    path.join(bundleRoot, "install-manifest.json"),
    `${JSON.stringify(
      {
        artifactDigest: hash("sha256", executableContents, "hex"),
        artifactName: archiveName,
        createdAt: "2026-08-21T12:34:56.000Z",
        guidanceHashes: {
          ...(options.legacySkillLock === undefined
            ? {}
            : { "skills.lock.json": hash("sha256", options.legacySkillLock, "hex") }),
          "instructions/GLOBAL.md": hash("sha256", "# Global\n", "hex"),
          "skills/internal/example/SKILL.md": hash("sha256", skillContents, "hex"),
          "skills/references/internal/example.md": hash("sha256", referenceContents, "hex")
        },
        installKind: "release",
        minimumCodiffVersion: "1.14.0",
        platform,
        releaseTag: `monke-tools-v${RELEASE_VERSION}`,
        releaseVersion: RELEASE_VERSION,
        schemaVersion: 1,
        sourceCommit: SOURCE_COMMIT,
        toolBuildIdentity: RELEASE_VERSION,
        ...options.manifest
      },
      null,
      2
    )}\n`,
    "utf-8"
  );

  if (options.extraPath) {
    const extraPath = path.join(bundleRoot, options.extraPath);
    mkdirSync(path.dirname(extraPath), { recursive: true });
    writeFileSync(extraPath, "unexpected\n", "utf-8");
  }

  if (options.tamperGlobalInstructions) {
    writeFileSync(path.join(bundleRoot, "instructions", "GLOBAL.md"), "# Stale Global\n", "utf-8");
  }

  if (options.missingPath) {
    rmSync(path.join(bundleRoot, options.missingPath), { force: true, recursive: true });
  }

  const tar = spawnSync("tar", ["-czf", archivePath, "-C", bundleRoot, "."], {
    encoding: "utf-8"
  });

  if (tar.status !== 0) {
    throw new Error(`Could not create Release fixture: ${tar.stderr}`);
  }

  const checksumPath = path.join(sandbox, `monke-tools-v${RELEASE_VERSION}-checksums.txt`);
  writeFileSync(
    checksumPath,
    `${hash("sha256", readFileSync(archivePath), "hex")}  ${archiveName}\n`,
    "utf-8"
  );

  return { archivePath, bundleRoot, checksumPath };
}

describe("Release bundle verifier", () => {
  it("accepts a complete version-aligned Release bundle", () => {
    const fixture = makeReleaseArchive();

    const manifest = verifyReleaseArchive({
      archivePath: fixture.archivePath,
      checksumPath: fixture.checksumPath,
      expectedGuidanceRoot: fixture.bundleRoot,
      expectedPlatform: "macos-arm64",
      expectedSourceCommit: SOURCE_COMMIT,
      expectedVersion: RELEASE_VERSION
    });

    expect(manifest.artifactName).toBe(path.basename(fixture.archivePath));
    expect(manifest.artifactDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(manifest.createdAt).toBe("2026-08-21T12:34:56.000Z");
    expect(manifest.guidanceHashes).toHaveProperty("skills/internal/example/SKILL.md");
  });

  it("accepts an existing schema-version-1 archive with its hashed skills.lock.json", () => {
    const fixture = makeReleaseArchive({
      legacySkillLock: '{"recipes":[],"version":3}\n'
    });

    const manifest = verifyReleaseArchive({
      archivePath: fixture.archivePath,
      checksumPath: fixture.checksumPath,
      expectedGuidanceRoot: fixture.bundleRoot,
      expectedPlatform: "macos-arm64",
      expectedSourceCommit: SOURCE_COMMIT,
      expectedVersion: RELEASE_VERSION
    });

    expect(manifest.guidanceHashes).toHaveProperty("skills.lock.json");
  });

  const invalidBundles = [
    {
      expected: /artifact digest does not match/u,
      fixture: { manifest: { artifactDigest: "0".repeat(64) } },
      name: "mismatched executable digest"
    },
    {
      expected: /createdAt/u,
      fixture: { manifest: { createdAt: "not-a-time" } },
      name: "invalid creation time"
    },
    {
      expected: /entry is missing: instructions\/GLOBAL\.md/u,
      fixture: { missingPath: "instructions/GLOBAL.md" },
      name: "missing required content"
    },
    {
      expected: /platform does not match macos-arm64/u,
      fixture: { manifest: { platform: "linux-x64" } },
      name: "unexpected platform identity"
    },
    {
      expected: /Tool build identity does not match 1\.2\.3/u,
      fixture: { manifest: { toolBuildIdentity: "9.9.9" } },
      name: "mismatched manifest build identity"
    },
    {
      expected: /executable Tool build identity does not match 1\.2\.3/u,
      fixture: { executableVersion: "9.9.9" },
      name: "mismatched executable build identity"
    },
    {
      expected: /executable Tool build identity does not match 1\.2\.3.*ENOENT/u,
      fixture: { executableContents: "#!/definitely-missing-monke-interpreter\n" },
      name: "an executable that cannot be started"
    },
    {
      expected: /guidance hashes do not match/u,
      fixture: { manifest: { guidanceHashes: {} } },
      name: "changed Distributed guidance"
    },
    {
      expected: /guidance hashes do not match/u,
      fixture: { tamperGlobalInstructions: true },
      name: "changed Global instructions"
    },
    {
      expected: /schemaVersion/u,
      fixture: { manifest: { schemaVersion: 2 } },
      name: "a malformed manifest"
    },
    {
      expected: /unexpected Release archive entry/u,
      fixture: { extraPath: "skills/unexpected/file.md" },
      name: "unexpected bundle content"
    }
  ] satisfies { expected: RegExp; fixture: ReleaseFixtureOptions; name: string }[];

  it.each(invalidBundles)("rejects $name", ({ expected, fixture }) => {
    const release = makeReleaseArchive(fixture);

    expect(() =>
      verifyReleaseArchive({
        archivePath: release.archivePath,
        checksumPath: release.checksumPath,
        expectedGuidanceRoot: release.bundleRoot,
        expectedPlatform: "macos-arm64",
        expectedSourceCommit: SOURCE_COMMIT,
        expectedVersion: RELEASE_VERSION
      })
    ).toThrow(expected);
  });

  it("rejects an archive whose published checksum changed", () => {
    const fixture = makeReleaseArchive();
    writeFileSync(fixture.archivePath, "changed", "utf-8");

    expect(() =>
      verifyReleaseArchive({
        archivePath: fixture.archivePath,
        checksumPath: fixture.checksumPath,
        expectedGuidanceRoot: fixture.bundleRoot,
        expectedPlatform: "macos-arm64",
        expectedSourceCommit: SOURCE_COMMIT,
        expectedVersion: RELEASE_VERSION
      })
    ).toThrow(/checksum mismatch/u);
  });

  it("rejects an internally consistent archive that omits source guidance", () => {
    const fixture = makeReleaseArchive();
    writeFileSync(
      path.join(fixture.bundleRoot, "skills", "internal", "omitted.md"),
      "omitted from archive\n",
      "utf-8"
    );

    expect(() =>
      verifyReleaseArchive({
        archivePath: fixture.archivePath,
        checksumPath: fixture.checksumPath,
        expectedGuidanceRoot: fixture.bundleRoot,
        expectedPlatform: "macos-arm64",
        expectedSourceCommit: SOURCE_COMMIT,
        expectedVersion: RELEASE_VERSION
      })
    ).toThrow(/guidance hashes do not match/u);
  });

  it("requires checksums for both supported platform archives", () => {
    const directory = makeTempDir("release-assets");
    const source = makeReleaseArchive({ platform: "macos-arm64", sandbox: directory });
    const linux = makeReleaseArchive({ platform: "linux-x64", sandbox: directory });
    const checksumPath = writeReleaseChecksums(directory, RELEASE_VERSION);

    const verify = () =>
      verifyReleaseAssets({
        directory,
        expectedGuidanceRoot: source.bundleRoot,
        sourceCommit: SOURCE_COMMIT,
        version: RELEASE_VERSION
      });

    expect(verify().map((manifest) => manifest.platform)).toStrictEqual([
      "macos-arm64",
      "linux-x64"
    ]);
    expect(readFileSync(checksumPath, "utf-8").trim().split("\n")).toHaveLength(2);

    for (const { archivePath } of [source, linux]) {
      const original = readFileSync(archivePath);
      appendFileSync(archivePath, "\0");
      expect(verify).toThrow(`Release checksum mismatch for ${path.basename(archivePath)}`);
      writeFileSync(archivePath, original);
    }
  });

  it("requires one Codiff policy across platform archives", () => {
    const directory = makeTempDir("release-assets-codiff-policy");
    const source = makeReleaseArchive({ platform: "macos-arm64", sandbox: directory });
    makeReleaseArchive({
      manifest: { minimumCodiffVersion: "2.0.0" },
      platform: "linux-x64",
      sandbox: directory
    });
    writeReleaseChecksums(directory, RELEASE_VERSION);

    expect(() =>
      verifyReleaseAssets({
        directory,
        expectedGuidanceRoot: source.bundleRoot,
        sourceCommit: SOURCE_COMMIT,
        version: RELEASE_VERSION
      })
    ).toThrow(/Codiff minimum does not match 1\.14\.0/u);
  });

  it("writes the verified stable Release catalog contract", () => {
    const directory = makeTempDir("release-catalog");
    makeReleaseArchive({ platform: "macos-arm64", sandbox: directory });
    makeReleaseArchive({ platform: "linux-x64", sandbox: directory });
    writeReleaseChecksums(directory, RELEASE_VERSION);
    const outputPath = path.join(directory, "catalog", "stable.tsv");

    writeStableReleaseCatalog({
      directory,
      outputPath,
      sourceCommit: SOURCE_COMMIT,
      version: RELEASE_VERSION
    });

    const fields = readFileSync(outputPath, "utf-8").trim().split("\t");
    expect(fields.slice(0, 4)).toStrictEqual([
      "1",
      RELEASE_VERSION,
      `monke-tools-v${RELEASE_VERSION}`,
      SOURCE_COMMIT
    ]);
    expect(fields.slice(4)).toStrictEqual(
      [
        releaseArchiveName(RELEASE_VERSION, "macos-arm64"),
        releaseArchiveName(RELEASE_VERSION, "linux-x64"),
        releaseChecksumsName(RELEASE_VERSION)
      ].map(
        (assetName) =>
          `sha256:${hash("sha256", readFileSync(path.join(directory, assetName)), "hex")}`
      )
    );
  });

  it(
    "builds an official bundle whose executable reports the selected version",
    async () => {
      const platform = process.platform === "darwin" ? "macos-arm64" : "linux-x64";
      const outputDirectory = makeTempDir("release-build");

      const archivePath = await buildReleaseBundle({
        outputDirectory,
        platform,
        sourceCommit: SOURCE_COMMIT,
        version: RELEASE_VERSION
      });

      const manifest = verifyReleaseArchive({
        archivePath,
        expectedGuidanceRoot: path.join(import.meta.dirname, ".."),
        expectedPlatform: platform,
        expectedSourceCommit: SOURCE_COMMIT,
        expectedVersion: RELEASE_VERSION
      });

      expect(manifest.guidanceHashes["monke.yml"]).toBe(
        hash("sha256", readFileSync(path.join(import.meta.dirname, "..", "monke.yml")), "hex")
      );

      for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
        const content = spawnSync("tar", ["-xOzf", archivePath, `./${file}`], {
          encoding: "utf-8"
        });

        expect(content.status).toBe(0);
        expect(content.stdout).toBe(
          readFileSync(path.join(import.meta.dirname, "..", file), "utf-8")
        );
      }

      expect(manifest.toolBuildIdentity).toBe(RELEASE_VERSION);
      expect(manifest.artifactDigest).toMatch(/^[0-9a-f]{64}$/u);
      expect(Date.parse(manifest.createdAt)).not.toBeNaN();
      // This test compiles the CLI into a native executable. The default 5s budget leaves almost
      // no headroom over the local compile time, so a slower CI runner times out.
    },
    RELEASE_BUNDLE_BUILD_TIMEOUT_MS
  );
});

describe("Mainline Release selection", () => {
  it("increments the highest stable monke-tools patch tag", () => {
    expect(
      deriveNextReleaseVersion([
        "monke-tools-v1.9.9",
        "monke-tools-v1.10.2",
        "monke-tools-v2.10.10",
        "monke-tools-v2.9.20",
        "monke-tools-v2.10.9",
        "monke-tools-v09.0.0",
        "monke-tools-v99.0.0-rc.1",
        "monke-tools-vbanana",
        "other-package-v99.0.0"
      ])
    ).toBe("2.10.11");
  });

  it("orders version components larger than unsigned 64-bit integers", () => {
    expect(
      deriveNextReleaseVersion([
        "monke-tools-v18446744073709551616.0.0",
        "monke-tools-v18446744073709551615.999.999"
      ])
    ).toBe("18446744073709551616.0.1");
  });

  it("rejects leading-zero versions", () => {
    expect(() => releaseArchiveName("01.2.3", "macos-arm64")).toThrow(
      /stable major\.minor\.patch semantic version/u
    );
  });

  it.each([
    { paths: ["src/index.ts"], relevant: true },
    { paths: ["skills/codex/example/SKILL.md"], relevant: true },
    { paths: ["install.sh"], relevant: true },
    { paths: [".github/workflows/publish.yml"], relevant: true },
    { paths: [".github/workflows/publish-packages.yml"], relevant: false },
    { paths: ["README.md"], relevant: false },
    {
      paths: ["docs/adr/0009-distribute-monke-tools-as-atomic-release-bundles.md"],
      relevant: false
    },
    { paths: ["packages/oxc-config/src/oxlint.ts"], relevant: false },
    { paths: ["bun.lock", "packages/oxc-config/package.json"], relevant: false },
    { paths: ["bun.lock", "package.json"], relevant: true },
    { paths: ["bun.lock", "packages/oxc-config/package.json", "package.json"], relevant: true },
    { paths: ["bun.lock"], relevant: true }
  ])("reports release relevance $relevant for $paths", ({ paths, relevant }) => {
    const repo = createRepo(makeTempDir("release-selection"), { "initial.txt": "initial" });
    const before = git(repo, ["rev-parse", "HEAD"]);
    createFiles(repo, Object.fromEntries(paths.map((file) => [file, "changed"])));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "change release inputs"]);
    const after = git(repo, ["rev-parse", "HEAD"]);

    const result = spawnSync(
      "bun",
      ["run", "scripts/release-bundle.ts", "relevant", "--before", before, "--after", after],
      {
        cwd: path.resolve(import.meta.dirname, ".."),
        encoding: "utf-8",
        env: { ...process.env, GIT_DIR: path.join(repo, ".git") }
      }
    );

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(String(relevant));
  });
});
