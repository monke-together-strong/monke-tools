import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { stringify } from "yaml";
import * as z from "zod";

import { unwrapBoundaryResult, parseOwnedYamlFile } from "./validation.ts";

const BuiltInSkillInstallTargetKindSchema = z.enum(["codex", "claude", "cursor", "antigravity"]);

export const BUILT_IN_SKILL_INSTALL_TARGET_KINDS = BuiltInSkillInstallTargetKindSchema.options;

const AbsolutePathSchema = z
  .string({ error: "must be a non-empty absolute path" })
  .refine((value) => value.trim().length > 0, {
    error: "must be a non-empty absolute path"
  })
  .refine((value) => path.isAbsolute(value), { error: "must be an absolute path" })
  .transform((value) => path.resolve(value));

// `all` selects every built-in target, including ones added by later releases.
const SkillInstallTargetPreferenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: BuiltInSkillInstallTargetKindSchema }),
  z.strictObject({ kind: z.literal("all") }),
  z.strictObject({ kind: z.literal("custom"), path: AbsolutePathSchema })
]);

export const SkillInstallPreferenceSchema = z.strictObject({
  targets: z
    .array(SkillInstallTargetPreferenceSchema)
    .min(1, {
      error: "must be a non-empty array"
    })
    .superRefine((targets, context) => {
      const seen = new Set<SkillInstallTargetPreference["kind"]>();
      const all = targets.some((target) => target.kind === "all");

      for (const [index, target] of targets.entries()) {
        if (all && target.kind !== "all" && target.kind !== "custom") {
          context.addIssue({
            code: "custom",
            message: `all already includes ${target.kind}`,
            path: [index, "kind"]
          });
        }

        if (seen.has(target.kind)) {
          context.addIssue({
            code: "custom",
            message:
              target.kind === "custom"
                ? "may contain at most one custom target"
                : `Duplicate Skill install target ${target.kind}`,
            path: [index, "kind"]
          });
        }

        seen.add(target.kind);
      }
    })
});

const ModelPreferenceSchema = z.strictObject({
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]),
  // `mt models get` prints `<model> <effort>` entries on one comma-separated line.
  model: z.string().regex(/^[^\s,\p{C}]+$/u, {
    error: "must be a non-empty model id without spaces, commas, or control characters"
  }),
  provider: z.enum(["antigravity", "claudeAgent", "codex"])
});

const modelFamily = (model: string) => model.split("-")[0];

export const ModelPreferencesSchema = z
  .tuple([ModelPreferenceSchema], ModelPreferenceSchema)
  .superRefine((preferences, context) => {
    const families = preferences.map(({ model }) => modelFamily(model));

    for (const [index, family] of families.entries()) {
      if (families.indexOf(family) !== index) {
        context.addIssue({
          code: "custom",
          message: `repeats the ${family} model family`,
          path: [index, "model"]
        });
      }
    }
  });

const ModelRolesSchema = z.strictObject({
  council: ModelPreferencesSchema.optional(),
  "council-smart": ModelPreferencesSchema.optional(),
  implementer: ModelPreferencesSchema.optional(),
  performance: ModelPreferencesSchema.optional(),
  "post-merge": ModelPreferencesSchema.optional(),
  reviewer: ModelPreferencesSchema.optional(),
  writer: ModelPreferencesSchema.optional()
});

export const MODEL_ROLES = ModelRolesSchema.keyof().options;

const ModelPresetSchema = z.enum(["default", "work"]);
export const MODEL_PRESETS = ModelPresetSchema.options;

export type ModelPreset = z.output<typeof ModelPresetSchema>;

const GlobalMonkeConfigSchema = z.strictObject({
  diffAdapter: z.enum(["codiff", "ms"]).optional(),
  modelPreset: ModelPresetSchema.optional(),
  models: ModelRolesSchema.optional(),
  skillInstallPreference: SkillInstallPreferenceSchema.optional(),
  version: z.literal(1, { error: "must be 1" }),
  workModels: ModelRolesSchema.optional()
});

export type ModelRole = (typeof MODEL_ROLES)[number];

export type ModelPreference = z.output<typeof ModelPreferenceSchema>;

export type ModelPreferences = z.output<typeof ModelPreferencesSchema>;

export type BuiltInSkillInstallTargetKind = z.output<typeof BuiltInSkillInstallTargetKindSchema>;

export type SkillInstallTargetPreference = z.output<typeof SkillInstallTargetPreferenceSchema>;

/** A target that resolves to one Agent skill root. */
export type ConcreteSkillInstallTargetPreference = Exclude<
  SkillInstallTargetPreference,
  { kind: "all" }
>;

export type SkillInstallTargetKind = ConcreteSkillInstallTargetPreference["kind"];

export type SkillInstallPreference = z.output<typeof SkillInstallPreferenceSchema>;

export type GlobalMonkeConfig = z.output<typeof GlobalMonkeConfigSchema>;

export function expandSkillInstallTargets(
  preference: SkillInstallPreference
): ConcreteSkillInstallTargetPreference[] {
  return preference.targets.flatMap((target) =>
    target.kind === "all" ? BUILT_IN_SKILL_INSTALL_TARGET_KINDS.map((kind) => ({ kind })) : [target]
  );
}

/** Load versioned Global monke config from `config.yml`, returning defaults when absent. */
export function loadGlobalMonkeConfig(home: string): GlobalMonkeConfig {
  const configPath = getGlobalConfigPath(home);

  if (!existsSync(configPath)) {
    return { version: 1 };
  }

  return parseOwnedYamlFile(configPath, GlobalMonkeConfigSchema);
}

export function saveGlobalMonkeConfig(home: string, config: GlobalMonkeConfig) {
  const configPath = getGlobalConfigPath(home);
  const parsed = unwrapBoundaryResult(GlobalMonkeConfigSchema.safeParse(config), configPath);
  mkdirSync(home, { recursive: true });
  writeFileSync(configPath, stringify(parsed), "utf-8");
}

function getGlobalConfigPath(home: string) {
  return path.join(home, "config.yml");
}
