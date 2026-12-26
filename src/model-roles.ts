import { MonkeError } from "./errors.ts";
import {
  loadGlobalMonkeConfig,
  ModelPreferencesSchema,
  saveGlobalMonkeConfig
} from "./global-config.ts";
import type {
  GlobalMonkeConfig,
  ModelPreference,
  ModelPreferences,
  ModelPreset,
  ModelRole
} from "./global-config.ts";
import { getMonkeHome } from "./runtime.ts";
import type { Runtime } from "./types.ts";
import { unwrapBoundaryResult } from "./validation.ts";

const OPUS_5_5: ModelPreference = {
  effort: "high",
  model: "claude-opus-5-5",
  provider: "claudeAgent"
};

const OPUS_5_6: ModelPreference = {
  effort: "high",
  model: "claude-opus-5-6",
  provider: "claudeAgent"
};

const NEON: ModelPreference = { effort: "high", model: "gemini-4-neon", provider: "antigravity" };
export const ASTRA: ModelPreference = { effort: "high", model: "gpt-6.3-astra", provider: "codex" };
const SOL: ModelPreference = { effort: "high", model: "gpt-6.2-sol", provider: "codex" };

const COUNCIL_OPUS: ModelPreference = { ...OPUS_5_6, effort: "xhigh" };

const NEON_XHIGH: ModelPreference = { ...NEON, effort: "xhigh" };

interface ModelRoleDefinition {
  models: ModelPreferences;
  selection: "parallel" | "first-available" | "first-available-different-family";
  workModels?: ModelPreferences;
}

const ROLE_DEFINITIONS: Record<ModelRole, ModelRoleDefinition> = {
  council: {
    models: [COUNCIL_OPUS, ASTRA, NEON_XHIGH],
    selection: "parallel",
    workModels: [COUNCIL_OPUS, SOL, NEON_XHIGH]
  },
  "council-smart": {
    models: [COUNCIL_OPUS, { ...ASTRA, effort: "xhigh" }, NEON_XHIGH],
    selection: "parallel",
    workModels: [COUNCIL_OPUS, { ...SOL, effort: "xhigh" }, NEON_XHIGH]
  },
  implementer: { models: [OPUS_5_6], selection: "first-available" },
  performance: {
    models: [ASTRA, NEON_XHIGH],
    selection: "parallel",
    workModels: [{ ...OPUS_5_5, effort: "xhigh" }, NEON_XHIGH]
  },
  "post-merge": { models: [OPUS_5_5], selection: "first-available" },
  reviewer: {
    models: [ASTRA, OPUS_5_5, NEON],
    selection: "first-available-different-family",
    workModels: [SOL, NEON]
  },
  writer: { models: [NEON, OPUS_5_5], selection: "first-available" }
};

const FALLBACK_LABELS = ["", "fallback ", "then "];

function activePresetKey(config: GlobalMonkeConfig) {
  return config.modelPreset === "work" ? "workModels" : "models";
}

export function modelPreferences(runtime: Runtime, role: ModelRole) {
  const config = loadGlobalMonkeConfig(getMonkeHome(runtime));
  const key = activePresetKey(config);
  const definition = ROLE_DEFINITIONS[role];

  return config[key]?.[role] ?? definition[key] ?? definition.models;
}

export function runModelsPreset(runtime: Runtime, preset?: ModelPreset) {
  const home = getMonkeHome(runtime);
  const config = loadGlobalMonkeConfig(home);
  const current = config.modelPreset ?? "default";

  if (preset && preset !== current) {
    saveGlobalMonkeConfig(home, { ...config, modelPreset: preset });
  }

  runtime.writeStdout(`${preset ?? current}\n`);
}

export function runModelsGet(runtime: Runtime, role: ModelRole) {
  const { selection } = ROLE_DEFINITIONS[role];
  const preferences = modelPreferences(runtime, role);

  const line = preferences
    .map(({ effort, model }, index) => {
      const label = selection === "parallel" ? "" : FALLBACK_LABELS[Math.min(index, 2)];

      return `${label}${model} ${effort}`;
    })
    .join(", ");

  const note =
    selection === "first-available-different-family" && preferences.length > 1
      ? " (use the first available model from a different family)"
      : "";

  runtime.writeStdout(`${line}${note}\n`);
}

export function runModelsSet(runtime: Runtime, role: ModelRole, entries: string[]) {
  const preferences = entries.map((entry) => {
    const match = /^(?<provider>[^:]+):(?<model>.+):(?<effort>[^:]+)$/u.exec(entry);

    if (!match?.groups) {
      throw new MonkeError(`Expected provider:model:effort, received "${entry}".`);
    }

    return match.groups;
  });

  const models = unwrapBoundaryResult(
    ModelPreferencesSchema.safeParse(preferences),
    `models.${role}`
  );

  const home = getMonkeHome(runtime);
  const config = loadGlobalMonkeConfig(home);
  const key = activePresetKey(config);

  saveGlobalMonkeConfig(home, { ...config, [key]: { ...config[key], [role]: models } });
  runModelsGet(runtime, role);
}

export function runModelsReset(runtime: Runtime, role: ModelRole) {
  const home = getMonkeHome(runtime);
  const config = loadGlobalMonkeConfig(home);
  const key = activePresetKey(config);
  const overrides = config[key];

  if (overrides?.[role]) {
    const { [role]: _removed, ...remaining } = overrides;

    saveGlobalMonkeConfig(home, {
      ...config,
      [key]: Object.keys(remaining).length > 0 ? remaining : undefined
    });
  }

  runModelsGet(runtime, role);
}
