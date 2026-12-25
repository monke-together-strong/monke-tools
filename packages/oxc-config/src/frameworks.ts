import { existsSync, globSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { DummyRuleMap, OxlintConfig, OxlintOverride } from "oxlint";
import { selectJsPlugins } from "ultracite/oxlint/js-plugins";
import react from "ultracite/oxlint/react";
import shadcn from "ultracite/oxlint/shadcn";
import tanstack from "ultracite/oxlint/tanstack";
import tanstackReactDoctor from "ultracite/oxlint/tanstack/js-plugins";
import { parse } from "yaml";
import * as z from "zod";

// The in-repo preset runs from TypeScript source; the published preset runs from `dist/`.
const antiSlopEffectPluginFile = import.meta.url.endsWith(".ts")
  ? "./anti-slop-effect-plugin.ts"
  : "./anti-slop-effect-plugin.mjs";

const antiSlopEffectPlugin = {
  name: "anti-slop-effect",
  specifier: fileURLToPath(new URL(antiSlopEffectPluginFile, import.meta.url))
} as const;

const betterResultPluginFile = import.meta.url.endsWith(".ts")
  ? "./better-result-plugin.ts"
  : "./better-result-plugin.mjs";

const betterResultPlugin = {
  name: "better-result",
  specifier: fileURLToPath(new URL(betterResultPluginFile, import.meta.url))
} as const;

const frameworkNames = [
  "better-result",
  "effect",
  "react",
  "react-doctor",
  "shadcn",
  "tanstack"
] as const;

type Framework = (typeof frameworkNames)[number];

type FrameworkScopes = Record<Framework, string[]>;

export interface DetectedFrameworks extends FrameworkScopes {
  playwright: string[];
}

const localRequire = createRequire(import.meta.url);

const reactDoctorPlugin = {
  name: "react-doctor",
  specifier: localRequire.resolve("oxlint-plugin-react-doctor")
};

const reactDoctor = { ...selectJsPlugins(["react-doctor"]), jsPlugins: [reactDoctorPlugin] };
const tanstackDoctor = { ...tanstackReactDoctor, jsPlugins: [reactDoctorPlugin] };

const bundledShadcn = {
  ...shadcn,
  jsPlugins: [{ name: "shadcn", specifier: localRequire.resolve("@shadcn/lint") }]
};

interface FrameworkConfig {
  callerRules: DummyRuleMap;
  extends: OxlintConfig[];
  jsPlugins: NonNullable<OxlintConfig["jsPlugins"]>;
  overrides: OxlintOverride[];
  rules: DummyRuleMap;
  settings: NonNullable<OxlintConfig["settings"]>;
}

interface PlacedPreset {
  directories: string[];
  preset: OxlintConfig;
}

interface FrameworkPresets {
  jsPluginNamespaces: readonly string[];
  // Merge into root `rules` when covering `"."` so base root rules (like `perfectionist/sort-objects`) do not override it.
  overlayRootRules?: boolean;
  presets: (directories: string[], scopes: FrameworkScopes) => PlacedPreset[];
}

const effectPreset: OxlintConfig = {
  jsPlugins: [antiSlopEffectPlugin],
  rules: {
    "anti-slop-effect/no-manual-effect-error-tag": "error",
    "anti-slop-effect/no-manual-tag-comparison": "error",
    "anti-slop-effect/no-manual-tagged-construction": "error",
    "anti-slop-effect/no-service-constructor-imports": "error",
    "anti-slop-effect/prefer-effect-match": "error",
    // Effect.gen and Effect.fn take anonymous generator functions.
    "func-names": ["error", "always", { generators: "never" }],
    // Effect.all runs entries in key order, and Schema field order sets encoded JSON key order.
    "perfectionist/sort-objects": [
      "error",
      {
        type: "unsorted",
        useConfigurationIf: { callingFunctionNamePattern: "^(Effect\\.all(With)?$|Schema\\.)" }
      },
      {
        type: "unsorted",
        useConfigurationIf: {
          matchesAstSelector:
            'ObjectExpression:has(> Property[value.callee.object.name="Schema"], > Property[value.object.name="Schema"])'
        }
      },
      { partitionByComment: true }
    ],
    // Effect uses `void` as a generic success type in Deferred.make<void>() and Effect.callback<void, ...>().
    "typescript/no-invalid-void-type": "off",
    // Matches Effect.forEach by method name and suggests a for...of loop that drops Effect semantics.
    "unicorn/no-array-for-each": "off",
    // Mistakes callbacks in data-first calls like Effect.flatMap(x, fn) and Struct.map(obj, fn) for Array thisArg.
    "unicorn/no-array-method-this-argument": "off",
    // Flags curried `class X extends Schema.TaggedError<X>()(...)` factories, which do not throw.
    "unicorn/throw-new-error": "off"
  }
};

const betterResultPreset: OxlintConfig = {
  jsPlugins: [betterResultPlugin],
  rules: {
    "better-result/no-plain-result-error": "error",
    "better-result/no-tagged-error-outside-errors-file": "error",
    // Flags `class X extends TaggedError("X")<Props> {}` as missing `new`.
    "unicorn/throw-new-error": "off"
  }
};

const frameworkPresets: Record<Framework, FrameworkPresets> = {
  "better-result": {
    jsPluginNamespaces: ["better-result"],
    presets: (directories) => [{ directories, preset: betterResultPreset }]
  },
  effect: {
    jsPluginNamespaces: ["anti-slop-effect"],
    overlayRootRules: true,
    presets: (directories) => [{ directories, preset: effectPreset }]
  },
  react: { jsPluginNamespaces: [], presets: (directories) => [{ directories, preset: react }] },
  "react-doctor": {
    jsPluginNamespaces: ["react-doctor"],
    presets: (directories, scopes) => [
      { directories, preset: reactDoctor },
      // React Doctor's TanStack rules belong where both frameworks apply.
      {
        directories: overlap(directories, scopes.tanstack),
        preset: tanstackDoctor
      }
    ]
  },
  shadcn: {
    jsPluginNamespaces: ["shadcn"],
    presets: (directories) => [{ directories, preset: bundledShadcn }]
  },
  tanstack: {
    jsPluginNamespaces: [],
    presets: (directories) => [{ directories, preset: tanstack }]
  }
};

const manifestSchema = z.object({
  dependencies: z.record(z.string(), z.unknown()).optional(),
  devDependencies: z.record(z.string(), z.unknown()).optional(),
  peerDependencies: z.record(z.string(), z.unknown()).optional(),
  workspaces: z
    .union([z.array(z.string()), z.object({ packages: z.array(z.string()).optional() })])
    .optional()
});

type Manifest = z.infer<typeof manifestSchema>;

const pnpmWorkspaceSchema = z.object({ packages: z.array(z.string()).optional() }).nullable();

/** Vite+ can load the config from a subdirectory. Walk up to `.git` to include sibling packages. */
export function findRepositoryRoot(start = process.cwd()): string {
  for (let directory = start; ; directory = path.dirname(directory)) {
    if (existsSync(path.join(directory, ".git"))) {
      return directory;
    }

    if (path.dirname(directory) === directory) {
      return start;
    }
  }
}

export function detectFrameworks(root: string): DetectedFrameworks {
  const rootManifest = readManifest(root);

  const scopes: Omit<DetectedFrameworks, "react-doctor"> = {
    "better-result": [],
    effect: [],
    playwright: [],
    react: [],
    shadcn: [],
    tanstack: []
  };

  const workspaces = workspaceDirectories(root, rootManifest ?? {});

  for (const directory of [".", ...workspaces]) {
    const packageRoot = path.join(root, directory);

    const dependencies = new Set(
      dependencyNames(directory === "." ? rootManifest : readManifest(packageRoot))
    );

    if (dependencies.has("better-result")) {
      scopes["better-result"].push(directory);
    }

    if (dependencies.has("effect")) {
      scopes.effect.push(directory);
    }

    if (dependencies.has("@playwright/test")) {
      scopes.playwright.push(directory);
    }

    if (dependencies.has("react")) {
      scopes.react.push(directory);
    }

    if (dependencies.has("@tanstack/react-router") || dependencies.has("@tanstack/react-start")) {
      scopes.tanstack.push(directory);
    }

    if (statSync(path.join(packageRoot, "components.json"), { throwIfNoEntry: false })?.isFile()) {
      scopes.shadcn.push(directory);
    }
  }

  return { ...scopes, "react-doctor": scopes.react };
}

function normalizeRuleName(rule: string): string {
  return rule.startsWith("eslint/") ? rule.slice("eslint/".length) : rule;
}

/**
 * Oxlint applies overrides after root rules. Apply matching caller rules in an override after
 * directory-scoped presets so the caller can still override them.
 */
export function resolveFrameworks(scopes: FrameworkScopes, rules: DummyRuleMap): FrameworkConfig {
  const resolved: FrameworkConfig = {
    callerRules: {},
    extends: [],
    jsPlugins: [],
    overrides: [],
    rules: {},
    settings: {}
  };

  const callerRuleNames = new Set(Object.keys(rules).map(normalizeRuleName));
  const scopedJsPluginNamespaces = new Set<string>();

  for (const framework of frameworkNames) {
    const directories = scopes[framework];

    if (directories.length === 0) {
      continue;
    }

    const { jsPluginNamespaces, overlayRootRules, presets } = frameworkPresets[framework];
    const placed = presets(directories, scopes).filter((entry) => entry.directories.length > 0);

    if (!directories.includes(".")) {
      for (const namespace of jsPluginNamespaces) {
        scopedJsPluginNamespaces.add(namespace);
      }
    }

    for (const { directories: presetDirectories, preset } of placed) {
      resolved.settings = { ...resolved.settings, ...preset.settings };

      if (presetDirectories.includes(".")) {
        if (overlayRootRules && preset.rules) {
          if (preset.jsPlugins) {
            resolved.jsPlugins.push(...preset.jsPlugins);
          }

          for (const [rule, value] of Object.entries(preset.rules)) {
            if (!callerRuleNames.has(normalizeRuleName(rule))) {
              resolved.rules[rule] = value;
            }
          }
        } else {
          resolved.extends.push(preset);
        }
      } else {
        resolved.overrides.push(...scopePreset(preset, presetDirectories));
      }
    }

    const scoped = [
      ...new Set(
        placed.flatMap((entry) => (entry.directories.includes(".") ? [] : entry.directories))
      )
    ];

    const plugins = placed.flatMap(({ preset }) => preset.plugins ?? []);
    const namespaces = new Set<string>([...plugins, ...jsPluginNamespaces]);

    const presetRuleNames = new Set(
      placed.flatMap(({ preset }) => Object.keys(preset.rules ?? {}).map(normalizeRuleName))
    );

    const tuning = Object.entries(rules).filter(
      ([rule]) =>
        namespaces.has(rule.split("/")[0] ?? "") || presetRuleNames.has(normalizeRuleName(rule))
    );

    if (scoped.length > 0 && tuning.length > 0) {
      const override: OxlintOverride = {
        files: withinDirectories(scoped, ["**"]),
        rules: Object.fromEntries(tuning)
      };

      if (plugins.length > 0) {
        // A scoped override must list its built-in plugins again for Oxlint to apply their rule changes.
        override.plugins = plugins;
      }

      resolved.overrides.push(override);
    }
  }

  // Oxlint loads override-scoped JS plugins globally, so root `rules` entries for them would
  // apply outside their directories.
  resolved.callerRules = Object.fromEntries(
    Object.entries(rules).filter(
      ([rule]) => !scopedJsPluginNamespaces.has(rule.split("/")[0] ?? "")
    )
  );

  return resolved;
}

function scopePreset(preset: OxlintConfig, directories: readonly string[]): OxlintOverride[] {
  const scoped: OxlintOverride = { files: withinDirectories(directories, ["**"]) };

  if (preset.plugins) {
    scoped.plugins = preset.plugins;
  }

  if (preset.jsPlugins) {
    scoped.jsPlugins = preset.jsPlugins;
  }

  if (preset.rules) {
    scoped.rules = preset.rules;
  }

  return [
    scoped,
    ...(preset.overrides ?? []).map((override) => {
      const nested: OxlintOverride = {
        ...override,
        files: withinDirectories(directories, override.files)
      };

      if (override.excludeFiles) {
        nested.excludeFiles = withinDirectories(directories, override.excludeFiles);
      }

      return nested;
    })
  ];
}

export function withinDirectories(
  directories: readonly string[],
  globs: readonly string[]
): string[] {
  return directories.flatMap((directory) => globs.map((glob) => `${directory}/${glob}`));
}

function covers(parent: string, directory: string): boolean {
  return parent === "." || directory === parent || directory.startsWith(`${parent}/`);
}

/** Returns the directories covered by both scopes, keeping the narrower directory of each pair. */
function overlap(left: readonly string[], right: readonly string[]): string[] {
  return [
    ...new Set(
      left.flatMap((outer) =>
        right.flatMap((inner) => {
          if (covers(outer, inner)) {
            return [inner];
          }

          return covers(inner, outer) ? [outer] : [];
        })
      )
    )
  ];
}

function readManifest(directory: string): Manifest | undefined {
  const file = path.join(directory, "package.json");

  return existsSync(file)
    ? manifestSchema.parse(JSON.parse(readFileSync(file, "utf-8")))
    : undefined;
}

function dependencyNames(manifest: Manifest | undefined): string[] {
  return Object.keys({
    ...manifest?.dependencies,
    ...manifest?.devDependencies,
    ...manifest?.peerDependencies
  });
}

function workspaceDirectories(root: string, manifest: Manifest): string[] {
  const pnpmWorkspace = path.join(root, "pnpm-workspace.yaml");

  const patterns = [
    ...(Array.isArray(manifest.workspaces)
      ? manifest.workspaces
      : (manifest.workspaces?.packages ?? [])),
    ...(existsSync(pnpmWorkspace)
      ? (pnpmWorkspaceSchema.parse(parse(readFileSync(pnpmWorkspace, "utf-8")))?.packages ?? [])
      : [])
  ];

  const expand = (globs: string[]) =>
    new Set(
      globs
        .flatMap((glob) => globSync(glob, { cwd: root }))
        .map((match) => path.posix.normalize(match.split(path.sep).join("/")))
    );

  const excluded = expand(
    patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1))
  );

  return [...expand(patterns.filter((pattern) => !pattern.startsWith("!")))].filter(
    (directory) =>
      directory !== "." &&
      // Package managers skip node_modules when they expand workspace globs.
      !directory.split("/").includes("node_modules") &&
      !excluded.has(directory) &&
      existsSync(path.join(root, directory, "package.json"))
  );
}
