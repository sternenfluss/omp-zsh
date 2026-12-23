import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SCROLLBACK_BACKENDS, DEFAULT_SCROLLBACK_LINES, DEFAULT_SCROLLBACK_BYTES, MAX_SCROLLBACK_LINES, MAX_SCROLLBACK_BYTES } from "./next/scrollback.ts";

export interface SettingEntry {
  key: string;
  tab: string;
  type: string;
  description: string;
  value?: unknown;
  redacted?: boolean;
  choices?: string[];
  global?: { value?: unknown; redacted?: boolean };
  project?: { value?: unknown; redacted?: boolean };
  shell?: boolean;
  defaultValue?: unknown;
}

export const SETTINGS_TABS: string[] = [
  "appearance", "model", "interaction", "context", "memory", "files", "shell",
  "tools", "tasks", "providers", "internal", "omp-zsh",
];

interface NativeSetting {
  value?: unknown;
  type: string;
  description: string;
  redacted?: boolean;
}

type NativeList = Record<string, NativeSetting>;

const SECRET_KEYS: Record<string, true> = {
  "auth.broker.token": true, "live.apiKey": true, "mnemopi.embeddingApiKey": true,
  "mnemopi.llmApiKey": true, llmApiKey: true, "hindsight.apiToken": true,
  "dev.autoqaPush.token": true, "searxng.token": true, "searxng.basicPassword": true,
  basicPassword: true, "images.urls.credentials": true,
};

export function isSecretSettingKey(key: string): boolean {
  return Object.hasOwn(SECRET_KEYS, key) || /(?:^|\.)(?:apiKey|apiToken|basicPassword|password|token|credentials)$/i.test(key);
}

/** Render a single safe terminal line without changing the stored value. */
export function formatSettingValue(value: unknown, redacted = false): string {
  if (redacted) return "[redacted]";
  if (value === undefined) return "(not set)";
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  return text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (char) => {
    if (char === "\n") return "\\n";
    if (char === "\r") return "\\r";
    if (char === "\t") return "\\t";
    return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

function nativeCommand(args: string[], cwd?: string, sensitive = false): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile("omp", ["config", ...args], {
    cwd,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    maxBuffer: 16 * 1024 * 1024,
  }, (error, stdout, stderr) => {
    if (error) {
      // execFile's error.message embeds argv, including a submitted secret.
      const detail = sensitive ? "Sensitive value omitted." : formatSettingValue((stderr || stdout).trim());
      reject(new Error(`omp config ${args[0]} failed (${error.code ?? "unknown"}).${detail ? ` ${detail}` : ""}`));
    } else {
      resolve(stdout);
    }
  });
  return promise;
}

function parseJson(text: string, action: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Do not echo malformed output, which may contain credentials.
    throw new Error(`omp config ${action} returned invalid JSON.`);
  }
}

function parseList(text: string, label: string): NativeList {
  const parsed = parseJson(text, label);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`omp config ${label} returned an invalid settings map.`);
  }
  for (const entry of Object.values(parsed)) {
    if (!entry || typeof entry !== "object" || typeof entry.type !== "string" || typeof entry.description !== "string") {
      throw new Error(`omp config ${label} returned invalid setting metadata.`);
    }
  }
  return parsed as NativeList;
}

function parseHuman(text: string): Map<string, { tab: string; suffix: string }> {
  const metadata = new Map<string, { tab: string; suffix: string }>();
  let tab = "internal";
  let key: string | undefined;
  let lines: string[] = [];
  const flush = () => {
    if (!key) return;
    // Values may contain parentheses, pipes, or newlines. Only the final suffix
    // carries type metadata; never use any human-rendered value for display.
    const suffix = /\(([^()\r\n]+)\)\s*$/.exec(lines.join("\n"))?.[1];
    if (suffix) metadata.set(key, { tab, suffix });
    key = undefined;
    lines = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const section = /^\[([a-z][a-z0-9-]*)\]\s*$/.exec(line);
    const setting = /^ {2}([A-Za-z_][A-Za-z0-9_.-]*) = /.exec(line);
    if (section) {
      flush();
      tab = SETTINGS_TABS.includes(section[1]!) && section[1] !== "omp-zsh" ? section[1]! : "internal";
    } else if (setting) {
      flush();
      key = setting[1]!;
      lines.push(line);
    } else if (key) {
      lines.push(line);
    }
  }
  flush();
  if (metadata.size === 0) throw new Error("omp config list returned no readable category metadata.");
  return metadata;
}

function safeValue(key: string, entry: NativeSetting): { value?: unknown; redacted?: boolean } {
  if (entry.redacted || isSecretSettingKey(key)) {
    const configured = entry.redacted === true || (entry.value !== undefined && entry.value !== null && entry.value !== "");
    return configured ? { redacted: true } : {};
  }
  return Object.hasOwn(entry, "value") ? { value: entry.value } : {};
}

interface ShellDefinition {
  name: string;
  type: string;
  defaultValue: string | number | boolean;
  description: string;
  choices?: string[];
  minimum?: number;
  maximum?: number;
}

const SHELL_SETTINGS: ShellDefinition[] = [
  { name: "SHOW_THINKING", type: "boolean", defaultValue: false, description: "Show thinking output in inline shell responses." },
  { name: "PROMPT_EFFORT_LABEL", type: "boolean", defaultValue: false, description: "Show the uppercase effort label beside the Starship effort indicator." },
  { name: "PROMPT_TODO", type: "boolean", defaultValue: false, description: "Embed todo progress in the main Starship model indicator." },
  { name: "PROMPT_GOAL", type: "boolean", defaultValue: false, description: "Embed goal status in the main Starship model indicator." },
  { name: "PROMPT_TODO_GOAL", type: "boolean", defaultValue: true, description: "Combine todo and goal status under one Starship badge." },
  { name: "PROMPT_BADGE", type: "string", defaultValue: "π", description: "Leading Starship badge icon or text." },
  { name: "PROMPT_TODO_ICON", type: "string", defaultValue: "", description: "Override the Starship todo icon; empty uses its built-in icon." },
  { name: "PROMPT_GOAL_ICON", type: "string", defaultValue: "", description: "Override the Starship goal icon; empty uses its built-in icon." },
  { name: "OSC133", type: "enum", defaultValue: "auto", choices: ["auto", "on", "off"], description: "Emit OSC 133 command boundary markers automatically, always, or never." },
  { name: "INHERIT_TUI", type: "boolean", defaultValue: true, description: "Wrap plain omp with shell-session handoff; :tui always hands off regardless." },
  { name: "TERM_CONTEXT", type: "boolean", defaultValue: true, description: "Include recent terminal command context in inline requests." },
  { name: "TERM_CONTEXT_TUI", type: "boolean", defaultValue: true, description: "Include terminal command context when opening the native TUI." },
  { name: "TERM_MAX_COMMANDS", type: "number", defaultValue: 5, minimum: 0, description: "Maximum recent terminal commands included per turn (integer, at least 0)." },
  { name: "TERM_TTL_SECONDS", type: "number", defaultValue: 900, minimum: 0, description: "Maximum age in seconds of terminal context (integer; 0 disables expiry)." },
  { name: "TERM_BUFFER_SIZE", type: "number", defaultValue: 20, minimum: 1, description: "Number of recent terminal commands retained (integer, at least 1)." },
  { name: "TEST_CMD", type: "string", defaultValue: "", description: "Override the auto-detected :test command; empty uses project detection." },
  { name: "LINT_CMD", type: "string", defaultValue: "", description: "Override the auto-detected :lint command; empty uses project detection." },
  { name: "DAEMON", type: "boolean", defaultValue: false, description: "Enable per-shell omp-zshd persistent RPC supervisor for live todos, mid-turn steering, and warm turns." },
  { name: "EXEC_MODE", type: "enum", defaultValue: "hybrid", choices: ["hybrid", "split", "inline"], description: "Turn execution mode under omp-zshd: hybrid (main scrollback + tmux HUD), split (immediate prompt + HUD stream), or inline." },
  { name: "TMUX_TODO", type: "enum", defaultValue: "auto", choices: ["auto", "always", "off"], description: "When to auto-open the docked tmux HUD pane: auto (on todos or >1.5s turn), always, or off." },
  { name: "TMUX_TODO_AUTOCLOSE", type: "enum", defaultValue: "done", choices: ["done", "idle", "never"], description: "When to autoclose the tmux HUD pane: done (when no open todos remain), idle, or never." },
  { name: "HUD_POSITION", type: "enum", defaultValue: "auto", choices: ["auto", "right", "bottom"], description: "Dock position for the tmux HUD pane: auto (right if >=130 cols else bottom), right, or bottom." },
  { name: "SCROLLBACK", type: "boolean", defaultValue: true, description: "Expose pull-based terminal_scrollback tool when a supported terminal backend (tmux/zellij/kitty/wezterm/iTerm2) is detected." },
  { name: "SCROLLBACK_BACKEND", type: "enum", defaultValue: "auto", choices: ["auto", ...SCROLLBACK_BACKENDS, "off"], description: "Select a terminal API. An identified pane is required; off leaves explicit pipes enabled." },
  { name: "SCROLLBACK_MAX_LINES", type: "number", defaultValue: DEFAULT_SCROLLBACK_LINES, minimum: 1, maximum: MAX_SCROLLBACK_LINES, description: "Maximum lines for on-demand terminal capture and pipe fallback (1–500)." },
  { name: "SCROLLBACK_MAX_BYTES", type: "number", defaultValue: DEFAULT_SCROLLBACK_BYTES, minimum: 512, maximum: MAX_SCROLLBACK_BYTES, description: "Maximum UTF-8 bytes for on-demand terminal capture and pipe fallback (512–131072)." },
  { name: "INTENT_GATE", type: "boolean", defaultValue: false, description: "Enable plugin prose modifiers (ulw, ultrawork, think hard, deep think and megathink). Native effort keywords remain owned by omp." },
  { name: "MAGIC_KEYWORDS", type: "enum", defaultValue: "smart", choices: ["native", "smart", "explicit"], description: "Review ambiguous keywords before submitting a Zsh prompt. Native passes them through; explicit requires an alias or deliberate choice." },
  { name: "MAGIC_HIGHLIGHT", type: "enum", defaultValue: "gradient", choices: ["shimmer", "gradient", "static", "off"], description: "Zsh intent preview: single-color shimmer, animated gradient, matching static color, or off. Off does not disable confirmation." },
  { name: "STATUS_SHIMMER", type: "enum", defaultValue: "shimmer", choices: ["shimmer", "off"], description: "Left-to-right single-color sweep on active working labels; off disables animation." },
  { name: "VERIFY_GATE", type: "boolean", defaultValue: false, description: "Require independent code-reviewer + gate-reviewer approval before finishing :ralph / :goal --loop." },
  { name: "NOTIFY", type: "boolean", defaultValue: false, description: "Emit OSC 9/777 terminal notifications when approvals park or background loops/workers finish." },
  { name: "WRITE_GUARD", type: "boolean", defaultValue: false, description: "Block blind write tool overwrites of unread existing files during a session." },
  { name: "RULES_INJECTOR", type: "boolean", defaultValue: false, description: "Inject glob-matching .omp/rules/*.md and .claude/rules/*.md into agent turns." },
  { name: "AUTO_RETRY", type: "boolean", defaultValue: true, description: "Automatically retry transient rate-limit, 5xx, and network errors with exponential backoff." },
  { name: "RETRY_BASE_WAIT", type: "number", defaultValue: 2, minimum: 1, description: "Initial exponential backoff delay in seconds before the first retry." },
  { name: "RETRY_MAX_WAIT", type: "number", defaultValue: 1200, minimum: 1, description: "Maximum exponential backoff delay cap in seconds (default: 1200s / 20m)." },
  { name: "RETRY_MAX_ATTEMPTS", type: "number", defaultValue: 12, minimum: 0, description: "Maximum automatic retry attempts per turn on transient errors (0 disables retries)." },
];
const shellChanges = new Map<string, string | null>();

function shellValue(def: ShellDefinition): unknown {
  const raw = process.env[`OMP_ZSH_${def.name}`];
  if (raw === undefined || raw === "") return def.defaultValue;
  if (def.type === "boolean") return raw === "1";
  if (def.type === "number" && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw))) return Number(raw);
  return raw;
}

export async function loadSettings(cwd?: string): Promise<SettingEntry[]> {
  const [effectiveText, humanText, globalText, projectText] = await Promise.all([
    nativeCommand(["list", "--json"], cwd),
    nativeCommand(["list"], cwd),
    nativeCommand(["list", "--scope", "global", "--json"], cwd),
    nativeCommand(["list", "--scope", "project", "--json"], cwd),
  ]);
  const effective = parseList(effectiveText, "list");
  const global = parseList(globalText, "list --scope global");
  const project = parseList(projectText, "list --scope project");
  const metadata = parseHuman(humanText);
  const entries: SettingEntry[] = [];
  for (const [key, entry] of Object.entries(effective)) {
    const meta = metadata.get(key);
    const setting: SettingEntry = {
      key,
      tab: meta?.tab ?? "internal",
      type: entry.type,
      description: formatSettingValue(entry.description),
      ...safeValue(key, entry),
    };
    if (entry.type === "enum" && meta) setting.choices = meta.suffix.split("|");
    // These are explicit written layers, not inferred effective provenance.
    if (Object.hasOwn(global, key)) setting.global = safeValue(key, global[key]!);
    if (Object.hasOwn(project, key)) setting.project = safeValue(key, project[key]!);
    entries.push(setting);
  }
  for (const def of SHELL_SETTINGS) {
    entries.push({
      key: `OMP_ZSH_${def.name}`, tab: "omp-zsh", type: def.type,
      description: def.description, value: shellValue(def), defaultValue: def.defaultValue,
      ...(def.choices ? { choices: def.choices } : {}), shell: true,
    });
  }
  return entries;
}

export async function changeSetting(entry: SettingEntry, value: string | null, cwd?: string): Promise<string> {
  if (entry.shell) {
    const def = SHELL_SETTINGS.find((item) => entry.key === `OMP_ZSH_${item.name}`);
    if (!def) throw new Error("Unknown shell setting.");
    let normalized = value;
    if (value !== null) {
      if (value.includes("\0")) throw new Error("Shell settings cannot contain NUL characters.");
      if (def.type === "boolean") {
        const boolean = value.trim().toLowerCase();
        if (!["true", "false", "1", "0"].includes(boolean)) throw new Error("Expected true, false, 1, or 0.");
        normalized = boolean === "true" || boolean === "1" ? "1" : "0";
      } else if (def.type === "number") {
        const number = Number(value);
        if (!/^\d+$/.test(value.trim()) || !Number.isSafeInteger(number) || number < def.minimum!) {
          throw new Error(`Expected an integer of at least ${def.minimum}.`);
        }
        if (def.maximum !== undefined && number > def.maximum) throw new Error(`Expected at most ${def.maximum}.`);
        normalized = String(number);
      } else if (def.choices && !def.choices.includes(value)) {
        throw new Error(`Expected one of: ${def.choices.join(", ")}.`);
      }
    }
    if (normalized === null) delete process.env[entry.key];
    else process.env[entry.key] = normalized;
    shellChanges.set(entry.key, normalized);
    return `${entry.key} ${value === null ? "unset" : "updated"} for the current shell; use an export in .zshrc to persist it.`;
  }
  const action = value === null ? "reset" : "set";
  const input = value !== null && entry.type === "string" ? JSON.stringify(value) : value;
  const args = value === null ? [action, entry.key, "--json"] : [action, entry.key, input!, "--json"];
  const result = parseJson(await nativeCommand(args, cwd, isSecretSettingKey(entry.key) || entry.redacted === true), action);
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error(`omp config ${action} returned an invalid result.`);
  }
  const data = result as Record<string, unknown>;
  const override = data.overriddenBy ? " Another layer overrides the global value." : "";
  const fallback = data.fallbackEnv ? " An environment fallback remains active." : "";
  return `${entry.key}: global setting ${value === null ? "reset" : "saved"}.${override}${fallback} Active session overrides may remain.`;
}

/** Only changed preferences are sourced by the caller; no startup file is edited. */
export function shellState(): string {
  let state = "";
  for (const [key, value] of shellChanges) {
    state += value === null ? `unset ${key}\n` : `export ${key}='${value.replace(/'/g, "'\\''")}'\n`;
  }
  return state;
}

export async function resolveSettingsConfigPath(): Promise<string> {
  const dir = (await nativeCommand(["path"])).trim();
  if (!dir || /[\r\n\0]/.test(dir)) throw new Error("omp config path returned an invalid directory.");
  const yml = join(dir, "config.yml");
  const yaml = join(dir, "config.yaml");
  return !existsSync(yml) && existsSync(yaml) ? yaml : yml;
}
