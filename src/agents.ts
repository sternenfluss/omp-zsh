#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isThinkingLevel } from "./models.ts";
import {
  FZF_BASE_ARGS,
  canUseInteractiveFzf,
  formatFzfHeader,
  getFzfPaneWidth,
  getFzfPreviewWindow,
  runFzf,
  shQuote,
} from "./fzf.ts";
import {
  formatRelativeTime,
  getAgentDir,
  readConfigModelRole,
  resolveConfigPath,
  shortenPath,
  truncateText,
} from "./session.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const MAGENTA = "\x1b[35m";
const RED = "\x1b[31m";

export type AgentMode = "primary" | "subagent" | "all";
export type AgentSource = "project" | "user" | "plugin" | "bundled" | "builtin";

export interface AgentProfile {
  name: string;
  description: string;
  mode: AgentMode;
  source: AgentSource;
  filePath?: string;
  tools?: string[];
  spawns?: string[] | "*";
  model?: string;
  thinkingLevel?: string;
  prewalk?: boolean | string;
  advisor?: boolean | string;
  autoloadSkills?: string[];
  promptMode: "append" | "replace";
  approvalMode?: string;
  serviceTier?: string;
  badge?: string;
  systemPrompt: string;
  aliases?: string[];
}

export interface TaskAgentOverrides {
  modelOverrides: Record<string, string | string[]>;
  prewalk: Record<string, string | boolean>;
  advisor: Record<string, string | boolean>;
  disabledAgents: string[];
}

export interface AgentEntry extends AgentProfile {
  overrideModel?: string;
  overridePrewalk?: string | boolean;
  overrideAdvisor?: string | boolean;
  disabled: boolean;
}

export interface CompileAgentOptions {
  cwd?: string;
  agentDir?: string;
  hasModelOverride?: boolean;
  hasServiceTierOverride?: boolean;
  hasApprovalOverride?: boolean;
}

export interface CompiledAgentFlags {
  agentName: string;
  badge: string;
  resolvedModel?: string;
  runnerArgs: string[];
}

export interface PsUnitEntry {
  id: string;
  kind: string;
  scopeKind: string;
  scopeDir?: string;
  key: string;
  label: string;
  state: string;
  pids: number[];
  restartCount: number;
  outputBytes: number;
  leases: number;
  createdAt?: number;
  startedAt?: number;
  exitedAt?: number;
  exitCode?: number;
  command?: string;
  cwd?: string;
}

export interface PersistedSubagentEntry {
  id: string;
  agentType: string;
  sessionFile: string;
  relPath: string;
  mtimeMs: number;
  model?: string;
  requests: number;
  tokens: number;
  cost: number;
  toolsUsed: number;
  firstUserPrompt: string;
  lastAssistantPreview: string;
}

/** Reserved sentinel agent names rejected by omp's `parseAgentFields`. */
export const RESERVED_AGENT_NAMES = new Set(["main", "sub"]);

/** Built-in omp-zsh command names that take precedence over one-shot `:<agent>` dispatch. */
export const BUILTIN_META_COMMANDS = new Set([
  "settings",
  "se",
  "config",
  "cf",
  "config-edit",
  "ce",
  "1",
  "once",
  "oneshot",
  "0",
  "tmp",
  "temp",
  "ephemeral",
  "new",
  "reset",
  "n",
  "tui",
  "resume",
  "rs",
  "sessions",
  "session",
  "s",
  "continue",
  "c",
  "delete",
  "del",
  "rm",
  "model",
  "models",
  "m",
  "switch",
  "config-model",
  "cm",
  "modelpreset",
  "preset",
  "mp",
  "effort",
  "ef",
  "fast",
  "slow",
  "compact",
  "co",
  "handoff",
  "ho",
  "shake",
  "clear",
  "rename",
  "rn",
  "fork",
  "clone",
  "tree",
  "tr",
  "branch",
  "rewind",
  "rw",
  "goal",
  "btw",
  "todo",
  "td",
  "local",
  "browse",
  "url",
  "open",
  "copy",
  "y",
  "export",
  "share",
  "dump",
  "context",
  "dirs",
  "add-dir",
  "ad",
  "remove-dir",
  "rd",
  "move",
  "mv",
  "fresh",
  "trace",
  "tools",
  "mcp",
  "ssh",
  "plugins",
  "plugin",
  "pl",
  "marketplace",
  "mk",
  "reload-plugins",
  "rp",
  "skills",
  "skill",
  "sk",
  "agent",
  "a",
  "agents",
  "ag",
  "hub",
  "subagents",
  "jobs",
  "cleanse",
  "ps",
  "vibe",
  "tan",
  "team",
  "hyperplan",
  "memory",
  "mm",
  "forget-approvals",
  "fa",
  "changelog",
  "news",
  "usage",
  "stats",
  "git",
  "g",
  "diff",
  "d",
  "commit",
  "gc",
  "commit-preview",
  "cp",
  "undo",
  "u",
  "gs",
  "stash",
  "gb",
  "wt",
  "worktree",
  "pin",
  "unpin",
  "ctx",
  "info",
  "i",
  "status",
  "extensions",
  "ex",
  "help",
  "h",
  "suggest",
  "edit",
  "ed",
  "ask",
  "sage",
  "plan",
  "p",
  "architect",
  "arch",
  "doctor",
  "retry",
  "r",
  "login",
  "logout",
  "ok",
  "init",
  "green",
  "profile",
  "route",
  "refactor",
  "deslop",
  "init-deep",
  "research",
  "autoresearch",
  "ar",
  "test",
  "lint",
  "run",
  "paste",
  "steer",
  "st",
  "queue",
  "q",
  "follow-up",
  "abort",
  "stop",
  "stop-continuation",
  "watch",
  "w",
  "approve",
  "ap",
  "hud",
  "daemon",
  "ulw",
  "ultrawork",
  "ulw-plan",
  "uplan",
  "ulw-execute",
  "uexec",
  "start-work",
  "ralph",
  "loop",
  "boulder",
  "bd",
  "verify",
  "vg",
  "ops",
  "stash-prompt",
]);

const BUNDLED_SUBAGENT_ONLY = new Set(["task", "sonic", "seance"]);
const BUNDLED_ALL_AGENTS = new Set(["scout", "reviewer", "security-reviewer"]);

export const DEFAULT_BUILTIN_AGENTS: readonly AgentProfile[] = [
  {
    name: "build",
    description: "Default coding agent with full tool access",
    mode: "primary",
    source: "builtin",
    promptMode: "append",
    badge: "",
    systemPrompt: "",
  },
  {
    name: "plan",
    description: "Read-only implementation planning using modelRoles.plan",
    mode: "primary",
    source: "builtin",
    tools: ["read", "grep", "glob", "web_search", "lsp", "todo"],
    model: "@plan",
    promptMode: "append",
    badge: "📐",
    systemPrompt:
      "Planning mode (read-only): inspect the codebase thoroughly and produce a concrete, concise implementation plan (affected files, exact interfaces/invariants, edge cases, and verification steps). Do NOT edit files or run mutating commands; stop after presenting the plan for approval.",
  },
  {
    name: "ask",
    description: "Read-only codebase Q&A without modifying files",
    mode: "primary",
    source: "builtin",
    tools: ["read", "grep", "glob", "web_search", "lsp"],
    promptMode: "append",
    badge: "💬",
    aliases: ["sage"],
    systemPrompt:
      "Read-only Q&A mode: answer the user's question directly and concisely by inspecting the codebase. Do NOT modify files or run mutating commands.",
  },
  {
    name: "review",
    description: "Read-only code review focusing on bugs, regressions, and risks",
    mode: "all",
    source: "builtin",
    tools: ["read", "grep", "glob", "web_search", "lsp"],
    promptMode: "append",
    badge: "🔎",
    systemPrompt:
      "Code review mode (read-only): inspect the referenced changes or files and list findings in severity order with exact file paths, line numbers, concrete failure scenarios, and minimal fix recommendations. Do NOT edit files.",
  },
  {
    name: "scout",
    description: "Fast read-only codebase exploration using modelRoles.smol",
    mode: "all",
    source: "bundled",
    tools: ["read", "grep", "glob", "web_search", "lsp"],
    model: "@smol",
    promptMode: "append",
    badge: "🧭",
    systemPrompt:
      "Scout mode (read-only): locate relevant files, symbols, data flows, and invariants quickly and return a compact, evidence-backed summary with exact file/line citations. Do NOT modify files.",
  },
  {
    name: "reviewer",
    description: "Bundled omp code review specialist (quality, correctness, security)",
    mode: "all",
    source: "bundled",
    tools: ["read", "grep", "glob", "web_search", "lsp"],
    promptMode: "append",
    badge: "🔎",
    systemPrompt:
      "Reviewer mode (read-only): perform a thorough correctness and maintainability review of the target code or diff, prioritizing real bugs and invariant violations with file/line citations. Do NOT edit files.",
  },
  {
    name: "security-reviewer",
    description: "Bundled omp read-only security vulnerability specialist",
    mode: "all",
    source: "bundled",
    tools: ["read", "grep", "glob", "web_search", "lsp"],
    promptMode: "append",
    badge: "🛡",
    systemPrompt:
      "Security review mode (read-only): audit the target code for exploitable vulnerabilities (injection, auth/authz flaws, secrets exposure, path traversal, SSRF, unsafe deserialization) with concrete attack paths and mitigations. Do NOT edit files.",
  },
  {
    name: "task",
    description: "Bundled omp general-purpose subagent for delegated multi-step tasks",
    mode: "subagent",
    source: "bundled",
    spawns: "*",
    model: "@task",
    thinkingLevel: "auto",
    promptMode: "append",
    badge: "⚙",
    systemPrompt: "",
  },
  {
    name: "sonic",
    description: "Bundled omp low-reasoning subagent for mechanical edits or data collection",
    mode: "subagent",
    source: "bundled",
    model: "@smol",
    thinkingLevel: "medium",
    promptMode: "append",
    badge: "⚡",
    systemPrompt: "",
  },
  {
    name: "seance",
    description: "Bundled omp read-only past-session investigator subagent",
    mode: "subagent",
    source: "bundled",
    promptMode: "append",
    badge: "👻",
    systemPrompt: "",
  },
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseStringList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) {
    const out = value
      .map((item) => (typeof item === "string" ? item.trim() : String(item).trim()))
      .filter(Boolean);
    return out;
  }
  if (typeof value === "string") {
    const out = value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    return out;
  }
  return undefined;
}

function parseBoolOrString(value: unknown): boolean | string | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (trimmed.toLowerCase() === "true") return true;
    if (trimmed.toLowerCase() === "false") return false;
    return trimmed;
  }
  return undefined;
}

function inferDefaultMode(name: string, source: AgentSource): AgentMode {
  if (BUNDLED_SUBAGENT_ONLY.has(name)) return "subagent";
  if (BUNDLED_ALL_AGENTS.has(name)) return "all";
  if (source === "plugin" || source === "bundled") return "subagent";
  return "primary";
}

function inferDefaultBadge(name: string): string {
  switch (name) {
    case "build":
      return "";
    case "plan":
      return "📐";
    case "ask":
    case "sage":
      return "💬";
    case "review":
    case "reviewer":
      return "🔎";
    case "security-reviewer":
      return "🛡";
    case "scout":
      return "🧭";
    case "sonic":
      return "⚡";
    case "task":
      return "⚙";
    case "seance":
      return "👻";
    default:
      return "◆";
  }
}

/**
 * Parses an `.omp/agents/<name>.md` file (native omp frontmatter + optional omp-zsh extensions).
 * Returns `null` if invalid or if `name` is one of omp's reserved names (`main`, `sub`).
 */
export function parseAgentMarkdown(
  content: string,
  source: AgentSource,
  filePath?: string,
): AgentProfile | null {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/);
  if (!match) return null;

  let fm: Record<string, unknown> | null = null;
  try {
    fm = asRecord(Bun.YAML.parse(match[1]));
  } catch {
    return null;
  }
  if (!fm) return null;

  const rawName = asString(fm.name);
  if (!rawName) return null;
  const name = rawName.toLowerCase();
  if (RESERVED_AGENT_NAMES.has(name) || /\s/.test(name)) return null;

  const description = asString(fm.description) ?? "";
  const body = (match[2] ?? "").trim();

  let model: string | undefined;
  if (typeof fm.model === "string") {
    model = fm.model.trim() || undefined;
  } else if (Array.isArray(fm.model)) {
    const first = fm.model.find((m) => typeof m === "string" && m.trim().length > 0);
    if (typeof first === "string") model = first.trim();
  }

  const thinkingLevel = asString(fm["thinking-level"] ?? fm.thinkingLevel);
  const tools = parseStringList(fm.tools);

  let spawns: string[] | "*" | undefined;
  if (fm.spawns === "*") {
    spawns = "*";
  } else if (typeof fm.spawns === "string" && fm.spawns.trim() === "*") {
    spawns = "*";
  } else {
    const parsedSpawns = parseStringList(fm.spawns);
    if (parsedSpawns && parsedSpawns.length > 0) spawns = parsedSpawns;
  }

  const rawMode = asString(fm.mode)?.toLowerCase();
  const mode: AgentMode =
    rawMode === "primary" || rawMode === "subagent" || rawMode === "all"
      ? rawMode
      : inferDefaultMode(name, source);

  const rawPromptMode = asString(fm["prompt-mode"] ?? fm.promptMode)?.toLowerCase();
  const promptMode: "append" | "replace" = rawPromptMode === "replace" ? "replace" : "append";

  const autoloadSkills = parseStringList(fm.autoloadSkills ?? fm["autoload-skills"] ?? fm.skills);
  const aliases = parseStringList(fm.aliases)?.map((a) => a.toLowerCase());

  const badge =
    typeof fm.badge === "string" ? fm.badge.trim() : inferDefaultBadge(name);

  return {
    name,
    description,
    mode,
    source,
    ...(filePath ? { filePath } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(spawns !== undefined ? { spawns } : {}),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(parseBoolOrString(fm.prewalk) !== undefined ? { prewalk: parseBoolOrString(fm.prewalk) } : {}),
    ...(parseBoolOrString(fm.advisor) !== undefined ? { advisor: parseBoolOrString(fm.advisor) } : {}),
    ...(autoloadSkills && autoloadSkills.length > 0 ? { autoloadSkills } : {}),
    promptMode,
    ...(asString(fm["approval-mode"] ?? fm.approvalMode)
      ? { approvalMode: asString(fm["approval-mode"] ?? fm.approvalMode) }
      : {}),
    ...(asString(fm["service-tier"] ?? fm.serviceTier)
      ? { serviceTier: asString(fm["service-tier"] ?? fm.serviceTier) }
      : {}),
    badge,
    systemPrompt: body,
    ...(aliases && aliases.length > 0 ? { aliases } : {}),
  };
}

function readYamlConfig(dir: string): Record<string, unknown> {
  for (const filename of ["config.yml", "config.yaml"]) {
    const full = join(dir, filename);
    if (!existsSync(full)) continue;
    try {
      return asRecord(Bun.YAML.parse(readFileSync(full, "utf8"))) ?? {};
    } catch {
      return {};
    }
  }
  return {};
}

export function loadTaskAgentOverrides(
  cwd: string = process.cwd(),
  agentDir: string = getAgentDir(),
): TaskAgentOverrides {
  const result: TaskAgentOverrides = {
    modelOverrides: {},
    prewalk: {},
    advisor: {},
    disabledAgents: [],
  };

  const disabled = new Set<string>();
  const configs = [readYamlConfig(agentDir), readYamlConfig(join(cwd, ".omp"))];

  for (const cfg of configs) {
    const task = asRecord(cfg.task);
    if (!task) continue;
    const models = asRecord(task.agentModelOverrides);
    if (models) {
      for (const [k, v] of Object.entries(models)) {
        if (v === null) {
          delete result.modelOverrides[k];
        } else if (typeof v === "string" && v.trim()) {
          result.modelOverrides[k] = v.trim();
        } else if (Array.isArray(v)) {
          const list = v.map((x) => String(x).trim()).filter(Boolean);
          if (list.length > 0) result.modelOverrides[k] = list;
        }
      }
    }
    const prewalks = asRecord(task.agentPrewalk);
    if (prewalks) {
      for (const [k, v] of Object.entries(prewalks)) {
        if (v === null) delete result.prewalk[k];
        else {
          const parsed = parseBoolOrString(v);
          if (parsed !== undefined) result.prewalk[k] = parsed;
        }
      }
    }
    const advisors = asRecord(task.agentAdvisor);
    if (advisors) {
      for (const [k, v] of Object.entries(advisors)) {
        if (v === null) delete result.advisor[k];
        else {
          const parsed = parseBoolOrString(v);
          if (parsed !== undefined) result.advisor[k] = parsed;
        }
      }
    }
    if (Array.isArray(task.disabledAgents)) {
      for (const item of task.disabledAgents) {
        if (typeof item === "string" && item.trim()) disabled.add(item.trim().toLowerCase());
      }
    }
  }

  result.disabledAgents = [...disabled].sort();
  return result;
}

function collectProjectAgentDirs(cwd: string): string[] {
  const dirs: string[] = [];
  let cur = resolve(cwd);
  for (let depth = 0; depth < 32; depth++) {
    const candidate = join(cur, ".omp", "agents");
    if (existsSync(candidate)) {
      dirs.push(candidate);
    }
    if (existsSync(join(cur, ".git"))) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  // Return outermost first so nearest project dir overrides ancestors
  return dirs.reverse();
}

function collectPluginAgentDirs(agentDir: string): string[] {
  const nodeModules = join(agentDir, "plugins", "node_modules");
  if (!existsSync(nodeModules)) return [];
  const dirs: string[] = [];
  try {
    for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith("@")) {
        const scopeDir = join(nodeModules, entry.name);
        for (const sub of readdirSync(scopeDir, { withFileTypes: true })) {
          if (!sub.isDirectory() && !sub.isSymbolicLink()) continue;
          const agDir = join(scopeDir, sub.name, "agents");
          if (existsSync(agDir)) dirs.push(agDir);
        }
      } else {
        const agDir = join(nodeModules, entry.name, "agents");
        if (existsSync(agDir)) dirs.push(agDir);
      }
    }
  } catch {
    // ignore unreadable plugin dirs
  }
  return dirs.sort();
}

function loadAgentsFromDir(dir: string, source: AgentSource): AgentProfile[] {
  if (!existsSync(dir)) return [];
  const out: AgentProfile[] = [];
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => (e.isFile() || e.isSymbolicLink()) && e.name.endsWith(".md"))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const filePath = join(dir, entry.name);
      try {
        const parsed = parseAgentMarkdown(readFileSync(filePath, "utf8"), source, filePath);
        if (parsed) out.push(parsed);
      } catch {
        // skip unreadable agent files
      }
    }
  } catch {
    // ignore unreadable dirs
  }
  return out;
}

/**
 * Discovers all agents in omp precedence order (project > user > plugin > bundled/builtin)
 * and attaches effective `config.yml` `task.agent*` overrides.
 */
export function discoverAgents(
  cwd: string = process.cwd(),
  agentDir: string = getAgentDir(),
): AgentEntry[] {
  const byName = new Map<string, AgentProfile>();

  // 1. Lowest precedence: built-in & bundled defaults
  for (const builtin of DEFAULT_BUILTIN_AGENTS) {
    byName.set(builtin.name, { ...builtin });
  }

  // 2. Installed plugin agents
  for (const dir of collectPluginAgentDirs(agentDir)) {
    for (const agent of loadAgentsFromDir(dir, "plugin")) {
      byName.set(agent.name, agent);
    }
  }

  // 3. User-level agents (~/.omp/agent/agents/*.md)
  for (const agent of loadAgentsFromDir(join(agentDir, "agents"), "user")) {
    byName.set(agent.name, agent);
  }

  // 4. Project-level agents (.omp/agents/*.md, nearest wins)
  for (const dir of collectProjectAgentDirs(cwd)) {
    for (const agent of loadAgentsFromDir(dir, "project")) {
      byName.set(agent.name, agent);
    }
  }

  const overrides = loadTaskAgentOverrides(cwd, agentDir);
  const disabledSet = new Set(overrides.disabledAgents);

  const entries: AgentEntry[] = [];
  for (const agent of byName.values()) {
    const rawOvModel = overrides.modelOverrides[agent.name];
    const overrideModel =
      typeof rawOvModel === "string"
        ? rawOvModel
        : Array.isArray(rawOvModel) && rawOvModel.length > 0
          ? rawOvModel[0]
          : undefined;
    entries.push({
      ...agent,
      ...(overrideModel ? { overrideModel } : {}),
      ...(overrides.prewalk[agent.name] !== undefined
        ? { overridePrewalk: overrides.prewalk[agent.name] }
        : {}),
      ...(overrides.advisor[agent.name] !== undefined
        ? { overrideAdvisor: overrides.advisor[agent.name] }
        : {}),
      disabled: disabledSet.has(agent.name),
    });
  }

  // Stable order: build, plan, ask, review, scout, then custom primary/all, then subagents
  const preferredOrder = [
    "build",
    "plan",
    "ask",
    "review",
    "scout",
    "reviewer",
    "security-reviewer",
    "task",
    "sonic",
    "seance",
  ];
  const rank = (a: AgentEntry): number => {
    const idx = preferredOrder.indexOf(a.name);
    if (idx !== -1) return idx;
    if (a.mode === "primary") return 50;
    if (a.mode === "all") return 60;
    return 80;
  };
  entries.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return entries;
}

export function findAgentByName(
  agents: readonly AgentEntry[],
  nameOrAlias: string,
): AgentEntry | undefined {
  const needle = nameOrAlias.trim().toLowerCase();
  if (!needle) return undefined;
  // Exact names reserve their slots, even when disabled or subagent-only.
  const named = agents.find((a) => a.name === needle);
  if (named) return named;
  const sources: AgentSource[] = ["project", "user", "plugin", "bundled", "builtin"];
  let best: AgentEntry | undefined;
  for (const agent of agents) {
    if (!agent.aliases?.includes(needle)) continue;
    if (!best || sources.indexOf(agent.source) < sources.indexOf(best.source)) best = agent;
  }
  return best;
}

export function isPrimaryCapable(agent: Pick<AgentProfile, "mode">): boolean {
  return agent.mode === "primary" || agent.mode === "all";
}

export function getCycleOrder(agents: readonly AgentEntry[]): AgentEntry[] {
  const primaries = agents.filter((a) => a.mode === "primary" && !a.disabled);
  // Ensure `build` is first
  const build = primaries.find((a) => a.name === "build");
  const rest = primaries.filter((a) => a.name !== "build");
  return build ? [build, ...rest] : rest;
}

export function nextCycleAgent(
  agents: readonly AgentEntry[],
  currentName: string,
): AgentEntry | undefined {
  const cycle = getCycleOrder(agents);
  if (cycle.length === 0) return undefined;
  const norm = currentName.trim().toLowerCase() || "build";
  const idx = cycle.findIndex((a) => a.name === norm);
  if (idx === -1) return cycle[0];
  return cycle[(idx + 1) % cycle.length];
}

export function resolveAgentModelSelector(
  selector: string | undefined,
  cwd: string = process.cwd(),
  agentDir: string = getAgentDir(),
): string | undefined {
  const raw = selector?.trim();
  if (!raw) return undefined;
  if (raw.startsWith("@")) {
    const role = raw.slice(1).trim();
    if (!role) return undefined;
    return readConfigModelRole(role, cwd, agentDir) ?? undefined;
  }
  return raw;
}

function hasThinkingSuffix(spec: string): boolean {
  const idx = spec.lastIndexOf(":");
  return idx >= 0 && isThinkingLevel(spec.slice(idx + 1).toLowerCase());
}

/**
 * Compiles an agent profile (plus config.yml overrides) into `src/runner.ts` CLI flags.
 */
export function compileAgentRunnerArgs(
  agent: AgentEntry,
  opts: CompileAgentOptions = {},
): CompiledAgentFlags {
  const cwd = opts.cwd ?? process.cwd();
  const agentDir = opts.agentDir ?? getAgentDir();
  const runnerArgs: string[] = [];

  const effectiveModelSelector = agent.overrideModel ?? agent.model;
  let resolvedModel: string | undefined;

  if (!opts.hasModelOverride) {
    resolvedModel = resolveAgentModelSelector(effectiveModelSelector, cwd, agentDir);
    if (resolvedModel) {
      if (agent.thinkingLevel && !hasThinkingSuffix(resolvedModel)) {
        resolvedModel = `${resolvedModel}:${agent.thinkingLevel}`;
      }
      runnerArgs.push("--model", resolvedModel);
    } else if (agent.thinkingLevel) {
      runnerArgs.push("--thinking", agent.thinkingLevel);
    }
  }

  if (agent.tools && agent.tools.length > 0) {
    runnerArgs.push("--tools", agent.tools.join(","));
  }

  if (agent.autoloadSkills && agent.autoloadSkills.length > 0) {
    runnerArgs.push("--skills", agent.autoloadSkills.join(","));
  }

  if (agent.systemPrompt.trim()) {
    if (agent.promptMode === "replace") {
      runnerArgs.push("--system-prompt", agent.systemPrompt.trim());
    } else {
      runnerArgs.push("--append-system-prompt", agent.systemPrompt.trim());
    }
  }

  const effectivePrewalk =
    agent.overridePrewalk !== undefined ? agent.overridePrewalk : agent.prewalk;
  if (typeof effectivePrewalk === "string" && effectivePrewalk.trim()) {
    runnerArgs.push("--prewalk-into", effectivePrewalk.trim());
  } else if (effectivePrewalk === true) {
    runnerArgs.push("--prewalk");
  }

  const effectiveAdvisor =
    agent.overrideAdvisor !== undefined ? agent.overrideAdvisor : agent.advisor;
  if (
    effectiveAdvisor === true ||
    (typeof effectiveAdvisor === "string" &&
      effectiveAdvisor.trim() !== "" &&
      effectiveAdvisor.trim().toLowerCase() !== "false" &&
      effectiveAdvisor.trim().toLowerCase() !== "off")
  ) {
    runnerArgs.push("--advisor");
  }

  if (!opts.hasApprovalOverride && agent.approvalMode) {
    runnerArgs.push("--approval-mode", agent.approvalMode);
  }

  if (!opts.hasServiceTierOverride && agent.serviceTier) {
    runnerArgs.push("--service-tier", agent.serviceTier);
  }

  return {
    agentName: agent.name,
    badge: agent.badge ?? "",
    ...(resolvedModel ? { resolvedModel } : {}),
    runnerArgs,
  };
}

// ---------------------------------------------------------------------------
// Surgical YAML persistence for `task.agentModelOverrides|agentPrewalk|agentAdvisor`
// ---------------------------------------------------------------------------

function yamlScalar(value: string): string {
  if (/^[A-Za-z0-9_./:@-]+$/.test(value) && !/^(true|false|null|yes|no|~)$/i.test(value)) {
    return value;
  }
  return JSON.stringify(value);
}

function serializeYamlValue(value: unknown, indent: number): string[] {
  const pad = " ".repeat(indent);
  if (value === null || value === undefined) return [`${pad}null`];
  if (typeof value === "boolean" || typeof value === "number") return [`${pad}${String(value)}`];
  if (typeof value === "string") return [`${pad}${yamlScalar(value)}`];
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}[]`];
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
        out.push(`${pad}- ${typeof item === "string" ? yamlScalar(item) : String(item)}`);
      } else {
        out.push(`${pad}- ${JSON.stringify(item)}`);
      }
    }
    return out;
  }
  const rec = asRecord(value);
  if (rec) {
    const entries = Object.entries(rec);
    if (entries.length === 0) return [`${pad}{}`];
    const out: string[] = [];
    for (const [k, v] of entries) {
      if (v === undefined) continue;
      if (v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string") {
        const rendered =
          v === null ? "null" : typeof v === "string" ? yamlScalar(v) : String(v);
        out.push(`${pad}${yamlScalar(k)}: ${rendered}`);
      } else if (Array.isArray(v) && v.length === 0) {
        out.push(`${pad}${yamlScalar(k)}: []`);
      } else if (asRecord(v) && Object.keys(v as Record<string, unknown>).length === 0) {
        out.push(`${pad}${yamlScalar(k)}: {}`);
      } else {
        out.push(`${pad}${yamlScalar(k)}:`);
        out.push(...serializeYamlValue(v, indent + 2));
      }
    }
    return out;
  }
  return [`${pad}${JSON.stringify(value)}`];
}

function replaceTopLevelYamlBlock(raw: string, key: string, blockLines: string[] | null): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.length > 0 ? raw.replace(/\r\n/g, "\n").split("\n") : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const keyRe = new RegExp(`^${key}:(?:\\s|$)`);
  const start = lines.findIndex((l) => keyRe.test(l));
  if (start !== -1) {
    let end = start + 1;
    while (end < lines.length) {
      const ln = lines[end];
      if (ln.trim() === "" || /^[ \t]/.test(ln)) end++;
      else break;
    }
    while (end > start + 1 && lines[end - 1].trim() === "") end--;
    if (blockLines && blockLines.length > 0) {
      lines.splice(start, end - start, ...blockLines);
    } else {
      lines.splice(start, end - start);
    }
  } else if (blockLines && blockLines.length > 0) {
    lines.push(...blockLines);
  }
  return lines.length > 0 ? `${lines.join(eol)}${eol}` : "";
}

export type TaskAgentOverrideField = "agentModelOverrides" | "agentPrewalk" | "agentAdvisor";

export function updateTaskAgentOverride(
  agentName: string,
  field: TaskAgentOverrideField,
  value: string | boolean | null,
  agentDir: string = getAgentDir(),
): { configPath: string } {
  const configPath = resolveConfigPath("global", process.cwd(), agentDir);
  mkdirSync(dirname(configPath), { recursive: true });
  const raw = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const parsed = raw.trim() ? (asRecord(Bun.YAML.parse(raw)) ?? {}) : {};
  const task: Record<string, unknown> = { ...(asRecord(parsed.task) ?? {}) };
  const map: Record<string, unknown> = { ...(asRecord(task[field]) ?? {}) };

  if (value === null || value === "") {
    delete map[agentName];
  } else {
    map[agentName] = value;
  }

  if (Object.keys(map).length === 0) {
    delete task[field];
  } else {
    task[field] = map;
  }

  const blockLines =
    Object.keys(task).length > 0 ? ["task:", ...serializeYamlValue(task, 2)] : null;
  const updated = replaceTopLevelYamlBlock(raw, "task", blockLines);
  writeFileSync(configPath, updated, "utf8");
  return { configPath };
}

export function scaffoldAgentFile(
  rawName: string,
  scope: "project" | "user" = "project",
  cwd: string = process.cwd(),
  agentDir: string = getAgentDir(),
): { filePath: string; created: boolean } {
  const name = rawName.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!name || RESERVED_AGENT_NAMES.has(name)) {
    throw new Error(`Invalid agent name: "${rawName}" (cannot be empty or reserved 'main'/'sub').`);
  }
  const dir = scope === "project" ? join(cwd, ".omp", "agents") : join(agentDir, "agents");
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${name}.md`);
  if (existsSync(filePath)) {
    return { filePath, created: false };
  }
  const template = `---
name: ${name}
description: Custom ${name} agent
mode: primary
# model: "@plan"
# thinking-level: high
# tools: [read, grep, glob, find, edit, write, bash, lsp]
# prewalk: false
# advisor: false
# prompt-mode: append
badge: "◆"
---

Describe ${name}'s persona, goals, constraints, and verification rules here.
`;
  writeFileSync(filePath, template, "utf8");
  return { filePath, created: true };
}

// ---------------------------------------------------------------------------
// Formatting for `:agent` / `:agents` pickers & previews
// ---------------------------------------------------------------------------

function formatAgentRow(agent: AgentEntry, activeName: string, nameWidth: number): string {
  const isActive = agent.name === (activeName || "build");
  const marker = isActive ? `${GREEN}●${RESET}` : " ";
  const badge = agent.badge ? `${agent.badge} ` : "  ";
  const paddedName = agent.name.padEnd(nameWidth);
  const nameColor = isActive ? `${BOLD}${GREEN}` : agent.mode === "subagent" ? DIM : `${BOLD}${YELLOW}`;
  const modeTag =
    agent.mode === "primary"
      ? `${CYAN}primary${RESET}`
      : agent.mode === "all"
        ? `${MAGENTA}all${RESET}    `
        : `${DIM}sub    ${RESET}`;
  const srcTag =
    agent.source === "project"
      ? `${GREEN}project${RESET}`
      : agent.source === "user"
        ? `${CYAN}user${RESET}   `
        : agent.source === "plugin"
          ? `${MAGENTA}plugin${RESET} `
          : `${DIM}${agent.source.padEnd(7)}${RESET}`;
  const modelVal = agent.overrideModel ?? agent.model ?? "";
  const modelPart = modelVal ? `${DIM}[${truncateText(modelVal, 22)}]${RESET} ` : "";
  const flags: string[] = [];
  if (agent.overridePrewalk !== undefined ? agent.overridePrewalk : agent.prewalk) flags.push("prewalk");
  if (agent.overrideAdvisor !== undefined ? agent.overrideAdvisor : agent.advisor) flags.push("advisor");
  if (agent.disabled) flags.push("disabled");
  const flagPart = flags.length > 0 ? `${YELLOW}(${flags.join(",")})${RESET} ` : "";
  const desc = truncateText(agent.description || "(no description)", 56);
  return `${agent.name}\t${marker} ${badge}${nameColor}${paddedName}${RESET}  ${modeTag}  ${srcTag}  ${modelPart}${flagPart}${DIM}${desc}${RESET}`;
}

export function formatAgentPreview(
  agent: AgentEntry,
  activeName: string,
  cwd: string = process.cwd(),
  agentDir: string = getAgentDir(),
): string {
  const lines: string[] = [];
  const badge = agent.badge ? `${agent.badge} ` : "";
  const isActive = agent.name === (activeName || "build");
  lines.push(
    `${BOLD}${CYAN}${badge}${agent.name}${RESET}${isActive ? `  ${GREEN}[active]${RESET}` : ""}${agent.disabled ? `  ${RED}[disabled]${RESET}` : ""}`,
  );
  if (agent.description) lines.push(`${DIM}${agent.description}${RESET}`);
  lines.push("");

  const effectiveModel = agent.overrideModel ?? agent.model;
  const resolved = resolveAgentModelSelector(effectiveModel, cwd, agentDir);
  const modelDisplay = effectiveModel
    ? resolved && resolved !== effectiveModel
      ? `${effectiveModel} → ${resolved}`
      : effectiveModel
    : "(session / default)";

  lines.push(`${BOLD}Mode:${RESET}      ${agent.mode}`);
  lines.push(
    `${BOLD}Source:${RESET}    ${agent.source}${agent.filePath ? ` (${shortenPath(agent.filePath)})` : ""}`,
  );
  lines.push(
    `${BOLD}Model:${RESET}     ${modelDisplay}${agent.overrideModel ? ` ${YELLOW}(config override)${RESET}` : ""}`,
  );
  if (agent.thinkingLevel) {
    lines.push(`${BOLD}Thinking:${RESET}  ${agent.thinkingLevel}`);
  }
  lines.push(
    `${BOLD}Tools:${RESET}     ${agent.tools && agent.tools.length > 0 ? agent.tools.join(", ") : "(default full toolset)"}`,
  );
  if (agent.spawns) {
    lines.push(
      `${BOLD}Spawns:${RESET}    ${agent.spawns === "*" ? "*" : agent.spawns.join(", ")}`,
    );
  }
  const effPrewalk = agent.overridePrewalk !== undefined ? agent.overridePrewalk : agent.prewalk;
  const effAdvisor = agent.overrideAdvisor !== undefined ? agent.overrideAdvisor : agent.advisor;
  if (effPrewalk !== undefined) {
    lines.push(
      `${BOLD}Prewalk:${RESET}   ${String(effPrewalk)}${agent.overridePrewalk !== undefined ? ` ${YELLOW}(override)${RESET}` : ""}`,
    );
  }
  if (effAdvisor !== undefined) {
    lines.push(
      `${BOLD}Advisor:${RESET}   ${String(effAdvisor)}${agent.overrideAdvisor !== undefined ? ` ${YELLOW}(override)${RESET}` : ""}`,
    );
  }
  if (agent.approvalMode) lines.push(`${BOLD}Approval:${RESET}  ${agent.approvalMode}`);
  if (agent.serviceTier) lines.push(`${BOLD}Tier:${RESET}      ${agent.serviceTier}`);
  if (agent.autoloadSkills && agent.autoloadSkills.length > 0) {
    lines.push(`${BOLD}Skills:${RESET}    ${agent.autoloadSkills.join(", ")}`);
  }
  if (BUILTIN_META_COMMANDS.has(agent.name) && agent.source !== "builtin") {
    lines.push(
      `${YELLOW}Note:${RESET}      ':${agent.name}' is a built-in command; activate via ':agent ${agent.name}'.`,
    );
  }
  if (agent.systemPrompt.trim()) {
    lines.push("");
    lines.push(`${BOLD}System Prompt (${agent.promptMode}):${RESET}`);
    const promptLines = agent.systemPrompt.trim().split(/\r?\n/).slice(0, 24);
    for (const ln of promptLines) {
      lines.push(`  ${DIM}${ln}${RESET}`);
    }
    if (agent.systemPrompt.trim().split(/\r?\n/).length > 24) {
      lines.push(`  ${DIM}…${RESET}`);
    }
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// `omp ps --json` parser & interactive `:ps` monitor
// ---------------------------------------------------------------------------

export function parsePsJson(raw: string): {
  daemon?: { pid?: number; build?: string; startedAt?: number };
  units: PsUnitEntry[];
} {
  const trimmed = raw.trim();
  if (!trimmed) return { units: [] };
  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return { units: [] };
  }
  const root = asRecord(data);
  if (!root) return { units: [] };
  const daemonRec = asRecord(root.daemon);
  const daemon = daemonRec
    ? {
        pid: typeof daemonRec.pid === "number" ? daemonRec.pid : undefined,
        build: typeof daemonRec.build === "string" ? daemonRec.build : undefined,
        startedAt: typeof daemonRec.startedAt === "number" ? daemonRec.startedAt : undefined,
      }
    : undefined;

  const units: PsUnitEntry[] = [];
  const reports = Array.isArray(root.reports) ? root.reports : [];
  for (const rep of reports) {
    const repRec = asRecord(rep);
    if (!repRec) continue;
    const scopeRec = asRecord(repRec.scope);
    const scopeKind = asString(scopeRec?.kind) ?? "global";
    const scopeDir = asString(scopeRec?.dir);
    const rawUnits = Array.isArray(repRec.units) ? repRec.units : [];
    for (const u of rawUnits) {
      const uRec = asRecord(u);
      if (!uRec) continue;
      const id = asString(uRec.id);
      if (!id) continue;
      units.push({
        id,
        kind: asString(uRec.kind) ?? "proc",
        scopeKind,
        scopeDir,
        key: asString(uRec.key) ?? id.slice(0, 8),
        label: asString(uRec.label) ?? asString(uRec.key) ?? id.slice(0, 8),
        state: asString(uRec.state) ?? "unknown",
        pids: Array.isArray(uRec.pids) ? uRec.pids.filter((p): p is number => typeof p === "number") : [],
        restartCount: typeof uRec.restartCount === "number" ? uRec.restartCount : 0,
        outputBytes: typeof uRec.outputBytes === "number" ? uRec.outputBytes : 0,
        leases: typeof uRec.leases === "number" ? uRec.leases : 0,
        createdAt: typeof uRec.createdAt === "number" ? uRec.createdAt : undefined,
        startedAt: typeof uRec.startedAt === "number" ? uRec.startedAt : undefined,
        exitedAt: typeof uRec.exitedAt === "number" ? uRec.exitedAt : undefined,
        exitCode: typeof uRec.exitCode === "number" ? uRec.exitCode : undefined,
        command: asString(uRec.command),
        cwd: asString(uRec.cwd),
      });
    }
  }
  return { daemon, units };
}

function psStateBadge(state: string): string {
  switch (state) {
    case "ready":
    case "running":
      return `${GREEN}● ${state.padEnd(7)}${RESET}`;
    case "starting":
      return `${YELLOW}◐ ${state.padEnd(7)}${RESET}`;
    case "failed":
    case "crashed":
      return `${RED}✗ ${state.padEnd(7)}${RESET}`;
    default:
      return `${DIM}○ ${state.padEnd(7)}${RESET}`;
  }
}

export function formatPsRow(unit: PsUnitEntry, keyWidth: number): string {
  const scope =
    unit.scopeKind === "project" && unit.scopeDir
      ? shortenPath(unit.scopeDir)
      : unit.scopeKind;
  const key = truncateText(unit.key, keyWidth).padEnd(keyWidth);
  const label = truncateText(unit.label, 38);
  const leases = unit.leases > 0 ? `${CYAN}L:${unit.leases}${RESET}` : `${DIM}L:0${RESET}`;
  return `${unit.id}\t${psStateBadge(unit.state)} ${BOLD}${key}${RESET}  ${DIM}${unit.kind.padEnd(7)}${RESET}  ${leases}  ${label}  ${DIM}(${scope})${RESET}`;
}

export function formatPsPreview(unit: PsUnitEntry, logsText = ""): string {
  const lines: string[] = [];
  lines.push(`${BOLD}${CYAN}${unit.label}${RESET}  ${psStateBadge(unit.state)}`);
  lines.push("");
  lines.push(`${BOLD}ID:${RESET}       ${unit.id}`);
  lines.push(`${BOLD}Key:${RESET}      ${unit.key}  (${unit.kind})`);
  lines.push(
    `${BOLD}Scope:${RESET}    ${unit.scopeKind}${unit.scopeDir ? ` (${shortenPath(unit.scopeDir)})` : ""}`,
  );
  lines.push(
    `${BOLD}Leases:${RESET}   ${unit.leases}   ${BOLD}Restarts:${RESET} ${unit.restartCount}   ${BOLD}Output:${RESET} ${unit.outputBytes} B`,
  );
  if (unit.pids.length > 0) lines.push(`${BOLD}PIDs:${RESET}     ${unit.pids.join(", ")}`);
  if (unit.startedAt) lines.push(`${BOLD}Started:${RESET}  ${formatRelativeTime(unit.startedAt)}`);
  if (unit.exitCode !== undefined) lines.push(`${BOLD}Exit:${RESET}     ${unit.exitCode}`);
  if (unit.cwd) lines.push(`${BOLD}CWD:${RESET}      ${shortenPath(unit.cwd)}`);
  if (unit.command) lines.push(`${BOLD}Command:${RESET}  ${DIM}${truncateText(unit.command, 160)}${RESET}`);
  if (logsText.trim()) {
    lines.push("");
    lines.push(`${BOLD}Recent Logs:${RESET}`);
    for (const ln of logsText.trim().split(/\r?\n/).slice(-35)) {
      lines.push(`  ${DIM}${ln}${RESET}`);
    }
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Persisted subagent history browser (`:hub` / `:subagents` stateless mode)
// ---------------------------------------------------------------------------

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const rec = asRecord(block);
    if (rec?.type === "text" && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

export function summarizePersistedSubagentFile(
  sessionFile: string,
  rootArtifactDir: string,
): PersistedSubagentEntry | null {
  if (!existsSync(sessionFile)) return null;
  let mtimeMs = 0;
  let raw = "";
  try {
    mtimeMs = statSync(sessionFile).mtimeMs;
    raw = readFileSync(sessionFile, "utf8");
  } catch {
    return null;
  }

  const relPath = relative(rootArtifactDir, sessionFile);
  const stem = basename(sessionFile, ".jsonl");
  let id = stem;
  let agentType = "subagent";
  let model: string | undefined;
  let requests = 0;
  let tokens = 0;
  let cost = 0;
  let toolsUsed = 0;
  let firstUserPrompt = "";
  let lastAssistantPreview = "";

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown> | null = null;
    try {
      obj = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!obj) continue;
    const type = asString(obj.type);
    if (type === "session") {
      if (asString(obj.id)) id = asString(obj.id)!;
      const meta = asRecord(obj.metadata);
      if (asString(meta?.agent)) agentType = asString(meta?.agent)!;
      if (asString(obj.agent)) agentType = asString(obj.agent)!;
    } else if (type === "session_init") {
      if (asString(obj.agentName)) agentType = asString(obj.agentName)!;
      if (asString(obj.agent)) agentType = asString(obj.agent)!;
      if (asString(obj.id)) id = asString(obj.id)!;
    } else if (type === "model_change") {
      if (asString(obj.model)) model = asString(obj.model);
    } else if (type === "model_usage") {
      const usage = asRecord(obj.usage);
      const costRec = asRecord(usage?.cost);
      if (typeof costRec?.total === "number") cost += costRec.total;
    } else if (type === "message") {
      const msg = asRecord(obj.message);
      const role = asString(msg?.role);
      if (role === "user" && !firstUserPrompt) {
        const txt = extractTextFromContent(msg?.content).replace(/\s+/g, " ").trim();
        if (txt) firstUserPrompt = txt;
      } else if (role === "assistant") {
        requests++;
        if (!model && asString(msg?.model)) model = asString(msg?.model);
        const usage = asRecord(msg?.usage);
        if (typeof usage?.totalTokens === "number") tokens += usage.totalTokens;
        const costRec = asRecord(usage?.cost);
        if (typeof costRec?.total === "number") cost += costRec.total;
        if (Array.isArray(msg?.content)) {
          for (const block of msg.content) {
            const b = asRecord(block);
            if (b?.type === "toolCall") toolsUsed++;
          }
        }
        const txt = extractTextFromContent(msg?.content).replace(/\s+/g, " ").trim();
        if (txt) lastAssistantPreview = txt;
      }
    }
  }

  return {
    id,
    agentType,
    sessionFile,
    relPath,
    mtimeMs,
    ...(model ? { model } : {}),
    requests,
    tokens,
    cost,
    toolsUsed,
    firstUserPrompt,
    lastAssistantPreview,
  };
}

/**
 * Discovers persisted subagent transcript JSONLs inside `<sessionFile_without_ext>/`.
 */
export function discoverPersistedSubagents(sessionFile: string): PersistedSubagentEntry[] {
  if (!sessionFile || !sessionFile.endsWith(".jsonl")) return [];
  const artifactDir = sessionFile.slice(0, -".jsonl".length);
  if (!existsSync(artifactDir)) return [];

  const foundFiles: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          foundFiles.push(full);
        }
      }
    } catch {
      // ignore unreadable dirs
    }
  };
  walk(artifactDir, 0);

  const entries: PersistedSubagentEntry[] = [];
  for (const file of foundFiles) {
    const summary = summarizePersistedSubagentFile(file, artifactDir);
    if (summary) entries.push(summary);
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));
  return entries;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatSubagentRow(entry: PersistedSubagentEntry): string {
  const shortName = truncateText(basename(entry.sessionFile, ".jsonl"), 28).padEnd(28);
  const age = formatRelativeTime(entry.mtimeMs).padStart(7);
  const stats = `${entry.requests}r/${entry.toolsUsed}t ${formatCompactTokens(entry.tokens)}`;
  const cost = entry.cost > 0 ? `$${entry.cost.toFixed(3)}` : "";
  const snippet = truncateText(entry.firstUserPrompt || entry.lastAssistantPreview || "(empty)", 50);
  return `${entry.sessionFile}\t${BOLD}${CYAN}${shortName}${RESET}  ${DIM}${age}${RESET}  ${DIM}${stats}${cost ? ` ${GREEN}${cost}${RESET}` : ""}${RESET}  ${snippet}`;
}

export function formatSubagentPreview(sessionFile: string): string {
  if (!existsSync(sessionFile)) return `${RED}Transcript not found: ${sessionFile}${RESET}`;
  const entry = summarizePersistedSubagentFile(sessionFile, dirname(sessionFile));
  if (!entry) return `${RED}Unable to parse transcript: ${sessionFile}${RESET}`;

  const lines: string[] = [];
  lines.push(`${BOLD}${CYAN}${basename(sessionFile, ".jsonl")}${RESET}  ${DIM}(${entry.agentType})${RESET}`);
  lines.push(`${DIM}${shortenPath(sessionFile)}${RESET}`);
  lines.push("");
  if (entry.model) lines.push(`${BOLD}Model:${RESET}    ${entry.model}`);
  lines.push(
    `${BOLD}Metrics:${RESET}  ${entry.requests} requests · ${entry.toolsUsed} tool calls · ${formatCompactTokens(entry.tokens)} tokens${entry.cost > 0 ? ` · $${entry.cost.toFixed(4)}` : ""}`,
  );
  lines.push(`${BOLD}Updated:${RESET}  ${formatRelativeTime(entry.mtimeMs)}`);

  const raw = readFileSync(sessionFile, "utf8");
  const turns: Array<{ role: string; text: string }> = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = asRecord(JSON.parse(line));
      if (obj?.type !== "message") continue;
      const msg = asRecord(obj.message);
      const role = asString(msg?.role);
      if (role !== "user" && role !== "assistant") continue;
      const text = extractTextFromContent(msg?.content).trim();
      if (!text) continue;
      turns.push({ role, text });
    } catch {
      continue;
    }
  }

  if (turns.length > 0) {
    lines.push("");
    lines.push(`${BOLD}Transcript (${turns.length} messages):${RESET}`);
    for (const t of turns.slice(-8)) {
      const tag = t.role === "user" ? `${BOLD}${YELLOW}User:${RESET}` : `${BOLD}${GREEN}Assistant:${RESET}`;
      lines.push(tag);
      for (const ln of t.text.split(/\r?\n/).slice(0, 8)) {
        lines.push(`  ${ln}`);
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Shell state writers & CLI entrypoint
// ---------------------------------------------------------------------------

function writeAgentStateFile(
  stateFile: string | undefined,
  vars: Record<string, string>,
): void {
  if (!stateFile) return;
  const lines = Object.entries(vars).map(([k, v]) => `${k}=${shQuote(v)}`);
  writeFileSync(stateFile, `${lines.join("\n")}\n`, "utf8");
}

function promptTtyLine(question: string): string | null {
  try {
    const res = spawnSync(
      "sh",
      ["-c", `printf '%s' ${shQuote(question)} > /dev/tty; IFS= read -r ans < /dev/tty && printf '%s' "$ans"`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    );
    if (res.status !== 0) return null;
    return (res.stdout ?? "").trim();
  } catch {
    return null;
  }
}

function runOmpPsJson(cwd: string, all: boolean): string {
  const args = ["ps", "--json"];
  if (all) args.push("--all");
  const res = spawnSync("omp", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return res.stdout ?? "";
}

function selfScriptPath(): string {
  return fileURLToPath(import.meta.url);
}

function parseCliFlags(argv: string[]): {
  subcmd: string;
  flags: Record<string, string | boolean>;
  positional: string[];
} {
  const subcmd = argv[0] ?? "";
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  let afterDash = false;
  const valueFlags = new Set([
    "--cwd",
    "--active",
    "--prev",
    "--state-file",
    "--session-file",
    "--format",
    "--scope",
  ]);
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (afterDash) {
      positional.push(a);
      continue;
    }
    if (a === "--") {
      afterDash = true;
    } else if (valueFlags.has(a) && i + 1 < argv.length) {
      flags[a] = argv[++i];
    } else if (a.startsWith("--")) {
      flags[a] = true;
    } else {
      positional.push(a);
    }
  }
  return { subcmd, flags, positional };
}

function cmdList(cwd: string, active: string, primaryOnly: boolean, tsv: boolean): number {
  const agents = discoverAgents(cwd).filter((a) => (!primaryOnly || isPrimaryCapable(a)) && !a.disabled);
  if (tsv) {
    for (const a of agents) {
      const badge = a.badge ? `${a.badge} ` : "";
      const tag = a.source === "project" || a.source === "user" ? ` [${a.source}]` : "";
      const desc = `${badge}${a.description || a.mode}${tag}`;
      process.stdout.write(`${a.name}\t${desc}\n`);
    }
    return 0;
  }
  const width = Math.max(8, ...agents.map((a) => a.name.length));
  for (const a of agents) {
    const row = formatAgentRow(a, active, width);
    const display = row.slice(row.indexOf("\t") + 1);
    process.stdout.write(`${display}\n`);
  }
  return 0;
}

function cmdNames(cwd: string, primaryOnly: boolean): number {
  const agents = discoverAgents(cwd).filter(
    (a) =>
      (!primaryOnly || isPrimaryCapable(a)) &&
      !a.disabled &&
      a.name !== "build" &&
      !BUILTIN_META_COMMANDS.has(a.name),
  );
  for (const a of agents) {
    process.stdout.write(`${a.name}\n`);
    if (a.aliases) {
      for (const al of a.aliases) {
        if (!BUILTIN_META_COMMANDS.has(al)) process.stdout.write(`${al}\n`);
      }
    }
  }
  return 0;
}

function cmdResolve(
  name: string,
  cwd: string,
  opts: CompileAgentOptions & { format: string },
): number {
  const agents = discoverAgents(cwd);
  const agent = findAgentByName(agents, name);
  if (!agent) return 1;
  if (agent.disabled || !isPrimaryCapable(agent)) {
    process.stderr.write(`Agent '${agent.name}' is ${agent.disabled ? "disabled" : "subagent-only"}.\n`);
    return 2;
  }
  const compiled = compileAgentRunnerArgs(agent, { ...opts, cwd });
  if (opts.format === "json") {
    process.stdout.write(`${JSON.stringify({ agent, compiled })}\n`);
    return 0;
  }
  const argsLiteral = compiled.runnerArgs.map(shQuote).join(" ");
  process.stdout.write(`OMP_ZSH_RESOLVED_AGENT=${shQuote(compiled.agentName)}\n`);
  process.stdout.write(`OMP_ZSH_RESOLVED_MODE=${shQuote(agent.mode)}\n`);
  process.stdout.write(`OMP_ZSH_RESOLVED_BADGE=${shQuote(compiled.badge)}\n`);
  process.stdout.write(`OMP_ZSH_RESOLVED_MODEL=${shQuote(compiled.resolvedModel ?? "")}\n`);
  process.stdout.write(`OMP_ZSH_RESOLVED_ARGS=(${argsLiteral})\n`);
  return 0;
}

function cmdCycle(cwd: string, active: string, stateFile?: string): number {
  const agents = discoverAgents(cwd);
  const next = nextCycleAgent(agents, active);
  if (!next) return 1;
  const prev = active.trim() || "build";
  const nextName = next.name === "build" ? "" : next.name;
  writeAgentStateFile(stateFile, {
    OMP_ZSH_AGENT_ACTION: "switch",
    OMP_ZSH_AGENT_NEXT: nextName,
    OMP_ZSH_AGENT_PREV: prev === "build" ? "" : prev,
    OMP_ZSH_AGENT_BADGE: next.badge ?? "",
    OMP_ZSH_AGENT_LABEL: next.name,
  });
  return 0;
}

function cmdSwitch(
  query: string,
  cwd: string,
  active: string,
  prev: string,
  stateFile?: string,
): number {
  const agents = discoverAgents(cwd);
  const primaryAgents = agents.filter((a) => isPrimaryCapable(a) && !a.disabled);
  const trimmed = query.trim();

  if (trimmed === "reset" || trimmed === "default" || trimmed === "build") {
    const cur = active.trim();
    writeAgentStateFile(stateFile, {
      OMP_ZSH_AGENT_ACTION: "switch",
      OMP_ZSH_AGENT_NEXT: "",
      OMP_ZSH_AGENT_PREV: cur,
      OMP_ZSH_AGENT_BADGE: "",
      OMP_ZSH_AGENT_LABEL: "build",
    });
    return 0;
  }

  if (trimmed === "-") {
    const targetName = prev.trim() || "build";
    const target = findAgentByName(agents, targetName);
    if (!target || target.disabled || !isPrimaryCapable(target)) {
      process.stderr.write(`Previous agent '${targetName}' is no longer available.\n`);
      return 1;
    }
    const resolvedName = target.name;
    const cur = active.trim();
    writeAgentStateFile(stateFile, {
      OMP_ZSH_AGENT_ACTION: "switch",
      OMP_ZSH_AGENT_NEXT: resolvedName === "build" ? "" : resolvedName,
      OMP_ZSH_AGENT_PREV: cur,
      OMP_ZSH_AGENT_BADGE: target?.badge ?? "",
      OMP_ZSH_AGENT_LABEL: resolvedName,
    });
    return 0;
  }

  if (trimmed) {
    const exact = findAgentByName(agents, trimmed);
    if (exact && (exact.disabled || !isPrimaryCapable(exact))) {
      process.stderr.write(`Agent '${exact.name}' is ${exact.disabled ? "disabled" : "subagent-only"}.\n`);
      return 1;
    }
    if (exact) {
      writeAgentStateFile(stateFile, {
        OMP_ZSH_AGENT_ACTION: "switch",
        OMP_ZSH_AGENT_NEXT: exact.name === "build" ? "" : exact.name,
        OMP_ZSH_AGENT_PREV: active.trim(),
        OMP_ZSH_AGENT_BADGE: exact.badge ?? "",
        OMP_ZSH_AGENT_LABEL: exact.name,
      });
      return 0;
    }
    if (!canUseInteractiveFzf()) {
      process.stderr.write(`Unknown primary agent: ${trimmed}\n`);
      return 1;
    }
  }

  if (!canUseInteractiveFzf()) {
    return cmdList(cwd, active, true, false);
  }

  const script = selfScriptPath();
  const width = Math.max(10, ...primaryAgents.map((a) => a.name.length));
  const rows = primaryAgents.map((a) => formatAgentRow(a, active, width));
  const previewCmd = `bun ${shQuote(script)} preview-agent {1} --cwd ${shQuote(cwd)} --active ${shQuote(active)}`;
  const header = formatFzfHeader(
    `Active agent: ${active || "build"} (${primaryAgents.length} primary/all)`,
    [
      ["Enter", "switch"],
      ["^O", "switch + prompt"],
      ["^E", "edit"],
      ["^N", "new"],
      ["^X", "reset (build)"],
    ],
    { maxWidth: getFzfPaneWidth(52) },
  );

  const res = runFzf(rows, [
    ...FZF_BASE_ARGS,
    "--delimiter=\t",
    "--with-nth=2..",
    "--height=75%",
    "--prompt=agent> ",
    ...(trimmed ? ["--query", trimmed] : []),
    "--header",
    header,
    "--expect=ctrl-o,ctrl-e,ctrl-n,ctrl-x",
    "--preview",
    previewCmd,
    "--preview-window",
    getFzfPreviewWindow(52),
  ]);

  if (res.code !== 0) return 0;
  const outLines = res.stdout.replace(/\r\n/g, "\n").split("\n");
  const key = (outLines[0] ?? "").trim();
  const selectedLine = (outLines[1] ?? "").trim();
  const chosenName = selectedLine.split("\t")[0]?.trim() ?? "";

  if (key === "ctrl-x") {
    writeAgentStateFile(stateFile, {
      OMP_ZSH_AGENT_ACTION: "switch",
      OMP_ZSH_AGENT_NEXT: "",
      OMP_ZSH_AGENT_PREV: active.trim(),
      OMP_ZSH_AGENT_BADGE: "",
      OMP_ZSH_AGENT_LABEL: "build",
    });
    return 0;
  }

  if (key === "ctrl-n") {
    const newName = promptTtyLine("New agent name (created in .omp/agents/<name>.md): ");
    if (!newName) return 0;
    try {
      const { filePath } = scaffoldAgentFile(newName, "project", cwd);
      writeAgentStateFile(stateFile, {
        OMP_ZSH_AGENT_ACTION: "edit",
        OMP_ZSH_AGENT_EDIT: filePath,
      });
    } catch (err) {
      process.stderr.write(`${RED}${err instanceof Error ? err.message : String(err)}${RESET}\n`);
      return 1;
    }
    return 0;
  }

  if (!chosenName) return 0;
  const chosen = findAgentByName(primaryAgents, chosenName);
  if (!chosen) return 0;

  if (key === "ctrl-e") {
    let targetPath = chosen.filePath;
    if (!targetPath) {
      const { filePath } = scaffoldAgentFile(chosen.name, "user", cwd);
      targetPath = filePath;
    }
    writeAgentStateFile(stateFile, {
      OMP_ZSH_AGENT_ACTION: "edit",
      OMP_ZSH_AGENT_EDIT: targetPath,
    });
    return 0;
  }

  writeAgentStateFile(stateFile, {
    OMP_ZSH_AGENT_ACTION: key === "ctrl-o" ? "switch_prompt" : "switch",
    OMP_ZSH_AGENT_NEXT: chosen.name === "build" ? "" : chosen.name,
    OMP_ZSH_AGENT_PREV: active.trim(),
    OMP_ZSH_AGENT_BADGE: chosen.badge ?? "",
    OMP_ZSH_AGENT_LABEL: chosen.name,
  });
  return 0;
}

function cmdDashboard(cwd: string, active: string, stateFile?: string): number {
  if (!canUseInteractiveFzf()) {
    return cmdList(cwd, active, false, false);
  }

  const script = selfScriptPath();
  let tab: "primary" | "subagent" = "primary";
  let statusBanner = "";

  while (true) {
    const allAgents = discoverAgents(cwd);
    const filtered =
      tab === "primary"
        ? allAgents.filter((a) => isPrimaryCapable(a))
        : allAgents.filter((a) => a.mode === "subagent" || a.mode === "all");
    const width = Math.max(10, ...filtered.map((a) => a.name.length));
    const rows = filtered.map((a) => formatAgentRow(a, active, width));
    const tabLabel = tab === "primary" ? "Primary / All" : "Subagents / All";
    const statusLine = statusBanner
      ? `${tabLabel} (${filtered.length}) · ${statusBanner}`
      : `${tabLabel} (${filtered.length}) · Active: ${active || "build"}`;
    const header = formatFzfHeader(
      statusLine,
      [
        ["Enter", tab === "primary" ? "switch" : "inspect"],
        ["^G", "tab"],
        ["^E", "edit"],
        ["^M", "model override"],
        ["^P", "prewalk"],
        ["^A", "advisor"],
        ["^N", "new"],
        ["^U", "unpack"],
      ],
      { maxWidth: getFzfPaneWidth(52) },
    );

    const previewCmd = `bun ${shQuote(script)} preview-agent {1} --cwd ${shQuote(cwd)} --active ${shQuote(active)}`;
    const res = runFzf(rows, [
      ...FZF_BASE_ARGS,
      "--delimiter=\t",
      "--with-nth=2..",
      "--height=80%",
      `--prompt=agents[${tab}]> `,
      "--header",
      header,
      "--expect=ctrl-g,ctrl-e,ctrl-m,ctrl-p,ctrl-a,ctrl-n,ctrl-u",
      "--preview",
      previewCmd,
      "--preview-window",
      getFzfPreviewWindow(52),
    ]);

    if (res.code !== 0) return 0;
    const outLines = res.stdout.replace(/\r\n/g, "\n").split("\n");
    const key = (outLines[0] ?? "").trim();
    const chosenName = (outLines[1] ?? "").trim().split("\t")[0]?.trim() ?? "";

    if (key === "ctrl-g") {
      tab = tab === "primary" ? "subagent" : "primary";
      statusBanner = "";
      continue;
    }
    if (key === "ctrl-u") {
      const up = spawnSync("omp", ["agents", "unpack"], { cwd, stdio: "inherit" });
      statusBanner = up.status === 0 ? "Unpacked bundled agents to ~/.omp/agent/agents" : "unpack failed";
      continue;
    }
    if (key === "ctrl-n") {
      const newName = promptTtyLine("New agent name (created in .omp/agents/<name>.md): ");
      if (!newName) continue;
      try {
        const { filePath } = scaffoldAgentFile(newName, "project", cwd);
        writeAgentStateFile(stateFile, {
          OMP_ZSH_AGENT_ACTION: "edit",
          OMP_ZSH_AGENT_EDIT: filePath,
        });
        return 0;
      } catch (err) {
        statusBanner = err instanceof Error ? err.message : String(err);
        continue;
      }
    }

    if (!chosenName) continue;
    const chosen = findAgentByName(allAgents, chosenName);
    if (!chosen) continue;

    if (key === "ctrl-e") {
      let targetPath = chosen.filePath;
      if (!targetPath) {
        if (chosen.source === "bundled") {
          spawnSync("omp", ["agents", "unpack"], { cwd, stdio: "ignore" });
          const refreshed = findAgentByName(discoverAgents(cwd), chosen.name);
          targetPath = refreshed?.filePath;
        }
        if (!targetPath) {
          targetPath = scaffoldAgentFile(chosen.name, "user", cwd).filePath;
        }
      }
      writeAgentStateFile(stateFile, {
        OMP_ZSH_AGENT_ACTION: "edit",
        OMP_ZSH_AGENT_EDIT: targetPath,
      });
      return 0;
    }

    if (key === "ctrl-m") {
      const val = promptTtyLine(
        `Model override for ${chosen.name} (blank to clear, current: ${chosen.overrideModel ?? "none"}): `,
      );
      if (val === null) continue;
      updateTaskAgentOverride(chosen.name, "agentModelOverrides", val.trim() || null);
      statusBanner = val.trim()
        ? `Set model override for ${chosen.name} → ${val.trim()}`
        : `Cleared model override for ${chosen.name}`;
      continue;
    }

    if (key === "ctrl-p") {
      const cur = chosen.overridePrewalk;
      const next = cur === true ? false : cur === false ? null : true;
      updateTaskAgentOverride(chosen.name, "agentPrewalk", next);
      statusBanner =
        next === null
          ? `Cleared prewalk override for ${chosen.name}`
          : `Set prewalk for ${chosen.name} → ${String(next)}`;
      continue;
    }

    if (key === "ctrl-a") {
      const cur = chosen.overrideAdvisor;
      const next = cur === true ? false : cur === false ? null : true;
      updateTaskAgentOverride(chosen.name, "agentAdvisor", next);
      statusBanner =
        next === null
          ? `Cleared advisor override for ${chosen.name}`
          : `Set advisor for ${chosen.name} → ${String(next)}`;
      continue;
    }

    // Default Enter: switch if primary-capable, else print preview
    if (isPrimaryCapable(chosen)) {
      writeAgentStateFile(stateFile, {
        OMP_ZSH_AGENT_ACTION: "switch",
        OMP_ZSH_AGENT_NEXT: chosen.name === "build" ? "" : chosen.name,
        OMP_ZSH_AGENT_PREV: active.trim(),
        OMP_ZSH_AGENT_BADGE: chosen.badge ?? "",
        OMP_ZSH_AGENT_LABEL: chosen.name,
      });
      return 0;
    }
    process.stdout.write(`${formatAgentPreview(chosen, active, cwd)}\n`);
    return 0;
  }
}

function cmdPsMonitor(cwd: string, initialAll: boolean): number {
  let showAll = initialAll;
  let statusBanner = "";

  while (true) {
    const parsed = parsePsJson(runOmpPsJson(cwd, showAll));
    if (!canUseInteractiveFzf()) {
      if (parsed.units.length === 0) {
        process.stdout.write("No daemon-supervised background processes.\n");
        return 0;
      }
      const keyW = Math.min(28, Math.max(8, ...parsed.units.map((u) => u.key.length)));
      for (const u of parsed.units) {
        const row = formatPsRow(u, keyW);
        process.stdout.write(`${row.slice(row.indexOf("\t") + 1)}\n`);
      }
      return 0;
    }

    if (parsed.units.length === 0 && !showAll) {
      // Auto-widen once to --all if current project has none
      const widened = parsePsJson(runOmpPsJson(cwd, true));
      if (widened.units.length > 0) {
        showAll = true;
        statusBanner = "No project units; showing --all";
        continue;
      }
      process.stdout.write("No daemon-supervised background processes.\n");
      return 0;
    }

    const script = selfScriptPath();
    const keyW = Math.min(28, Math.max(8, ...parsed.units.map((u) => u.key.length)));
    const rows = parsed.units.map((u) => formatPsRow(u, keyW));
    const scopeLabel = showAll ? "all scopes" : shortenPath(cwd);
    const statusLine = statusBanner
      ? `omp ps (${parsed.units.length} units · ${scopeLabel}) · ${statusBanner}`
      : `omp ps (${parsed.units.length} units · ${scopeLabel})`;
    const header = formatFzfHeader(
      statusLine,
      [
        ["Enter", "logs"],
        ["^R", "restart"],
        ["^X", "stop"],
        ["^K", "kill"],
        ["^A", showAll ? "cwd only" : "all scopes"],
        ["^L", "refresh"],
      ],
      { maxWidth: getFzfPaneWidth(52) },
    );
    const previewCmd = `bun ${shQuote(script)} preview-ps {1} --cwd ${shQuote(cwd)}${showAll ? " --all" : ""}`;

    const res = runFzf(rows, [
      ...FZF_BASE_ARGS,
      "--delimiter=\t",
      "--with-nth=2..",
      "--height=80%",
      "--prompt=ps> ",
      "--header",
      header,
      "--expect=ctrl-r,ctrl-x,ctrl-k,ctrl-a,ctrl-l",
      "--preview",
      previewCmd,
      "--preview-window",
      getFzfPreviewWindow(52),
    ]);

    if (res.code !== 0) return 0;
    const outLines = res.stdout.replace(/\r\n/g, "\n").split("\n");
    const key = (outLines[0] ?? "").trim();
    const unitId = (outLines[1] ?? "").trim().split("\t")[0]?.trim() ?? "";

    if (key === "ctrl-a") {
      showAll = !showAll;
      statusBanner = "";
      continue;
    }
    if (key === "ctrl-l") {
      statusBanner = "Refreshed";
      continue;
    }
    if (!unitId) return 0;

    if (key === "ctrl-r") {
      const r = spawnSync("omp", ["ps", "restart", unitId], { cwd, stdio: "pipe", encoding: "utf8" });
      statusBanner = r.status === 0 ? `Restarted ${unitId.slice(0, 8)}` : `Restart failed`;
      continue;
    }
    if (key === "ctrl-x") {
      const r = spawnSync("omp", ["ps", "stop", unitId], { cwd, stdio: "pipe", encoding: "utf8" });
      statusBanner = r.status === 0 ? `Stopped ${unitId.slice(0, 8)}` : `Stop failed`;
      continue;
    }
    if (key === "ctrl-k") {
      const r = spawnSync("omp", ["ps", "kill", unitId], { cwd, stdio: "pipe", encoding: "utf8" });
      statusBanner = r.status === 0 ? `Killed ${unitId.slice(0, 8)}` : `Kill failed`;
      continue;
    }

    // Enter: print recent logs
    spawnSync("omp", ["ps", "logs", unitId, "-n", "120"], { cwd, stdio: "inherit" });
    return 0;
  }
}

function cmdHubHistory(sessionFile: string, stateFile?: string): number {
  if (!sessionFile || !existsSync(sessionFile)) {
    process.stdout.write(
      `${DIM}No active persisted session file. Start a session or :resume one first.${RESET}\n`,
    );
    return 0;
  }
  const subagents = discoverPersistedSubagents(sessionFile);
  if (subagents.length === 0) {
    process.stdout.write(
      `${DIM}No persisted subagent transcripts found for this session (history mode; live steer/cancel requires persistent omp-zshd or :tui /hub).${RESET}\n`,
    );
    return 0;
  }

  if (!canUseInteractiveFzf()) {
    for (const entry of subagents) {
      const row = formatSubagentRow(entry);
      process.stdout.write(`${row.slice(row.indexOf("\t") + 1)}\n`);
    }
    return 0;
  }

  const script = selfScriptPath();
  const rows = subagents.map(formatSubagentRow);
  const header = formatFzfHeader(
    `Persisted subagents (${subagents.length}) · History mode (enable omp-zshd or :tui for live steer/cancel)`,
    [
      ["Enter", "print transcript"],
      ["^E", "open in $EDITOR"],
    ],
    { maxWidth: getFzfPaneWidth(55) },
  );
  const previewCmd = `bun ${shQuote(script)} preview-hub {1}`;
  const res = runFzf(rows, [
    ...FZF_BASE_ARGS,
    "--delimiter=\t",
    "--with-nth=2..",
    "--height=80%",
    "--prompt=hub(history)> ",
    "--header",
    header,
    "--expect=ctrl-e",
    "--preview",
    previewCmd,
    "--preview-window",
    getFzfPreviewWindow(55),
  ]);

  if (res.code !== 0) return 0;
  const outLines = res.stdout.replace(/\r\n/g, "\n").split("\n");
  const key = (outLines[0] ?? "").trim();
  const chosenFile = (outLines[1] ?? "").trim().split("\t")[0]?.trim() ?? "";
  if (!chosenFile) return 0;

  if (key === "ctrl-e") {
    writeAgentStateFile(stateFile, {
      OMP_ZSH_AGENT_ACTION: "edit",
      OMP_ZSH_AGENT_EDIT: chosenFile,
    });
    return 0;
  }

  process.stdout.write(`${formatSubagentPreview(chosenFile)}\n`);
  return 0;
}


// ---------------------------------------------------------------------------
// Custom `.omp/commands/*.md` discovery for `:<Tab>` completion
// ---------------------------------------------------------------------------

export interface CustomCommandEntry {
  name: string;
  description: string;
  source: "project" | "user";
  filePath: string;
  body: string;
  agent?: string;
  model?: string;
  subagent: boolean;
}

function parseCommandTemplate(raw: string) {
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)(?:\r?\n|$)([\s\S]*)$/);
  const meta = fm ? asRecord(Bun.YAML.parse(fm[1]!)) : undefined;
  const body = (fm ? fm[2]! : raw).trim();
  const firstLine = body.split(/\r?\n/, 1)[0]?.replace(/^#+\s*/, "").trim();
  return {
    body,
    description: asString(meta?.description) || truncateText(firstLine || "Custom omp slash command", 72),
    agent: asString(meta?.agent),
    model: asString(meta?.model),
    subagent: meta?.subagent === true,
  };
}

export function discoverCustomCommands(
  cwd: string = process.cwd(),
  agentDir: string = getAgentDir(),
): CustomCommandEntry[] {
  const byName = new Map<string, CustomCommandEntry>();
  const scanDir = (dir: string, source: "project" | "user") => {
    if (!existsSync(dir)) return;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries.sort()) {
      if (!entry.endsWith(".md")) continue;
      const name = entry.slice(0, -3).trim();
      if (!name || byName.has(name)) continue;
      const filePath = join(dir, entry);
      try {
        const st = statSync(filePath);
        if (!st.isFile()) continue;
        const content = readFileSync(filePath, "utf8");
        byName.set(name, {
          name,
          ...parseCommandTemplate(content),
          source,
          filePath,
        });
      } catch {
        // skip unreadable command file
      }
    }
  };

  // Project `.omp/commands` (nearest ancestor up to .git) takes precedence over user `~/.omp/agent/commands`
  let cur = resolve(cwd);
  for (let depth = 0; depth < 32; depth++) {
    scanDir(join(cur, ".omp", "commands"), "project");
    if (existsSync(join(cur, ".git"))) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  scanDir(join(agentDir, "commands"), "user");
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
async function main(): Promise<number> {
  const { subcmd, flags, positional } = parseCliFlags(process.argv.slice(2));
  const cwd = typeof flags["--cwd"] === "string" ? flags["--cwd"] : process.cwd();
  const active = typeof flags["--active"] === "string" ? flags["--active"] : "";
  const prev = typeof flags["--prev"] === "string" ? flags["--prev"] : "";
  const stateFile = typeof flags["--state-file"] === "string" ? flags["--state-file"] : undefined;

  switch (subcmd) {
    case "list":
      return cmdList(cwd, active, Boolean(flags["--primary"]), Boolean(flags["--tsv"]));
    case "names":
      return cmdNames(cwd, Boolean(flags["--primary"]));
    case "resolve": {
      const target = positional[0] ?? "";
      if (!target) return 1;
      return cmdResolve(target, cwd, {
        hasModelOverride: Boolean(flags["--has-model-override"]),
        hasServiceTierOverride: Boolean(flags["--has-tier-override"]),
        hasApprovalOverride: Boolean(flags["--has-approval-override"]),
        format: typeof flags["--format"] === "string" ? flags["--format"] : "sh",
      });
    }
    case "cycle":
      return cmdCycle(cwd, active, stateFile);
    case "switch":
      return cmdSwitch(positional.join(" "), cwd, active, prev, stateFile);
    case "dashboard":
      return cmdDashboard(cwd, active, stateFile);
    case "preview-agent": {
      const name = positional[0] ?? "";
      const agent = findAgentByName(discoverAgents(cwd), name);
      if (!agent) return 1;
      process.stdout.write(`${formatAgentPreview(agent, active, cwd)}\n`);
      return 0;
    }
    case "scaffold": {
      const name = positional[0] ?? "";
      const scope = flags["--scope"] === "user" ? "user" : "project";
      const res = scaffoldAgentFile(name, scope, cwd);
      process.stdout.write(`${res.filePath}\n`);
      return 0;
    }
    case "ps":
      return cmdPsMonitor(cwd, Boolean(flags["--all"]));
    case "preview-ps": {
      const unitId = positional[0] ?? "";
      const parsed = parsePsJson(runOmpPsJson(cwd, Boolean(flags["--all"])));
      const unit = parsed.units.find((u) => u.id === unitId || u.key === unitId);
      if (!unit) return 1;
      const logsRes = spawnSync("omp", ["ps", "logs", unit.id, "-n", "40"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      process.stdout.write(`${formatPsPreview(unit, logsRes.stdout ?? "")}\n`);
      return 0;
    }
    case "hub": {
      const sessFile =
        typeof flags["--session-file"] === "string"
          ? flags["--session-file"]
          : process.env.OMP_ZSH_SESSION_FILE ?? "";
      return cmdHubHistory(sessFile, stateFile);
    }
    case "preview-hub": {
      const file = positional[0] ?? "";
      process.stdout.write(`${formatSubagentPreview(file)}\n`);
      return 0;
    }
    case "commands": {
      const cmds = discoverCustomCommands(cwd);
      const tsv = Boolean(flags["--tsv"]);
      for (const c of cmds) {
        if (tsv) {
          if (!BUILTIN_META_COMMANDS.has(c.name)) process.stdout.write(`${c.name}\t[cmd:${c.source}] ${c.description}\n`);
        } else {
          process.stdout.write(`/${c.name}  ${c.description} (${c.source})\n`);
        }
      }
      return 0;
    }
    default:
      process.stderr.write(`Unknown agents subcommand: ${subcmd}\n`);
      return 1;
  }
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`${RED}${err instanceof Error ? err.message : String(err)}${RESET}\n`);
      process.exit(1);
    });
}
