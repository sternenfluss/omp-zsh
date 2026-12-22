import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, readConfigDefaultModel } from "./session.ts";

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "persistent",
  "auto",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const THINKING_SET = new Set<string>(THINKING_LEVELS);

export interface ModelSpecParts {
  model: string;
  thinking?: ThinkingLevel;
}

export function isThinkingLevel(val: string): val is ThinkingLevel {
  return THINKING_SET.has(val);
}

/**
 * Splits a model spec like "anthropic/claude-sonnet-4-5:high" into model + thinking level.
 * Only splits when the trailing ":<token>" is a valid omp thinking level, so model IDs
 * containing colons (e.g. ":free", ":8b") remain intact.
 */
export function splitModelSpec(spec: string): ModelSpecParts {
  const trimmed = spec.trim();
  const idx = trimmed.lastIndexOf(":");
  if (idx > 0) {
    const suffix = trimmed.slice(idx + 1).trim();
    if (isThinkingLevel(suffix)) {
      return {
        model: trimmed.slice(0, idx),
        thinking: suffix,
      };
    }
  }
  return { model: trimmed };
}

export interface ModelEntry {
  key: string; // provider/id
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  source: "configured" | "authed" | "usage" | "catalog";
  lastUsedAt?: number;
}

interface ModelsYamlProvider {
  models?: Array<{
    id?: string;
    name?: string;
    reasoning?: boolean;
    contextWindow?: number;
  }>;
}

interface ModelsYamlDoc {
  providers?: Record<string, ModelsYamlProvider>;
}

const PROVIDER_ENV_KEYS: Record<string, string[]> = {
  anthropic: ["ANTHROPIC_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  groq: ["GROQ_API_KEY"],
  cerebras: ["CEREBRAS_API_KEY"],
  xai: ["XAI_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  together: ["TOGETHER_API_KEY"],
  perplexity: ["PERPLEXITY_API_KEY"],
  deepinfra: ["DEEPINFRA_API_KEY"],
};

export function parseModelsYaml(content: string): ModelEntry[] {
  let doc: ModelsYamlDoc | null = null;
  try {
    doc = Bun.YAML.parse(content) as ModelsYamlDoc;
  } catch {
    return [];
  }
  if (!doc || typeof doc !== "object" || !doc.providers || typeof doc.providers !== "object") {
    return [];
  }

  const entries: ModelEntry[] = [];
  for (const [provider, cfg] of Object.entries(doc.providers)) {
    if (!cfg || !Array.isArray(cfg.models)) continue;
    for (const m of cfg.models) {
      if (!m || typeof m.id !== "string" || !m.id.trim()) continue;
      const id = m.id.trim();
      const key = id.startsWith(`${provider}/`) ? id : `${provider}/${id}`;
      entries.push({
        key,
        provider,
        id,
        name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : undefined,
        reasoning: typeof m.reasoning === "boolean" ? m.reasoning : undefined,
        contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : undefined,
        source: "configured",
      });
    }
  }
  return entries;
}

export interface AgentDbModelInfo {
  authedProviders: Set<string>;
  usageByKey: Map<string, number>;
}

export function readAgentDbModelInfo(agentDir: string = getAgentDir()): AgentDbModelInfo {
  const authedProviders = new Set<string>();
  const usageByKey = new Map<string, number>();
  const dbPath = join(agentDir, "agent.db");
  if (!existsSync(dbPath)) {
    return { authedProviders, usageByKey };
  }

  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    try {
      const creds = db
        .query("SELECT DISTINCT provider FROM auth_credentials WHERE disabled_cause IS NULL")
        .all() as Array<{ provider?: string }>;
      for (const row of creds) {
        if (typeof row.provider === "string" && row.provider) {
          authedProviders.add(row.provider);
        }
      }
    } catch {
      // table may not exist in older schemas
    }
    try {
      const usages = db
        .query("SELECT model_key, last_used_at FROM model_usage ORDER BY last_used_at DESC")
        .all() as Array<{ model_key?: string; last_used_at?: number }>;
      for (const row of usages) {
        if (typeof row.model_key === "string" && row.model_key) {
          usageByKey.set(row.model_key, typeof row.last_used_at === "number" ? row.last_used_at : 0);
        }
      }
    } catch {
      // table may not exist
    }
  } catch {
    // ignore sqlite open errors
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
  return { authedProviders, usageByKey };
}

export function parseCompleteModelsOutput(output: string): ModelEntry[] {
  const seen = new Set<string>();
  const entries: ModelEntry[] = [];
  for (const rawLine of output.split("\n")) {
    if (!rawLine) continue;
    const tab = rawLine.indexOf("\t");
    if (tab === -1) continue;
    const rawModel = rawLine.slice(0, tab).trim();
    const provider = rawLine.slice(tab + 1).trim();
    if (!rawModel || !provider) continue;
    const id = rawModel.startsWith(`${provider}/`) ? rawModel.slice(provider.length + 1) : rawModel;
    const key = `${provider}/${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({
      key,
      provider,
      id,
      source: "catalog",
    });
  }
  return entries;
}

export function loadOmpCompleteModels(): ModelEntry[] {
  try {
    const proc = Bun.spawnSync(["omp", "__complete", "models"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    if (proc.exitCode !== 0) return [];
    const text = new TextDecoder().decode(proc.stdout);
    return parseCompleteModelsOutput(text);
  } catch {
    return [];
  }
}

export interface LoadModelsOptions {
  agentDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  includeAll?: boolean;
  activeModel?: string;
  catalogLoader?: () => ModelEntry[];
}

export function loadModels(opts: LoadModelsOptions = {}): ModelEntry[] {
  const agentDir = opts.agentDir ?? getAgentDir(opts.env);
  const env = opts.env ?? process.env;
  const includeAll = Boolean(opts.includeAll);
  const catalogLoader = opts.catalogLoader ?? loadOmpCompleteModels;

  const byKey = new Map<string, ModelEntry>();

  // 1. Custom configured models from models.yml
  const modelsYmlPath = join(agentDir, "models.yml");
  if (existsSync(modelsYmlPath)) {
    try {
      const content = readFileSync(modelsYmlPath, "utf8");
      for (const entry of parseModelsYaml(content)) {
        byKey.set(entry.key, entry);
      }
    } catch {
      // ignore unreadable models.yml
    }
  }

  // 2. Auth credentials + model usage recency from agent.db
  const { authedProviders, usageByKey } = readAgentDbModelInfo(agentDir);

  // Add providers enabled via env API keys
  for (const [provider, envNames] of Object.entries(PROVIDER_ENV_KEYS)) {
    if (envNames.some((k) => Boolean(env[k]?.trim()))) {
      authedProviders.add(provider);
    }
  }

  // 3. Load catalog when --all is requested or when there are authed providers to hydrate
  if (includeAll || authedProviders.size > 0) {
    const catalog = catalogLoader();
    for (const entry of catalog) {
      if (!includeAll && !authedProviders.has(entry.provider)) continue;
      if (!byKey.has(entry.key)) {
        byKey.set(entry.key, {
          ...entry,
          source: authedProviders.has(entry.provider) ? "authed" : "catalog",
        });
      }
    }
  }

  // 4. Ensure recently used, active, and default models always appear in configured list
  const ensureKey = (rawSpec: string | null | undefined, source: ModelEntry["source"]) => {
    if (!rawSpec) return;
    const base = splitModelSpec(rawSpec.replace(/^●\s*/, "")).model;
    const slash = base.indexOf("/");
    if (slash <= 0) return;
    if (!byKey.has(base)) {
      byKey.set(base, {
        key: base,
        provider: base.slice(0, slash),
        id: base.slice(slash + 1),
        source,
      });
    }
  };

  for (const [key] of usageByKey) {
    ensureKey(key, "usage");
  }
  ensureKey(opts.activeModel, "usage");
  ensureKey(readConfigDefaultModel(opts.cwd, agentDir), "configured");

  // Attach recency timestamps
  for (const entry of byKey.values()) {
    const used = usageByKey.get(entry.key);
    if (used !== undefined) {
      entry.lastUsedAt = used;
    }
  }

  const activeBase = opts.activeModel
    ? splitModelSpec(opts.activeModel.replace(/^●\s*/, "")).model
    : "";

  const sourceRank: Record<ModelEntry["source"], number> = {
    configured: 0,
    authed: 1,
    usage: 2,
    catalog: 3,
  };

  return Array.from(byKey.values()).sort((a, b) => {
    const aActive = a.key === activeBase ? 0 : 1;
    const bActive = b.key === activeBase ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;

    const aUsed = a.lastUsedAt ?? 0;
    const bUsed = b.lastUsedAt ?? 0;
    if (aUsed !== bUsed) return bUsed - aUsed;

    const aRank = sourceRank[a.source];
    const bRank = sourceRank[b.source];
    if (aRank !== bRank) return aRank - bRank;

    return a.key.localeCompare(b.key);
  });
}

export function filterModels(models: ModelEntry[], query: string): ModelEntry[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return models;

  return models.filter((m) => {
    const haystack = `${m.key} ${m.name ?? ""} ${m.provider} ${m.id}`.toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });
}

export function formatContextWindow(tokens?: number): string {
  if (!tokens || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(tokens);
}

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2;38;5;245m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";

export function formatModelDisplay(
  entry: ModelEntry,
  activeModel?: string,
  useColor = true,
): string {
  const activeBase = activeModel ? splitModelSpec(activeModel.replace(/^●\s*/, "")).model : "";
  const isActive = entry.key === activeBase;
  const isRecent = Boolean(entry.lastUsedAt);

  const badge = isActive
    ? useColor
      ? `${GREEN}●${RESET}`
      : "*"
    : isRecent
      ? useColor
        ? `${YELLOW}★${RESET}`
        : "+"
      : " ";

  const keyStr = useColor
    ? `${isActive ? BOLD + GREEN : CYAN}${entry.provider}${RESET}${DIM}/${RESET}${isActive ? BOLD : ""}${entry.id}${RESET}`
    : entry.key;

  const metaParts: string[] = [];
  if (entry.name && entry.name.toLowerCase() !== entry.id.toLowerCase()) {
    metaParts.push(entry.name);
  }
  const ctx = formatContextWindow(entry.contextWindow);
  if (ctx) metaParts.push(ctx);
  if (entry.reasoning) metaParts.push("reasoning");

  const padLen = Math.max(2, 46 - entry.key.length);
  const pad = " ".repeat(padLen);
  const meta =
    metaParts.length > 0
      ? useColor
        ? `${pad}${DIM}${metaParts.join(" · ")}${RESET}`
        : `${pad}${metaParts.join(" · ")}`
      : "";

  return `${badge} ${keyStr}${meta}`;
}
