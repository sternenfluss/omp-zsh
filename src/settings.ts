import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, fchmodSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canUseInteractiveFzf, FZF_BASE_ARGS, formatFzfHeader, getFzfPaneWidth, runFzf, shQuote } from "./fzf.ts";
import { changeSetting, formatSettingValue, isSecretSettingKey as secretKey, loadSettings, resolveSettingsConfigPath, SETTINGS_TABS, shellState, type SettingEntry } from "./settings-data.ts";

const SELF = fileURLToPath(import.meta.url);
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const ACTIVE_TAB = "\x1b[1;7;36m";

const TAB_LABELS: Record<string, string> = {
  appearance: "Appearance",
  model: "Model",
  interaction: "Interaction",
  context: "Context",
  memory: "Memory",
  files: "Files",
  shell: "Shell",
  tools: "Tools",
  tasks: "Tasks",
  providers: "Providers",
  internal: "Internal",
  "omp-zsh": "omp-zsh",
  all: "All",
};

const HELP = `Usage: :settings [CATEGORY | SEARCH | COMMAND]

No arguments: browse settings by tab starting on Appearance (aligned list when not interactive).
  list [--json]      List settings grouped by category without exposing credentials
  get KEY            Show the effective value (credentials are masked)
  set KEY VALUE...   Save globally, or change an omp-zsh preference in this shell
  reset KEY          Remove the global override, or reset a shell preference
  edit               Open global config in $VISUAL / $EDITOR / vi
  path               Print the global config file path
  help               Show this help

Tab / Shift-Tab (or Alt-Right / Alt-Left): switch tabs; Ctrl-G: jump to tab; Ctrl-A: search all.
Enter: toggle boolean, choose enum, or edit value; Ctrl-R: reset global override.
Ctrl-E: edit global config; Esc closes picker; Ctrl-C cancels value input or closes picker.
Native changes save immediately to GLOBAL config; project overrides may still win.
Shell preferences affect this shell only. Persist them with exports in .zshrc.
Developer CLI: bun src/settings.ts [--state-file PATH] -- [arguments...]
`;

export interface SettingsArgs { stateFile?: string; args: string[] }

export function parseSettingsArgs(argv: string[]): SettingsArgs {
  const args: string[] = [];
  let stateFile: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--") {
      args.push(...argv.slice(i + 1));
      break;
    }
    if (!args.length && argv[i] === "--state-file") {
      if (!argv[i + 1] || argv[i + 1] === "--") throw new SettingsUiError("--state-file requires a path");
      stateFile = argv[++i];
    } else {
      args.push(...argv.slice(i));
      break;
    }
  }
  return { stateFile, args };
}

// Only errors constructed by the UI are safe to display verbatim. Native
// errors can contain argv, values, or credentials and must remain private.
class SettingsUiError extends Error {}

export function safeSetting(entry: SettingEntry): SettingEntry {
  const secret = entry.redacted || secretKey(entry.key);
  const layer = (value: SettingEntry["global"]): SettingEntry["global"] => {
    if (!value) return undefined;
    return secret || value.redacted
      ? { redacted: Boolean(value.redacted || (value.value !== undefined && value.value !== null && value.value !== "")) }
      : { value: value.value };
  };
  return {
    key: formatSettingValue(entry.key),
    tab: formatSettingValue(entry.tab),
    type: formatSettingValue(entry.type),
    description: formatSettingValue(entry.description),
    ...(secret ? { redacted: Boolean(entry.redacted || (entry.value !== undefined && entry.value !== null && entry.value !== "")) } : { value: entry.value }),
    ...(entry.choices && !secret ? { choices: entry.choices.map((choice) => formatSettingValue(choice)) } : {}),
    ...(entry.global ? { global: layer(entry.global) } : {}),
    ...(entry.project ? { project: layer(entry.project) } : {}),
    ...(entry.shell ? { shell: true, ...(!secret ? { defaultValue: entry.defaultValue } : {}) } : {}),
  };
}

function displayValue(value: unknown, redacted?: boolean): string {
  return redacted ? "[redacted]" : value === undefined ? "(not set)" : formatSettingValue(value);
}

function tabLabel(tab: string): string {
  return TAB_LABELS[tab] ?? tab;
}

function fitCell(text: string, width: number): string {
  if (text.length <= width) return text.padEnd(width);
  return width <= 1 ? "…" : `${text.slice(0, width - 1)}…`;
}

function styleValue(text: string, value: unknown, redacted: boolean | undefined, useColor: boolean): string {
  if (!useColor) return text;
  if (redacted) return `${YELLOW}${text}${RESET}`;
  if (value === true) return `${GREEN}${text}${RESET}`;
  if (value === false || value === undefined) return `${DIM}${text}${RESET}`;
  return `${CYAN}${text}${RESET}`;
}

export function settingsTabsFor(entries: readonly SettingEntry[]): string[] {
  const present = new Set(entries.map((entry) => entry.tab));
  const ordered = SETTINGS_TABS.filter((tab) => tab !== "all" && present.has(tab));
  const extra = [...present].filter((tab) => tab !== "all" && !SETTINGS_TABS.includes(tab)).sort();
  return [...ordered, ...extra];
}

export function resolveInitialTabAndQuery(tabs: readonly string[], filter: string): { tab: string; query: string } {
  const trimmed = filter.trim();
  if (!trimmed) return { tab: tabs[0] ?? "all", query: "" };
  const lowered = trimmed.toLowerCase();
  const exact = tabs.find((tab) => tab.toLowerCase() === lowered);
  if (exact) return { tab: exact, query: "" };
  return { tab: "all", query: trimmed };
}

export function renderSettingsTabBar(
  tabs: readonly string[],
  activeTab: string,
  maxWidth: number,
  useColor = true,
): string {
  const width = Math.max(30, maxWidth);
  const sep = "  ";
  const lines: string[] = [];
  let curPlain = "";
  let curRendered = "";
  for (const tab of tabs) {
    const label = tabLabel(tab);
    const active = tab === activeTab;
    const plain = active ? ` ${label} ` : label;
    const rendered = active
      ? (useColor ? `${ACTIVE_TAB} ${label} ${RESET}` : `[${label}]`)
      : (useColor ? `${DIM}${label}${RESET}` : label);
    if (!curPlain) {
      curPlain = plain;
      curRendered = rendered;
    } else if (curPlain.length + sep.length + plain.length <= width) {
      curPlain += sep + plain;
      curRendered += sep + rendered;
    } else {
      lines.push(curRendered);
      curPlain = plain;
      curRendered = rendered;
    }
  }
  if (curRendered) lines.push(curRendered);
  return lines.join("\n");
}

export function formatSettingsList(entries: readonly SettingEntry[], opts: { useColor?: boolean } = {}): string {
  const useColor = opts.useColor ?? false;
  if (!entries.length) return "";
  const safe = entries.map(safeSetting);
  const tabs = settingsTabsFor(safe);
  const sections: string[] = [];
  for (const tab of tabs) {
    const group = safe.filter((entry) => entry.tab === tab);
    if (!group.length) continue;
    const keyWidth = Math.max(...group.map((entry) => entry.key.length));
    const values = group.map((entry) => displayValue(entry.value, entry.redacted));
    const valWidth = Math.min(24, Math.max(8, ...values.map((val) => val.length)));
    const header = useColor ? `${BOLD}${CYAN}[${tab}]${RESET}` : `[${tab}]`;
    const lines = [header];
    for (let i = 0; i < group.length; i++) {
      const entry = group[i]!;
      const rawVal = values[i]!;
      const keyCol = entry.key.padEnd(keyWidth);
      if (entry.description) {
        const valCol = rawVal.length <= valWidth ? rawVal.padEnd(valWidth) : rawVal;
        const descCol = useColor ? `${DIM}${entry.description}${RESET}` : entry.description;
        lines.push(`  ${keyCol}  ${styleValue(valCol, entry.value, entry.redacted, useColor)}  ${descCol}`);
      } else {
        lines.push(`  ${keyCol}  ${styleValue(rawVal, entry.value, entry.redacted, useColor)}`);
      }
    }
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}

export function formatSettingsPickerRows(
  entries: readonly SettingEntry[],
  opts: { showTab?: boolean; paneWidth?: number; useColor?: boolean } = {},
): string[] {
  if (!entries.length) return [];
  const showTab = opts.showTab ?? false;
  const useColor = opts.useColor ?? true;
  const paneWidth = Math.max(40, opts.paneWidth ?? getFzfPaneWidth(0));
  const safe = entries.map(safeSetting);
  const values = safe.map((entry) => displayValue(entry.value, entry.redacted));
  const maxKey = Math.max(12, ...safe.map((entry) => entry.key.length));
  const keyWidth = Math.min(maxKey, Math.max(20, Math.floor(paneWidth * 0.42)));
  const valWidth = Math.min(22, Math.max(10, ...values.map((val) => val.length)));
  const tabWidth = showTab ? Math.max(...safe.map((entry) => entry.tab.length + 2)) : 0;

  return safe.map((entry, i) => {
    const rawVal = values[i]!;
    const keyCol = fitCell(entry.key, keyWidth);
    const valFit = fitCell(rawVal, valWidth);
    const hasTail = showTab || Boolean(entry.description);
    const valDisplay = hasTail ? valFit : (rawVal.length <= valWidth ? rawVal : valFit);
    const valCol = styleValue(valDisplay, entry.value, entry.redacted, useColor);
    if (!hasTail) return `${entry.key}\t${keyCol}  ${valCol}`;
    const parts: string[] = [];
    if (showTab) {
      const tag = `[${entry.tab}]`;
      const paddedTag = entry.description ? tag.padEnd(tabWidth) : tag;
      parts.push(useColor ? `${DIM}${paddedTag}${RESET}` : paddedTag);
    }
    if (entry.description) {
      parts.push(useColor ? `${DIM}${entry.description}${RESET}` : entry.description);
    }
    return `${entry.key}\t${keyCol}  ${valCol}  ${parts.join("  ")}`;
  });
}

function settingsPreviewWindow(): string {
  const rows = process.stdout.rows || process.stderr.rows || Number(process.env.LINES) || 32;
  if (rows >= 34) return "down:11:wrap";
  if (rows >= 26) return "down:9:wrap";
  return "down:35%:wrap";
}

export function renderSettingPreview(raw: SettingEntry): string {
  const entry = safeSetting(raw);
  const lines = [
    `${entry.key}  [${entry.tab} · ${entry.type}]`,
    ...(entry.description ? [entry.description] : []),
    "",
    `Effective value: ${displayValue(entry.value, entry.redacted)}`,
  ];
  if (entry.choices?.length) lines.push(`Choices: ${entry.choices.join(" | ")}`);
  if (entry.shell) {
    if (entry.defaultValue !== undefined) lines.push(`Shell default: ${displayValue(entry.defaultValue)}`);
    lines.push("", "Scope: current shell only; reset restores the shell default.", "To persist, add an export to .zshrc yourself.");
  } else {
    lines.push(`Explicit global: ${entry.global ? displayValue(entry.global.value, entry.global.redacted) : "(not set)"}`);
    lines.push(`Explicit project: ${entry.project ? displayValue(entry.project.value, entry.project.redacted) : "(not set)"}`);
    lines.push("", "Changes save immediately to GLOBAL config; reset removes only the global override.", "Project / environment overrides may keep the effective value unchanged.");
    if (secretKey(entry.key) || entry.redacted) lines.push("Credential values are never shown. Enter opens the global config editor.");
  }
  return lines.join("\n") + "\n";
}

export function parseSettingsPickOutput(stdout: string): { query: string; action: string; key?: string } {
  const [query = "", action = "", row = ""] = stdout.split("\n");
  return { query, action, key: row.split("\t")[0] || undefined };
}

function privateDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "omp-zsh-settings-"));
  chmodSync(directory, 0o700);
  return directory;
}

function writePrivate(file: string, content: string): void {
  const fd = openSync(file, "w", 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
}

function openEditor(file: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  let tty: number | undefined;
  try { tty = openSync("/dev/tty", "r+"); }
  catch { /* Explicit editors can also operate with inherited non-TTY streams. */ }
  try {
    // zsh's lexical splitting honors editor arguments without evaluating shell
    // substitutions. The file is a separate argument, never shell source.
    const result = spawnSync("zsh", ["-f", "-c", 'typeset -a editor; editor=( ${(z)OMP_ZSH_SETTINGS_EDITOR} ); editor=( "${(@Q)editor}" ); (( ${#editor} )) || exit 127; exec "${editor[@]}" "$1"', "omp-zsh-settings", file], {
      env: { ...process.env, OMP_ZSH_SETTINGS_EDITOR: process.env.VISUAL || process.env.EDITOR || "vi" },
      stdio: tty === undefined ? "inherit" : [tty, tty, tty],
    });
    if (result.error || result.status !== 0) throw new SettingsUiError(`Editor failed${result.status === null ? "" : ` (exit ${result.status})`}`);
  } finally {
    if (tty !== undefined) closeSync(tty);
  }
}


function promptValue(entry: SettingEntry): string | null {
  const current = entry.value === undefined ? "(not set)" : formatSettingValue(entry.value);
  const prompt = `${formatSettingValue(entry.key)} [${current}] (Ctrl-C cancels; Enter saves): `;
  const script = `printf '%s' "$1" > /dev/tty; IFS= read -r answer < /dev/tty || exit 1; printf '%s' "$answer"`;
  const result = spawnSync("sh", ["-c", script, "omp-zsh-settings", prompt], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout ?? "";
}

function fzfSucceeded(code: number): boolean {
  if (code === 0) return true;
  if (code === 1 || code === 130) return false;
  throw new SettingsUiError(`fzf failed (exit ${code})`);
}

async function editValue(entry: SettingEntry): Promise<string | null> {
  if (entry.redacted || secretKey(entry.key)) {
    openEditor(await resolveSettingsConfigPath());
    return null;
  }
  if (entry.type === "boolean") return entry.value === true ? "false" : "true";
  if (entry.choices?.length) {
    const result = runFzf(entry.choices, [...FZF_BASE_ARGS, "--no-multi", `--prompt=${formatSettingValue(entry.key)}> `, `--header=Enter saves ${entry.shell ? "in current shell" : "globally"} · Esc cancels`]);
    return fzfSucceeded(result.code) ? result.stdout.replace(/\n$/, "") : null;
  }
  if (entry.type === "array" || entry.type === "record" || (typeof entry.value === "string" && /[\x00-\x1f\x7f]/.test(entry.value))) {
    const directory = privateDirectory();
    const file = join(directory, "value.json");
    try {
      const initial = JSON.stringify(entry.value ?? (entry.type === "array" ? [] : {}), null, 2) + "\n";
      writePrivate(file, initial);
      openEditor(file);
      const edited = readFileSync(file, "utf8");
      if (edited === initial) return null;
      // Validate JSON syntax locally, then leave schema/type validation to omp.
      const value: unknown = JSON.parse(edited);
      return typeof value === "string" ? value : JSON.stringify(value);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  return await promptValue(entry);
}


function listSettings(entries: SettingEntry[], json: boolean): void {
  if (json) console.log(JSON.stringify(entries.map(safeSetting), null, 2));
  else {
    const text = formatSettingsList(entries, { useColor: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR });
    if (text) console.log(text);
  }
}

async function picker(initial: SettingEntry[], filter: string): Promise<void> {
  let entries = initial;
  const computeTabs = (list: readonly SettingEntry[]): string[] => {
    const categories = settingsTabsFor(list);
    return categories.length ? [...categories, "all"] : ["all"];
  };
  let tabs = computeTabs(entries);
  let { tab, query } = resolveInitialTabAndQuery(tabs, filter);
  let status = "";
  const directory = privateDirectory();
  const snapshot = join(directory, "settings.json");
  try {
    while (true) {
      tabs = computeTabs(entries);
      if (!tabs.includes(tab)) tab = tabs[0] ?? "all";
      const visible = entries.filter((entry) => tab === "all" || entry.tab === tab);
      const paneWidth = getFzfPaneWidth(0);
      writePrivate(snapshot, JSON.stringify(entries.map(safeSetting)));
      const scopeNote = tab === "omp-zsh"
        ? "Current shell only (export in .zshrc to persist)"
        : tab === "all"
          ? "Native: save GLOBAL · omp-zsh: current shell only"
          : "Native settings save GLOBAL";
      const tabBar = renderSettingsTabBar(tabs, tab, paneWidth, true);
      const summary = `${BOLD}${tabLabel(tab)}${RESET} ${DIM}(${visible.length}) · ${scopeNote}${RESET}`;
      const statusBlock = status ? `${tabBar}\n${YELLOW}${status}${RESET}\n${summary}` : `${tabBar}\n${summary}`;
      const header = formatFzfHeader(
        statusBlock,
        [["Enter", "edit"], ["Tab/S-Tab", "switch tabs"], ["^A", "all"], ["^G", "jump tab"], ["^R", "reset"], ["^E", "config editor"], ["Esc", "close"]],
        { maxWidth: paneWidth },
      );
      const rows = formatSettingsPickerRows(visible, { showTab: tab === "all", paneWidth, useColor: true });
      const result = runFzf(rows, [
        ...FZF_BASE_ARGS, "--no-multi", "--print-query", "--header-first", "--delimiter=\t", "--with-nth=2", "--nth=1,2", "--query", query,
        `--prompt=Search ${tabLabel(tab)}> `,
        `--header=${header}`,
        "--expect=tab,shift-tab,alt-right,alt-left,ctrl-g,ctrl-a,ctrl-r,ctrl-e",
        `--preview=${shQuote(process.execPath)} ${shQuote(SELF)} --preview ${shQuote(snapshot)} {1}`,
        `--preview-window=${settingsPreviewWindow()}`,
      ]);
      if (!fzfSucceeded(result.code)) return;
      const selected = parseSettingsPickOutput(result.stdout);
      query = selected.query;
      if (selected.action === "tab" || selected.action === "alt-right" || selected.action === "shift-tab" || selected.action === "alt-left") {
        const delta = selected.action === "tab" || selected.action === "alt-right" ? 1 : tabs.length - 1;
        tab = tabs[(tabs.indexOf(tab) + delta) % tabs.length]!;
        continue;
      }
      if (selected.action === "ctrl-a") { tab = "all"; continue; }
      if (selected.action === "ctrl-g") {
        const labelWidth = Math.max(...tabs.map((item) => tabLabel(item).length));
        const tabRows = tabs.map((item) => {
          const count = item === "all" ? entries.length : entries.filter((entry) => entry.tab === item).length;
          return `${item}\t${tabLabel(item).padEnd(labelWidth)}  ${DIM}(${count})${RESET}`;
        });
        const category = runFzf(tabRows, [...FZF_BASE_ARGS, "--no-multi", "--delimiter=\t", "--with-nth=2", "--prompt=Jump to tab> "]);
        if (fzfSucceeded(category.code)) {
          const picked = category.stdout.split("\t")[0]?.trim();
          if (picked && tabs.includes(picked)) tab = picked;
        }
        continue;
      }
      const entry = entries.find((item) => item.key === selected.key);
      try {
        if (selected.action === "ctrl-e") {
          openEditor(await resolveSettingsConfigPath());
          status = "Global config editor closed.";
        } else if (entry) {
          if (selected.action === "ctrl-r") {
            status = formatSettingValue(await changeSetting(entry, null));
          } else {
            const value = await editValue(entry);
            if (value !== null) {
              status = formatSettingValue(await changeSetting(entry, value));
            }
          }
        } else {
          status = "Select a setting first.";
          continue;
        }
        entries = await loadSettings();
      } catch (error) {
        // Keep failures visible on subsequent picker iterations. Only known
        // UI errors are safe to display; native errors can echo credentials.
        status = error instanceof SettingsUiError ? `Error: ${error.message}` : `Error: ${entry ? formatSettingValue(entry.key) : "global config"} could not be updated/refreshed. Check the value, config, or editor; changes already applied are kept.`;
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function settingsMain(argv: string[]): Promise<number> {
  let stateFile: string | undefined;
  try {
    const parsed = parseSettingsArgs(argv);
    stateFile = parsed.stateFile;
    const [command, ...args] = parsed.args;
    if (command === "--preview") {
      if (args.length !== 2) throw new SettingsUiError("Preview needs snapshot and key");
      const entries: SettingEntry[] = JSON.parse(readFileSync(args[0], "utf8"));
      const entry = entries.find((item) => item.key === args[1]);
      if (entry) process.stdout.write(renderSettingPreview(entry));
      return 0;
    }
    if (command === "help" || command === "--help" || command === "-h") { process.stdout.write(HELP); return 0; }
    if (command === "path") { console.log(await resolveSettingsConfigPath()); return 0; }
    if (command === "edit") { openEditor(await resolveSettingsConfigPath()); return 0; }
    if (command === "list" && (args.length > 1 || (args.length === 1 && args[0] !== "--json"))) throw new SettingsUiError("Use list [--json]");
    if ((command === "get" || command === "reset") && args.length !== 1) throw new SettingsUiError(`Use ${command} KEY`);
    if (command === "set" && args.length < 2) throw new SettingsUiError("Use set KEY VALUE...");
    const entries = await loadSettings();
    if (command === "list") { listSettings(entries, args[0] === "--json"); return 0; }
    if (command === "get" || command === "set" || command === "reset") {
      const entry = entries.find((item) => item.key === args[0]);
      if (!entry) throw new SettingsUiError("Unknown setting key");
      if (command === "get") {
        const safe = safeSetting(entry);
        console.log(displayValue(safe.value, safe.redacted));
      } else {
        console.log(formatSettingValue(await changeSetting(entry, command === "reset" ? null : args.slice(1).join(" "))));
      }
      return 0;
    }
    const filter = parsed.args.join(" ");
    if (!canUseInteractiveFzf()) {
      const normalized = filter.trim().toLowerCase();
      const categories = settingsTabsFor(entries);
      const matchedCategory = categories.find((tab) => tab.toLowerCase() === normalized);
      const terms = normalized.split(/\s+/).filter(Boolean);
      listSettings(entries.filter((entry) => !normalized || normalized === "all" || (matchedCategory ? entry.tab === matchedCategory : terms.every((term) => `${entry.key} ${entry.description} ${entry.tab}`.toLowerCase().includes(term)))), false);
    } else await picker(entries, filter);
    return 0;
  } catch (error) {
    // In particular, never print native stderr or argv containing credentials.
    console.error(error instanceof SettingsUiError ? error.message : "Settings command failed. Check arguments (:settings help), native config validation, or editor/fzf availability.");
    return 1;
  } finally {
    if (stateFile) {
      try { writePrivate(stateFile, shellState()); }
      catch {
        console.error("Could not write settings shell state; current-shell changes could not be handed back.");
        return 1;
      }
    }
  }
}

if (import.meta.main) process.exitCode = await settingsMain(process.argv.slice(2));
