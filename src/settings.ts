import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, fchmodSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canUseInteractiveFzf, FZF_BASE_ARGS, formatFzfHeader, getFzfPaneWidth, getFzfPreviewWindow, runFzf, shQuote } from "./fzf.ts";
import { changeSetting, formatSettingValue, isSecretSettingKey as secretKey, loadSettings, resolveSettingsConfigPath, SETTINGS_TABS, shellState, type SettingEntry } from "./settings-data.ts";

const SELF = fileURLToPath(import.meta.url);
const HELP = `Usage: :settings [CATEGORY | SEARCH | COMMAND]

No arguments: browse all settings (safe list when not interactive).
  list [--json]       List settings without exposing credentials
  get KEY            Show the effective value (credentials are masked)
  set KEY VALUE...   Save globally, or change an omp-zsh preference in this shell
  reset KEY          Remove the global override, or reset a shell preference
  edit               Open global config in $VISUAL / $EDITOR / vi
  path               Print the global config file path
  help               Show this help

Tab / Shift-Tab: categories; Ctrl-G: choose category; Ctrl-A: all settings.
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

export function renderSettingPreview(raw: SettingEntry): string {
  const entry = safeSetting(raw);
  const lines = [entry.key, "", entry.description, "", `Category: ${entry.tab}`, `Type: ${entry.type}`, `Effective value: ${displayValue(entry.value, entry.redacted)}`];
  if (entry.choices?.length) lines.push(`Choices: ${entry.choices.join(" | ")}`);
  if (entry.shell) {
    if (entry.defaultValue !== undefined) lines.push(`Shell default: ${displayValue(entry.defaultValue)}`);
    lines.push("", "Scope: current shell only; reset restores the shell default.", "To persist, add an export to .zshrc yourself.");
  } else {
    lines.push(`Explicit global: ${entry.global ? displayValue(entry.global.value, entry.global.redacted) : "(not set)"}`);
    lines.push(`Explicit project: ${entry.project ? displayValue(entry.project.value, entry.project.redacted) : "(not set)"}`);
    lines.push("", "Changes save immediately to GLOBAL config.", "Reset removes only the global override, not project settings.", "Project / environment overrides may keep the effective value unchanged.");
    if (secretKey(entry.key) || entry.redacted) lines.push("", "Credential values are never shown. Enter opens the global config editor.");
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
  else for (const raw of entries) {
    const entry = safeSetting(raw);
    console.log(`${entry.key}\t${displayValue(entry.value, entry.redacted)}\t[${entry.tab}] ${entry.description}`);
  }
}

async function picker(initial: SettingEntry[], filter: string): Promise<void> {
  const tabs = ["all", ...new Set([...SETTINGS_TABS.filter((tab) => tab !== "all"), "internal", "omp-zsh"])];
  let tab = tabs.includes(filter) ? filter : "all";
  let query = tab === "all" && filter !== "all" ? filter : "";
  let status = "";
  let entries = initial;
  const directory = privateDirectory();
  const snapshot = join(directory, "settings.json");
  try {
    while (true) {
      const visible = entries.filter((entry) => tab === "all" || entry.tab === tab);
      writePrivate(snapshot, JSON.stringify(entries.map(safeSetting)));
      const result = runFzf(visible.map((raw) => {
        const entry = safeSetting(raw);
        return `${entry.key}\t${entry.key}\t${displayValue(entry.value, entry.redacted)}\t${entry.description}`;
      }), [
        ...FZF_BASE_ARGS, "--no-multi", "--print-query", "--delimiter=\t", "--with-nth=2..", "--query", query,
        `--prompt=settings [${tab}]> `,
        `--header=${formatFzfHeader(`${status ? `${status}\n` : ""}Native: save GLOBAL · omp-zsh: current shell only`, [["Enter", "edit"], ["Tab/S-Tab", "category"], ["^G", "categories"], ["^A", "all"], ["^R", "reset global/shell"], ["^E", "config editor"], ["Esc", "close; keep changes"]], { maxWidth: getFzfPaneWidth(52) })}`,
        "--expect=tab,shift-tab,ctrl-g,ctrl-a,ctrl-r,ctrl-e",
        `--preview=${shQuote(process.execPath)} ${shQuote(SELF)} --preview ${shQuote(snapshot)} {1}`,
        `--preview-window=${getFzfPreviewWindow()}`,
      ]);
      if (!fzfSucceeded(result.code)) return;
      const selected = parseSettingsPickOutput(result.stdout);
      query = selected.query;
      if (selected.action === "tab" || selected.action === "shift-tab") {
        tab = tabs[(tabs.indexOf(tab) + (selected.action === "tab" ? 1 : tabs.length - 1)) % tabs.length];
        continue;
      }
      if (selected.action === "ctrl-a") { tab = "all"; continue; }
      if (selected.action === "ctrl-g") {
        const category = runFzf(tabs, [...FZF_BASE_ARGS, "--no-multi", "--prompt=category> "]);
        if (fzfSucceeded(category.code)) tab = category.stdout.trim();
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
      const category = SETTINGS_TABS.includes(filter) || filter === "internal" || filter === "omp-zsh";
      const terms = filter.toLowerCase().split(/\s+/).filter(Boolean);
      listSettings(entries.filter((entry) => !filter || filter === "all" || (category ? entry.tab === filter : terms.every((term) => `${entry.key} ${entry.description} ${entry.tab}`.toLowerCase().includes(term)))), false);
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
