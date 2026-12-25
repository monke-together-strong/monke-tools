import { describe, expect, it } from "vite-plus/test";

import { loadGlobalMonkeConfig } from "../src/global-config.ts";
import { captureThrowMessage, makeTempDir, write } from "./helpers.ts";

describe("global configuration", () => {
  it("identifies both built-in and custom target conflicts at their repeated indexes", () => {
    const home = makeTempDir("global-config-duplicate-target");
    write(
      home,
      "config.yml",
      `version: 1
skillInstallPreference:
  targets:
    - kind: codex
    - kind: codex
    - { kind: custom, path: /tmp/first }
    - { kind: custom, path: /tmp/second }
`
    );

    const message = captureThrowMessage(() => {
      loadGlobalMonkeConfig(home);
    });

    expect(message).toContain("targets[1].kind: Duplicate Skill install target codex");
    expect(message).toContain("targets[3].kind: may contain at most one custom target");
  });

  it("rejects a built-in target already selected by all", () => {
    const home = makeTempDir("global-config-all");
    write(
      home,
      "config.yml",
      "version: 1\nskillInstallPreference:\n  targets: [{ kind: all }, { kind: codex }]\n"
    );
    expect(() => loadGlobalMonkeConfig(home)).toThrow(
      /targets\[1\]\.kind: all already includes codex/u
    );
  });

  it("rejects empty preferences and relative custom paths in global monke config", () => {
    const emptyPreferenceHome = makeTempDir("global-config-empty-preference");
    write(
      emptyPreferenceHome,
      "config.yml",
      `version: 1
skillInstallPreference:
  targets: []
`
    );

    expect(() => loadGlobalMonkeConfig(emptyPreferenceHome)).toThrow(/non-empty array/u);

    const relativeCustomHome = makeTempDir("global-config-relative-custom");
    write(
      relativeCustomHome,
      "config.yml",
      `version: 1
skillInstallPreference:
  targets:
    - kind: custom
      path: relative/skills
`
    );

    expect(() => loadGlobalMonkeConfig(relativeCustomHome)).toThrow(/absolute path/u);
  });

  it("rejects unknown future global monke config versions with the file and field path", () => {
    const home = makeTempDir("global-config-future-version");
    write(home, "config.yml", "version: 2\n");

    expect(() => loadGlobalMonkeConfig(home)).toThrow(/config\.yml[\s\S]*version/u);
  });
});
