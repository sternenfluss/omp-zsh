import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface ModelPresetEntry {
  name: string;
  scope: "project" | "global";
  modelRoles: Record<string, string | null>;
  defaultThinkingLevel?: string;
  active: boolean;
}

type Config = Record<string, unknown>;

function record(value: unknown): Config | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Config
    : undefined;
}

function readConfig(dir: string): Config {
  for (const filename of ["config.yml", "config.yaml"]) {
    try {
      const parsed = record(Bun.YAML.parse(readFileSync(join(dir, filename), "utf8")));
      if (parsed) return parsed;
    } catch {
      // Missing or malformed config does not prevent the other scope from loading.
    }
  }
  return {};
}

function roles(value: unknown): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const [role, model] of Object.entries(record(value) ?? {})) {
    if (typeof model === "string" && model.trim()) result[role] = model.trim();
    else if (model === null) result[role] = null;
  }
  return result;
}

function effectiveRoles(
  base: Record<string, string | null>,
  overrides: Record<string, string | null>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [role, model] of Object.entries(base)) {
    if (typeof model === "string" && model.trim()) result[role] = model.trim();
  }
  for (const [role, model] of Object.entries(overrides)) {
    if (model === null) delete result[role];
    else result[role] = model;
  }
  return result;
}

function sameRoles(left: Record<string, string>, right: Record<string, string>): boolean {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
}

/** Loads both config scopes, resolving project values and the selected preset. */
export function loadModelPresets(cwd: string, agentDir: string): {
  presets: ModelPresetEntry[];
  currentRoles: Record<string, string>;
  currentThinking?: string;
  selectedPreset?: string;
} {
  const global = readConfig(agentDir);
  const project = readConfig(join(cwd, ".omp"));
  const baseRoles = effectiveRoles(roles(global.modelRoles), roles(project.modelRoles));
  const thinking =
    (typeof project.defaultThinkingLevel === "string" && project.defaultThinkingLevel.trim()
      ? project.defaultThinkingLevel.trim()
      : undefined) ??
    (typeof global.defaultThinkingLevel === "string" && global.defaultThinkingLevel.trim()
      ? global.defaultThinkingLevel.trim()
      : undefined);
  const selected = Object.hasOwn(project, "modelPreset")
    ? typeof project.modelPreset === "string" && project.modelPreset.trim()
      ? project.modelPreset.trim()
      : undefined
    : typeof global.modelPreset === "string" && global.modelPreset.trim()
      ? global.modelPreset.trim()
      : undefined;
  const byName = new Map<string, ModelPresetEntry>();

  for (const [scope, config] of [["global", global], ["project", project]] as const) {
    for (const [name, raw] of Object.entries(record(config.modelPresets) ?? {})) {
      const preset = record(raw);
      if (!preset || !record(preset.modelRoles)) continue;
      const modelRoles = roles(preset.modelRoles);
      const defaultThinkingLevel =
        typeof preset.defaultThinkingLevel === "string" && preset.defaultThinkingLevel.trim()
          ? preset.defaultThinkingLevel.trim()
          : undefined;
      byName.set(name, { name, scope, modelRoles, defaultThinkingLevel, active: false });
    }
  }

  const presets = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  const activePreset = selected ? byName.get(selected) : undefined;
  const currentRoles = activePreset ? effectiveRoles(baseRoles, activePreset.modelRoles) : baseRoles;
  const currentThinking = activePreset?.defaultThinkingLevel ?? thinking;
  for (const preset of presets) {
    preset.active = selected
      ? preset.name === selected
      : sameRoles(effectiveRoles(baseRoles, preset.modelRoles), baseRoles) &&
        preset.defaultThinkingLevel === thinking;
  }

  return {
    presets,
    currentRoles,
    currentThinking,
    ...(activePreset ? { selectedPreset: activePreset.name } : {}),
  };
}
