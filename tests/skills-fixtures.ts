import { symlinkSync } from "node:fs";
import path from "node:path";

import { write } from "./helpers.ts";

export function selectActiveLocalInstall(monkeHome: string, sourceCheckout: string) {
  const installId = "local-fixture";
  write(
    monkeHome,
    `installs/${installId}/install-manifest.json`,
    `${JSON.stringify(
      {
        createdAt: "2026-08-20T12:34:56.000Z",
        createdBy: "bun run install:local",
        installId,
        installKind: "local",
        minimumCodiffVersion: "1.9.0",
        platform: "darwin-arm64",
        schemaVersion: 1,
        sourceCheckout,
        sourceCommit: "0123456789abcdef0123456789abcdef01234567",
        sourceDirty: false,
        toolBuildIdentity: "local+0123456"
      },
      null,
      2
    )}\n`
  );
  symlinkSync(path.join("installs", installId), path.join(monkeHome, "current"), "dir");

  return sourceCheckout;
}

export function selectActiveReleaseInstall(monkeHome: string) {
  const installId = "release-1.2.3-linux-x64";
  write(
    monkeHome,
    `installs/${installId}/install-manifest.json`,
    `${JSON.stringify({
      artifactDigest: "0".repeat(64),
      artifactName: "monke-tools-v1.2.3-linux-x64.tar.gz",
      createdAt: "2026-08-20T12:34:56.000Z",
      guidanceHashes: {},
      installKind: "release",
      minimumCodiffVersion: "1.9.0",
      platform: "linux-x64",
      releaseTag: "monke-tools-v1.2.3",
      releaseVersion: "1.2.3",
      schemaVersion: 1,
      sourceCommit: "0123456789abcdef0123456789abcdef01234567",
      toolBuildIdentity: "1.2.3"
    })}\n`
  );
  symlinkSync(path.join("installs", installId), path.join(monkeHome, "current"), "dir");

  return path.join(monkeHome, "installs", installId);
}
