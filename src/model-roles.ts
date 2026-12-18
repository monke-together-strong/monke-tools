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

const OPUS: ModelPreference = { effort: "high", model: "claude-opus-5-5", provider: "claudeAgent" };
const NEON: ModelPreference = { effort: "high", model: "gemini-4-neon", provider: "antigravity" };
export const ASTRA: ModelPreference = { effort: "high", model: "gpt-6.3-astra", provider: "codex" };
const SOL: ModelPreference = { effort: "high", model: "gpt-6.2-sol", provider: "codex" };

const OPUS_XHIGH: ModelPreference = { ...OPUS, effort: "xhigh" };
const NEON_XHIGH: ModelPreference = { ...NEON, effort: "xhigh" };

const DEFAULT_MODELS: Record<ModelRole, ModelPreferences> = {
  council: [OPUS_XHIGH, ASTRA, NEON_XHIGH],
  "council-smart": [
    { effort: "high", model: "claude-fable-5-2", provider: "claudeAgent" },
    { ...ASTRA, effort: "xhigh" },
    NEON_XHIGH
  ],
  implementer: [OPUS],
  performance: [ASTRA, NEON_XHIGH],
  "post-merge": [OPUS],
  reviewer: [OPUS, ASTRA, NEON],
  writer: [NEON, OPUS]
};

const WORK_MODELS: Record<ModelRole, ModelPreferences> = {
  ...DEFAULT_MODELS,
  council: [OPUS_XHIGH, SOL, NEON_XHIGH],
  "council-smart": [OPUS_XHIGH, { ...SOL, effort: "xhigh" }, NEON_XHIGH],
  performance: [OPUS_XHIGH, NEON_XHIGH],
  reviewer: [SOL, NEON]
};

const FALLBACK_LABELS = ["", "fallback ", "then "];

function activePreset(config: GlobalMonkeConfig) {
  return config.modelPreset === "work"
    ? ({ defaults: WORK_MODELS, key: "workModels" } as const)
    : ({ defaults: DEFAULT_MODELS, key: "models" } as const);
}

export function modelPreferences(runtime: Runtime, role: ModelRole) {
  const config = loadGlobalMonkeConfig(getMonkeHome(runtime));
  const { defaults, key } = activePreset(config);

  return config[key]?.[role] ?? defaults[role];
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
  const parallel = role === "council" || role === "council-smart" || role === "performance";
  const preferences = modelPreferences(runtime, role);

  const line = preferences
    .map(({ effort, model }, index) => {
      const label = parallel ? "" : FALLBACK_LABELS[Math.min(index, 2)];

      return `${label}${model} ${effort}`;
    })
    .join(", ");

  const note =
    role === "reviewer" && preferences.length > 1
      ? " (use the first available model from a different family than the author)"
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
  const { key } = activePreset(config);

  saveGlobalMonkeConfig(home, { ...config, [key]: { ...config[key], [role]: models } });
  runModelsGet(runtime, role);
}

export function runModelsReset(runtime: Runtime, role: ModelRole) {
  const home = getMonkeHome(runtime);
  const config = loadGlobalMonkeConfig(home);
  const { key } = activePreset(config);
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
