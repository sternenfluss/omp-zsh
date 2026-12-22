import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { splitModelSpec } from "../models.ts";

export interface RoutingCategoryConfig {
  models: string[];
  thinking?: string;
}

export interface RoutingProfileConfig {
  category?: string;
  model?: string;
  models?: string[];
  thinking?: string;
}

export interface NextRoutingConfig {
  profiles: Record<string, RoutingProfileConfig>;
  categories: Record<string, RoutingCategoryConfig>;
}

export interface ResolvedRoute {
  profile?: string;
  category?: string;
  model: string;
  thinking?: string;
  fallbackModels: string[];
  configPath?: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") return value.split(",").map((item) => item.trim()).filter(Boolean);
  if (!Array.isArray(value)) return [];
  return value.map(stringValue).filter((item): item is string => Boolean(item));
}

function parseCategory(value: unknown): RoutingCategoryConfig | undefined {
  if (Array.isArray(value) || typeof value === "string") {
    const models = stringList(value);
    return models.length > 0 ? { models } : undefined;
  }
  const obj = record(value);
  if (!obj) return undefined;
  const models = stringList(obj.models ?? obj.model ?? obj.fallback);
  if (models.length === 0) return undefined;
  const thinking = stringValue(obj.thinking);
  return { models, ...(thinking ? { thinking } : {}) };
}

function parseProfile(value: unknown): RoutingProfileConfig | undefined {
  if (typeof value === "string") return { category: value.trim() || undefined };
  const obj = record(value);
  if (!obj) return undefined;
  const category = stringValue(obj.category);
  const model = stringValue(obj.model);
  const models = stringList(obj.models);
  const thinking = stringValue(obj.thinking);
  if (!category && !model && models.length === 0 && !thinking) return undefined;
  return {
    ...(category ? { category } : {}),
    ...(model ? { model } : {}),
    ...(models.length > 0 ? { models } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

export function parseNextRoutingConfig(raw: string): NextRoutingConfig {
  try {
    const root = record(Bun.JSONC.parse(raw));
    if (!root) return { profiles: {}, categories: {} };
    const profiles: Record<string, RoutingProfileConfig> = Object.create(null);
    const profileRoot = record(root.profiles);
    if (profileRoot) {
      for (const [name, value] of Object.entries(profileRoot)) {
        const parsed = parseProfile(value);
        if (parsed) profiles[name.trim().toLowerCase()] = parsed;
      }
    }
    const categories: Record<string, RoutingCategoryConfig> = Object.create(null);
    const categoryRoot = record(root.categories);
    if (categoryRoot) {
      for (const [name, value] of Object.entries(categoryRoot)) {
        const parsed = parseCategory(value);
        if (parsed) categories[name.trim().toLowerCase()] = parsed;
      }
    }
    return { profiles, categories };
  } catch {
    return { profiles: {}, categories: {} };
  }
}

export function nextRoutingConfigPaths(cwd = process.cwd(), env: Record<string, string | undefined> = process.env): string[] {
  const explicit = stringValue(env.OMP_ZSH_NEXT_CONFIG);
  const paths = explicit ? [explicit] : [];
  const project = join(resolve(cwd), ".omp-zsh", "next.jsonc");
  const user = join(stringValue(env.HOME) ?? homedir(), ".omp-zsh", "next.jsonc");
  if (!paths.includes(project)) paths.push(project);
  if (!paths.includes(user)) paths.push(user);
  return paths;
}

export function loadNextRoutingConfig(cwd = process.cwd(), env: Record<string, string | undefined> = process.env): NextRoutingConfig & { configPath?: string } {
  for (const path of nextRoutingConfigPaths(cwd, env)) {
    if (!existsSync(path)) continue;
    try {
      return { ...parseNextRoutingConfig(readFileSync(path, "utf8")), configPath: path };
    } catch {
      return { profiles: {}, categories: {}, configPath: path };
    }
  }
  return { profiles: {}, categories: {} };
}

function dedupeModels(models: readonly string[], exclude?: string): string[] {
  const seen = new Set<string>();
  const excluded = exclude ? splitModelSpec(exclude).model : "";
  const result: string[] = [];
  for (const raw of models) {
    const model = raw.trim();
    if (!model) continue;
    const key = splitModelSpec(model).model;
    if (key === excluded || seen.has(key)) continue;
    seen.add(key);
    result.push(model);
  }
  return result;
}

export function resolveNextRoute(opts: {
  profile?: string;
  category?: string;
  explicitModel?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
}): ResolvedRoute | undefined {
  if (opts.explicitModel) return undefined;
  const env = opts.env ?? process.env;
  const profileName = stringValue(opts.profile ?? env.OMP_ZSH_PROFILE)?.toLowerCase();
  const requestedCategory = stringValue(opts.category ?? env.OMP_ZSH_CATEGORY)?.toLowerCase();
  if (!profileName && !requestedCategory) return undefined;

  const config = loadNextRoutingConfig(opts.cwd, env);
  const profile = profileName ? config.profiles[profileName] : undefined;
  if (profileName && !profile) return undefined;
  const categoryName = (requestedCategory || profile?.category)?.toLowerCase();
  const category = categoryName ? config.categories[categoryName] : undefined;
  if (categoryName && !category) return undefined;
  const candidates = profile?.models?.length
    ? profile.models
    : profile?.model
      ? [profile.model]
      : category?.models ?? [];
  if (candidates.length === 0) return undefined;
  const model = candidates[0]!;
  const chain = category && candidates !== category.models ? [...candidates, ...category.models] : candidates;
  const fallbackModels = dedupeModels(chain, model);
  return {
    ...(profileName ? { profile: profileName } : {}),
    ...(categoryName ? { category: categoryName } : {}),
    model,
    thinking: profile?.thinking ?? category?.thinking,
    fallbackModels,
    ...(config.configPath ? { configPath: config.configPath } : {}),
  };
}

/** Called only after the retry policy admits a retry. Prefer OMP's status over display text. */
export function isFallbackEligible(input: { message?: string; error?: unknown }): boolean {
  const error = record(input.error);
  if (error?.retryable === false) return false;
  const status = error?.httpStatus ?? error?.status;
  if (typeof status === "number") return status === 429 || (status >= 500 && status < 600);
  const text = input.message || stringValue(error?.message) || stringValue(input.error) || "";
  return /\b(?:429|5\d\d|too many requests|rate[ -]?limit(?:ed|ing)?|overloaded(?:_error)?|service unavailable|internal server error|bad gateway|gateway timeout)\b/i.test(text);
}

export function formatRoute(route: ResolvedRoute | undefined): string {
  if (!route) return "No active M3 routing profile.";
  const label = [route.profile && `profile=${route.profile}`, route.category && `category=${route.category}`].filter(Boolean).join(" ");
  const fallbacks = route.fallbackModels.length > 0 ? ` · fallback: ${route.fallbackModels.join(", ")}` : "";
  return `${label || "route"} · ${route.model}${route.thinking ? `:${route.thinking}` : ""}${fallbacks}`;
}

if (import.meta.main) {
  const [subcmd] = process.argv.slice(2);
  if (subcmd === "list") {
    const config = loadNextRoutingConfig();
    for (const name of Object.keys(config.profiles).sort()) process.stdout.write(`${name}\tprofile\n`);
    for (const name of Object.keys(config.categories).sort()) process.stdout.write(`${name}\tcategory\n`);
  } else {
    const route = resolveNextRoute({});
    if (!route && subcmd === "select") {
      process.stderr.write(`Unknown or empty routing profile/category: ${process.env.OMP_ZSH_PROFILE || process.env.OMP_ZSH_CATEGORY}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write(`${formatRoute(route)}\n`);
    }
  }
}
