#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { FZF_BASE_ARGS, canUseInteractiveFzf, runFzf, shQuote } from "./fzf.ts";
import { splitModelSpec } from "./models.ts";
import { getAgentDir, readSessionSummary, resolveConfigPath } from "./session.ts";
type Dict = Record<string, unknown>;

function record(value: unknown): Dict | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Dict)
    : undefined;
}

function text(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

const BOLD = "\x1b[1m";
const CYAN = "\x1b[36m";
const DIM = "\x1b[2;38;5;245m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m";
const RESET = "\x1b[0m";

function paint(value: string, style: string, useColor: boolean): string {
  return useColor ? `${style}${value}${RESET}` : value;
}

function display(value: string): string {
  return value.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ");
}

function row(name: string, width: number, details: string, useColor: boolean): string {
  return `${paint(display(name).padEnd(width), BOLD, useColor)}  ${paint(display(details), DIM, useColor)}`;
}

function detailPreview(
  title: string,
  fields: [string, string | number | undefined][],
  useColor: boolean,
): string {
  const lines = [paint(display(title), BOLD + CYAN, useColor), ""];
  for (const [label, value] of fields) {
    if (value !== undefined) {
      lines.push(`${paint(display(label) + ":", BOLD, useColor)} ${display(String(value))}`);
    }
  }
  return lines.join("\n");
}

export interface ModelPresetEntry {
  name: string;
  scope: "project" | "global";
  modelRoles: Record<string, string>;
  defaultThinkingLevel?: string;
  active: boolean;
}

function readConfig(dir: string): Dict {
  for (const filename of ["config.yml", "config.yaml"]) {
    try {
      const parsed = record(Bun.YAML.parse(readFileSync(join(dir, filename), "utf8")));
      if (parsed) return parsed;
    } catch {
      // A missing or malformed config does not prevent the other scope from loading.
    }
  }
  return {};
}

function modelRoles(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record(value) ?? {}).filter((pair): pair is [string, string] =>
      typeof pair[1] === "string" && pair[1].trim().length > 0,
    ),
  );
}

export function loadModelPresets(cwd: string, agentDir = getAgentDir()): {
  presets: ModelPresetEntry[];
  currentRoles: Record<string, string>;
  currentThinking?: string;
} {
  const global = readConfig(agentDir);
  const project = readConfig(join(cwd, ".omp"));
  const currentRoles = modelRoles({ ...record(global.modelRoles), ...record(project.modelRoles) });
  const currentThinking = text(project.defaultThinkingLevel, global.defaultThinkingLevel);
  const currentRoleCount = Object.keys(currentRoles).length;
  const byName = new Map<string, ModelPresetEntry>();
  for (const [scope, config] of [["global", global], ["project", project]] as const) {
    for (const [name, raw] of Object.entries(record(config.modelPresets) ?? {})) {
      const preset = record(raw);
      const roleConfig = record(preset?.modelRoles);
      if (!preset || !roleConfig) continue;
      const roles = modelRoles(roleConfig);
      if (Object.keys(roles).length !== Object.keys(roleConfig).length) continue;
      const defaultThinkingLevel = text(preset.defaultThinkingLevel);
      const entries = Object.entries(roles);
      byName.set(name, {
        name,
        scope,
        modelRoles: roles,
        defaultThinkingLevel,
        active: defaultThinkingLevel === currentThinking && entries.length === currentRoleCount
          && entries.every(([role, model]) => Object.hasOwn(currentRoles, role) && currentRoles[role] === model),
      });
    }
  }
  return {
    presets: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    currentRoles,
    currentThinking,
  };
}

export function formatPresetRow(entry: ModelPresetEntry, nameWidth: number, useColor = true): string {
  const marker = entry.active ? paint("*", GREEN, useColor) : " ";
  const details = [entry.scope, entry.modelRoles.default, entry.defaultThinkingLevel].filter(Boolean).join(" · ");
  return `${marker} ${row(entry.name, nameWidth, details, useColor)}`;
}

export function formatPresetPreview(entry: ModelPresetEntry, useColor = true): string {
  return detailPreview(entry.name, [
    ["Scope", entry.scope],
    ["Active", entry.active ? "yes" : "no"],
    ["Default thinking", entry.defaultThinkingLevel],
    ...Object.entries(entry.modelRoles),
  ], useColor);
}

function yamlScalar(val: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(val) && !/^(true|false|null|~|yes|no|on|off)$/i.test(val)) {
    return val;
  }
  return JSON.stringify(val);
}

function replaceTopLevelYamlBlock(
  raw: string,
  key: string,
  blockLines: string[] | null,
): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.length > 0 ? raw.replace(/\r\n/g, "\n").split("\n") : [];
  // Strip trailing empty line from split so we re-add clean trailing newline
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const keyRe = new RegExp(`^${key}:(?:\\s|$)`);
  const start = lines.findIndex((l) => keyRe.test(l));
  if (start !== -1) {
    let end = start + 1;
    while (end < lines.length) {
      const ln = lines[end];
      if (ln.trim() === "" || /^[ \t]/.test(ln)) {
        end++;
      } else {
        break;
      }
    }
    // Don't swallow trailing blank separator lines that belong before the next key
    while (end > start + 1 && lines[end - 1].trim() === "") {
      end--;
    }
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

function serializeModelPresetsBlock(
  presets: Record<string, { modelRoles: Record<string, string>; defaultThinkingLevel?: string }>,
): string[] | null {
  const names = Object.keys(presets);
  if (names.length === 0) return null;
  const out: string[] = ["modelPresets:"];
  for (const name of names) {
    const p = presets[name];
    out.push(`  ${yamlScalar(name)}:`);
    out.push("    modelRoles:");
    for (const [role, model] of Object.entries(p.modelRoles)) {
      if (model.trim()) out.push(`      ${yamlScalar(role)}: ${yamlScalar(model.trim())}`);
    }
    if (p.defaultThinkingLevel) {
      out.push(`    defaultThinkingLevel: ${yamlScalar(p.defaultThinkingLevel)}`);
    }
  }
  return out;
}

function readGlobalPresetsMap(
  agentDir: string,
): Record<string, { modelRoles: Record<string, string>; defaultThinkingLevel?: string }> {
  const globalCfg = readConfig(agentDir);
  const out: Record<string, { modelRoles: Record<string, string>; defaultThinkingLevel?: string }> = {};
  for (const [name, raw] of Object.entries(record(globalCfg.modelPresets) ?? {})) {
    const preset = record(raw);
    const roles = modelRoles(preset?.modelRoles);
    if (Object.keys(roles).length === 0) continue;
    const tl = text(preset?.defaultThinkingLevel);
    out[name] = tl ? { modelRoles: roles, defaultThinkingLevel: tl } : { modelRoles: roles };
  }
  return out;
}

/**
 * Persists a model preset directly into global `~/.omp/agent/config.yml`
 * using `omp`'s native `modelPresets:` YAML format (workaround for `omp --mode rpc`
 * exiting on stdin EOF before flushing async settings writes, and instant <2ms persistence).
 */
export function saveModelPresetToConfig(
  name: string,
  opts: { cwd: string; agentDir?: string; overrideModel?: string },
): { path: string; preset: ModelPresetEntry } {
  if (!NAME.test(name)) {
    throw new Error(`Invalid preset name "${name}": use a letter, then letters, digits, - or _`);
  }
  const agentDir = opts.agentDir ?? getAgentDir();
  const configPath = resolveConfigPath("global", opts.cwd, agentDir);
  const loaded = loadModelPresets(opts.cwd, agentDir);
  const roles: Record<string, string> = { ...loaded.currentRoles };
  let thinking = loaded.currentThinking;

  if (opts.overrideModel?.trim()) {
    const split = splitModelSpec(opts.overrideModel.trim());
    if (split.model) roles.default = split.model;
    if (split.thinking) thinking = split.thinking;
  }
  if (Object.keys(roles).length === 0) {
    throw new Error("No model roles configured to save. Set a model first with ':changemodel' or ':model'.");
  }

  const existing = readGlobalPresetsMap(agentDir);
  existing[name] = thinking ? { modelRoles: roles, defaultThinkingLevel: thinking } : { modelRoles: roles };

  const raw = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const updated = replaceTopLevelYamlBlock(raw, "modelPresets", serializeModelPresetsBlock(existing));
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, updated, "utf8");

  return {
    path: configPath,
    preset: {
      name,
      scope: "global",
      modelRoles: roles,
      defaultThinkingLevel: thinking,
      active: true,
    },
  };
}

export function deleteModelPresetFromConfig(
  name: string,
  opts: { cwd?: string; agentDir?: string } = {},
): { path: string; deleted: boolean; shadowedByProject: boolean } {
  const cwd = opts.cwd ?? process.cwd();
  const agentDir = opts.agentDir ?? getAgentDir();
  const configPath = resolveConfigPath("global", cwd, agentDir);
  const existing = readGlobalPresetsMap(agentDir);
  const hasGlobal = Object.hasOwn(existing, name);
  if (hasGlobal) {
    delete existing[name];
    const raw = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    const updated = replaceTopLevelYamlBlock(raw, "modelPresets", serializeModelPresetsBlock(existing));
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, updated, "utf8");
  }
  const projectCfg = readConfig(join(cwd, ".omp"));
  const hasProject = Object.hasOwn(record(projectCfg.modelPresets) ?? {}, name);
  return { path: configPath, deleted: hasGlobal, shadowedByProject: hasProject };
}

export function applyModelPresetToConfig(
  preset: ModelPresetEntry,
  opts: { cwd?: string; agentDir?: string } = {},
): { path: string } {
  const cwd = opts.cwd ?? process.cwd();
  const agentDir = opts.agentDir ?? getAgentDir();
  const configPath = resolveConfigPath("global", cwd, agentDir);
  let raw = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";

  const roleLines = ["modelRoles:"];
  for (const [role, model] of Object.entries(preset.modelRoles)) {
    if (model.trim()) roleLines.push(`  ${yamlScalar(role)}: ${yamlScalar(model.trim())}`);
  }
  raw = replaceTopLevelYamlBlock(raw, "modelRoles", roleLines);
  raw = replaceTopLevelYamlBlock(
    raw,
    "defaultThinkingLevel",
    preset.defaultThinkingLevel ? [`defaultThinkingLevel: ${yamlScalar(preset.defaultThinkingLevel)}`] : null,
  );
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, raw, "utf8");
  return { path: configPath };
}

export interface SshHostEntry {
  name: string;
  scope: "project" | "user";
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
  description?: string;
  compat?: boolean;
}

export function parseSshListJson(raw: string): SshHostEntry[] {
  const doc = parseJson(raw);
  const entries: SshHostEntry[] = [];
  function add(value: unknown, nameHint?: string, scopeHint?: SshHostEntry["scope"]): void {
    const host = record(value);
    if (!host) return;
    const name = text(nameHint, host.name, host.id, host.alias);
    const address = text(host.host, host.hostname, host.address);
    if (!name || !address) return;
    const port = typeof host.port === "number" ? host.port : Number(text(host.port));
    entries.push({
      name,
      scope: scopeHint ?? (host.scope === "project" ? "project" : "user"),
      host: address,
      user: text(host.user, host.username),
      port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined,
      identityFile: text(host.identityFile, host.identityKey, host.keyPath, host.key),
      description: text(host.description, host.desc),
      compat: typeof host.compat === "boolean" ? host.compat : undefined,
    });
  }
  if (Array.isArray(doc)) {
    for (const value of doc) add(value);
  } else {
    const grouped = record(doc);
    for (const scope of ["project", "user"] as const) {
      for (const [name, value] of Object.entries(record(grouped?.[scope]) ?? {})) add(value, name, scope);
    }
  }
  return entries;
}

export function formatSshHostRow(entry: SshHostEntry, nameWidth: number, useColor = true): string {
  const host = entry.port && entry.host.includes(":") ? `[${entry.host}]` : entry.host;
  const address = `${entry.user ? `${entry.user}@` : ""}${host}${entry.port ? `:${entry.port}` : ""}`;
  return row(entry.name, nameWidth, [entry.scope, address, entry.description].filter(Boolean).join(" · "), useColor);
}

export function formatSshHostPreview(entry: SshHostEntry, useColor = true): string {
  return detailPreview(entry.name, [
    ["Scope", entry.scope], ["Host", entry.host], ["User", entry.user], ["Port", entry.port],
    ["Identity file", entry.identityFile], ["Description", entry.description],
    ["Compatibility mode", entry.compat === undefined ? undefined : entry.compat ? "yes" : "no"],
  ], useColor);
}

export interface PluginEntry {
  id: string;
  name: string;
  version?: string;
  enabled?: boolean;
  scope?: string;
  source?: string;
  features: string[];
  description?: string;
  path?: string;
}

function featureNames(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.flatMap((value) => {
      const obj = record(value);
      const name = text(value, obj?.name, obj?.id);
      return name ? [name] : [];
    });
  }
  const features = record(raw);
  if (features) return Object.keys(features);
  return typeof raw === "string" ? [raw] : [];
}

export function parsePluginListJson(raw: string): PluginEntry[] {
  const doc = parseJson(raw);
  const entries: PluginEntry[] = [];
  function add(list: unknown, sourceHint?: string): void {
    if (!Array.isArray(list)) return;
    for (const value of list) {
      const plugin = record(value);
      if (!plugin) continue;
      const id = text(plugin.id, plugin.name, plugin.package);
      if (!id) continue;
      const manifest = record(plugin.manifest);
      const installation = Array.isArray(plugin.entries) ? record(plugin.entries[0]) : undefined;
      const enabled = plugin.enabled ?? installation?.enabled;
      entries.push({
        id,
        name: text(plugin.name) ?? id,
        version: text(plugin.version, installation?.version),
        enabled: typeof enabled === "boolean" ? enabled
          : typeof plugin.disabled === "boolean" ? !plugin.disabled : undefined,
        scope: text(plugin.scope),
        source: text(plugin.source, sourceHint),
        features: featureNames(plugin.features ?? manifest?.features ?? plugin.enabledFeatures),
        description: text(plugin.description, manifest?.description, installation?.description),
        path: text(plugin.path, plugin.installPath, installation?.installPath, installation?.path),
      });
    }
  }
  if (Array.isArray(doc)) {
    add(doc);
  } else {
    const grouped = record(doc);
    add(grouped?.npm, "npm");
    add(grouped?.marketplace, "marketplace");
  }
  return entries;
}

export function formatPluginRow(entry: PluginEntry, nameWidth: number, useColor = true): string {
  const status = entry.enabled === undefined ? undefined : entry.enabled ? "enabled" : "disabled";
  return row(entry.name, nameWidth, [entry.version, status, entry.scope, entry.source]
    .filter(Boolean).join(" · "), useColor);
}

export function formatPluginPreview(entry: PluginEntry, useColor = true): string {
  const status = entry.enabled === undefined ? undefined : entry.enabled ? "enabled" : "disabled";
  return detailPreview(entry.name, [
    ["ID", entry.id === entry.name ? undefined : entry.id],
    ["Version", entry.version], ["Status", status], ["Scope", entry.scope],
    ["Source", entry.source], ["Features", entry.features.length ? entry.features.join(", ") : undefined],
    ["Path", entry.path], ["Description", entry.description],
  ], useColor);
}

export interface SkillEntry {
  id: string;
  name: string;
  spec: string;
  version?: string;
  scope?: string;
  source?: string;
  description?: string;
  path?: string;
}

export function parseSkillListJson(raw: string): SkillEntry[] {
  const doc = parseJson(raw);
  const grouped = record(doc);
  const list = Array.isArray(doc) ? doc : [grouped?.skills, grouped?.results, grouped?.items, grouped?.hits].find(Array.isArray);
  if (!list) return [];
  const entries: SkillEntry[] = [];
  for (const value of list) {
    const skill = record(value);
    if (!skill) continue;
    const name = text(skill.name, skill.slug);
    const source = text(skill.source);
    const path = text(skill.path, skill.filePath, skill.installPath);
    // Native discovery reports the Skillshare store path, not the registry ID.
    const [, owner, pkg, storedVersion] = source?.startsWith("skillshare:")
      ? path?.match(/(?:^|\/)(@[^/]+)\/([^/@]+)\/([^/]+)\/SKILL\.md$/) ?? [] : [];
    const scope = text(skill.scope);
    const installScope = source?.match(/:(project|user)$/)?.[1];
    const scopedName = name && scope && scope !== "project" && scope !== "user" && scope !== "global"
      && !name.startsWith("@") ? `@${scope.replace(/^@/, "")}/${name}` : name;
    const packageId = owner ? `${owner}/${pkg}` : text(skill.package, skill.packageName, scopedName);
    const id = text(skill.id, packageId, skill.spec);
    if (!id) continue;
    entries.push({
      id,
      name: name ?? id,
      spec: text(skill.spec, skill.package, skill.packageName) ?? (packageId?.startsWith("@") ? packageId : id),
      version: text(skill.version, skill.latestVersion, skill.installedVersion, storedVersion),
      scope: text(skill.installScope, installScope, scope),
      source,
      description: text(skill.description, skill.summary),
      path,
    });
  }
  return entries;
}

export function formatSkillRow(entry: SkillEntry, nameWidth: number, useColor = true): string {
  return row(entry.name, nameWidth, [entry.version, entry.scope, entry.description].filter(Boolean).join(" · "), useColor);
}

export function formatSkillPreview(entry: SkillEntry, useColor = true): string {
  return detailPreview(entry.name, [
    ["Spec", entry.spec], ["Version", entry.version], ["Scope", entry.scope],
    ["Source", entry.source], ["Path", entry.path], ["Description", entry.description],
  ], useColor);
}

const shellQuote = shQuote;
export function resolveUserPath(input: string, cwd = process.cwd(), home = homedir()): string {
  const expanded =
    input === "~"
      ? home
      : input.startsWith("~/")
        ? join(home, input.slice(2))
        : input;
  return resolve(cwd, expanded);
}

export function normalizeDirList(dirs: string[], cwd = process.cwd(), home = homedir()): string[] {
  const unique = new Set<string>();
  for (const dir of dirs) {
    if (dir.trim()) unique.add(resolveUserPath(dir, cwd, home));
  }
  return [...unique];
}

export function formatDirShellArray(dirs: string[]): string {
  return `OMP_ZSH_EXTRA_DIRS=( ${dirs.map((dir) => `${shellQuote(dir)} `).join("")})`;
}

const USE_COLOR = process.env.NO_COLOR === undefined;
const SELF = import.meta.path;
const RPC = join(import.meta.dir, "rpc-cmd.ts");

function fail(message: string): number {
  console.error(message);
  return 1;
}

function run(command: string, args: string[], cwd?: string): number {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) return fail(`${command}: ${result.error.message}`);
  return result.status ?? (result.signal === "SIGINT" ? 130 : 1);
}

function omp(...args: string[]): number {
  return run("omp", args);
}

function hasPicker(): boolean {
  return canUseInteractiveFzf();
}

function ompJson(args: string[]): string | number {
  const result = spawnSync("omp", [...args, "--json"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) return fail(`omp: ${result.error.message}`);
  return result.status === 0 ? result.stdout : (result.status ?? 1);
}

function ask(question: string): string | undefined {
  let fd: number;
  try {
    fd = openSync("/dev/tty", "r+");
  } catch {
    fail("No controlling terminal available.");
    return;
  }
  try {
    writeSync(fd, question);
    const buffer = Buffer.allocUnsafe(4096);
    const length = readSync(fd, buffer, 0, buffer.length, null);
    return length ? buffer.toString("utf8", 0, length).trim() : undefined;
  } finally {
    closeSync(fd);
  }
}

function confirm(question: string): boolean {
  return /^y(?:es)?$/i.test(ask(`${question} [y/N] `) ?? "");
}

interface PickerOptions {
  prompt: string;
  header?: string;
  expect?: string;
  preview: string;
  query?: string;
  cwd?: string;
}

function pick<T>(
  items: T[],
  format: (entry: T) => string,
  { prompt, header, expect, preview, query, cwd }: PickerOptions,
): { action: string; entry?: T } | undefined {
  const dir = mkdtempSync(join(tmpdir(), "omp-zsh-pickers-"));
  const dataFile = join(dir, "items.json");
  try {
    writeFileSync(dataFile, JSON.stringify(items));
    const args = [
      ...FZF_BASE_ARGS, "--height=75%", "--no-multi",
      "--delimiter=\t", "--with-nth=2..", `--prompt=${prompt}`,
      `--preview=bun ${shellQuote(SELF)} ${preview} ${shellQuote(dataFile)} {1} --index`,
      "--preview-window=right:52%:wrap",
    ];
    if (header) args.push(`--header=${header}`);
    if (expect) args.push(`--expect=${expect}`);
    if (query) args.push(`--query=${query}`);
    const lines = items.map((entry, index) => `${index}\t${format(entry)}`);
    const result = runFzf(lines, args, { cwd });
    if (result.code === 127) {
      fail("fzf not found.");
      return;
    }
    if (result.code !== 0 && result.code !== 1) return;
    const outLines = result.stdout.split("\n");
    const action = expect ? outLines.shift() ?? "" : "";
    const index = outLines[0]?.split("\t", 1)[0];
    const entry = index && /^\d+$/.test(index) ? items[Number(index)] : undefined;
    return { action, entry };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function width<T>(items: T[], name: (entry: T) => string): number {
  return items.reduce((max, entry) => Math.min(26, Math.max(max, name(entry).length)), 8);
}

const NO_PRESETS = "No model presets saved. Use ':modelpreset save <name>' to create one.";
const NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

function writePresetState(
  stateFile: string | undefined,
  vars: Record<string, string | undefined>,
): void {
  if (!stateFile) return;
  const lines: string[] = [];
  for (const [k, v] of Object.entries(vars)) {
    if (v !== undefined) lines.push(`${k}=${shellQuote(v)}`);
  }
  writeFileSync(stateFile, `${lines.join("\n")}${lines.length ? "\n" : ""}`, "utf8");
}

function modelpreset({ args, cwd, session, stateFile, overrideModel }: LocalOptions): number {
  const op = args[0]?.toLowerCase();
  const doSave = (name: string): number => {
    const { path } = saveModelPresetToConfig(name, { cwd, overrideModel });
    console.log(
      `${paint("✓", GREEN, USE_COLOR && Boolean(process.stdout.isTTY))} Saved model preset "${name}" (${path})`,
    );
    writePresetState(stateFile, { OMP_ZSH_PRESET_ACTION: "saved", OMP_ZSH_PRESET_NAME: name });
    return 0;
  };
  const doDelete = (name: string): number => {
    const res = deleteModelPresetFromConfig(name, { cwd });
    if (!res.deleted) {
      if (res.shadowedByProject) {
        return fail(`Preset "${name}" is defined in project .omp/config.yml; edit that file to remove it.`);
      }
      return fail(`Model preset not found: ${name}`);
    }
    console.log(
      `${paint("✓", GREEN, USE_COLOR && Boolean(process.stdout.isTTY))} Deleted model preset "${name}" (${res.path})`,
    );
    writePresetState(stateFile, { OMP_ZSH_PRESET_ACTION: "deleted", OMP_ZSH_PRESET_NAME: name });
    return 0;
  };
  const doSwitch = (preset: ModelPresetEntry): number => {
    const { path } = applyModelPresetToConfig(preset, { cwd });
    const defModel = preset.modelRoles.default;
    const nextSpec =
      defModel && preset.defaultThinkingLevel && !defModel.includes(":")
        ? `${defModel}:${preset.defaultThinkingLevel}`
        : defModel;
    console.log(
      `${paint("✓", GREEN, USE_COLOR && Boolean(process.stdout.isTTY))} Switched to preset "${preset.name}" (${path})`,
    );
    if (session && nextSpec) {
      writePresetState(stateFile, {
        OMP_ZSH_PRESET_ACTION: "switched",
        OMP_ZSH_PRESET_NAME: preset.name,
        OMP_ZSH_SET_OVERRIDE: "1",
        OMP_ZSH_NEXT_OVERRIDE: nextSpec,
      });
    } else {
      writePresetState(stateFile, {
        OMP_ZSH_PRESET_ACTION: "switched",
        OMP_ZSH_PRESET_NAME: preset.name,
        OMP_ZSH_CLEAR_OVERRIDE: "1",
      });
    }
    return 0;
  };

  if (op === "save") {
    const name = args[1]?.trim();
    if (!name) return fail("Usage: :modelpreset save <name>");
    return doSave(name);
  }
  if (op === "delete" || op === "rm") {
    const name = args[1]?.trim();
    if (!name) return fail("Usage: :modelpreset delete <name>");
    return doDelete(name);
  }
  if (op === "switch") {
    const name = args[1]?.trim();
    if (!name) return fail("Usage: :modelpreset switch <name>");
    const { presets } = loadModelPresets(cwd);
    const match = presets.find((p) => p.name === name);
    if (!match) return fail(`Model preset not found: ${name}`);
    return doSwitch(match);
  }

  const interactive = hasPicker();
  if (op === "list" || op === "ls" || !interactive) {
    const { presets } = loadModelPresets(cwd);
    const nameWidth = width(presets, (entry) => entry.name);
    const fmt = (entry: ModelPresetEntry) =>
      formatPresetRow(entry, nameWidth, USE_COLOR && Boolean(process.stdout.isTTY));
    console.log(presets.length ? presets.map(fmt).join("\n") : NO_PRESETS);
    return 0;
  }

  let query = args.join(" ");
  while (true) {
    const { presets } = loadModelPresets(cwd);
    const nameWidth = width(presets, (entry) => entry.name);
    const baseHeader =
      "Enter: switch & persist  ·  Ctrl-N: save current as preset  ·  Ctrl-D: delete  ·  Esc: cancel";
    const choice = pick(presets, (entry) => formatPresetRow(entry, nameWidth, USE_COLOR), {
      prompt: "preset> ",
      header: presets.length ? baseHeader : `${paint("No presets saved yet.", DIM, USE_COLOR)}\n${baseHeader}`,
      expect: "ctrl-n,ctrl-s,ctrl-d",
      preview: "preset-preview",
      query,
      cwd,
    });
    query = "";
    if (!choice) return 0;
    if (choice.action === "ctrl-n" || choice.action === "ctrl-s") {
      const name = ask("Preset name (empty to cancel): ");
      if (name) {
        try {
          doSave(name);
        } catch (err) {
          fail(err instanceof Error ? err.message : String(err));
        }
      }
      continue;
    }
    if (choice.action === "ctrl-d") {
      if (choice.entry && confirm(`Delete preset ${display(choice.entry.name)}?`)) {
        doDelete(choice.entry.name);
      }
      continue;
    }
    if (!choice.entry) return 0;
    return doSwitch(choice.entry);
  }
}

const NO_SSH = "No SSH hosts configured. Use ':ssh add <name> --host <addr>' or press Ctrl-A.";

function addSshHost(): number {
  const name = ask("SSH host name (empty to cancel): ");
  if (!name) return 0;
  const host = ask("Host address (empty to cancel): ");
  if (!host) return 0;
  const user = ask("Username (optional): ");
  if (user === undefined) return 0;
  const port = ask("Port (optional): ");
  if (port === undefined) return 0;
  if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
    return fail("SSH port must be an integer from 1 to 65535.");
  }
  const selectedScope = ask("Scope (project/user, default project): ");
  if (selectedScope === undefined) return 0;
  const scope = selectedScope || "project";
  if (scope !== "project" && scope !== "user") return fail("SSH scope must be user or project.");
  return omp("ssh", "add", name, `--host=${host}`, ...(user ? [`--user=${user}`] : []),
    ...(port ? [`--port=${port}`] : []), `--scope=${scope}`);
}

function ssh(args: string[]): number {
  if (args.length && (args[0] !== "list" || args.length > 1)) return omp("ssh", ...args);
  const raw = ompJson(["ssh", "list"]);
  if (typeof raw === "number") return raw;
  const hosts = parseSshListJson(raw);
  const nameWidth = width(hosts, (entry) => entry.name);
  const interactive = hasPicker();
  if (!hosts.length) {
    console.log(paint(NO_SSH, DIM, USE_COLOR && Boolean(process.stdout.isTTY)));
    if (!interactive) return 0;
  }
  if (!interactive) {
    console.log(hosts.map((entry) => formatSshHostRow(entry, nameWidth, USE_COLOR && Boolean(process.stdout.isTTY))).join("\n"));
    return 0;
  }
  const header = "Enter: show details  ·  Ctrl-A: add host  ·  Ctrl-D: remove host  ·  Esc: cancel";
  const choice = pick(hosts, (entry) => formatSshHostRow(entry, nameWidth, USE_COLOR), {
    prompt: "ssh> ", header: hosts.length ? header : `${paint(NO_SSH, DIM, USE_COLOR)}\n${header}`,
    expect: "ctrl-a,ctrl-d", preview: "ssh-preview",
  });
  if (choice?.action === "ctrl-a") return addSshHost();
  if (!choice?.entry) return 0;
  const entry = choice.entry;
  if (choice.action === "ctrl-d") {
    return confirm(`Remove ${entry.scope} SSH host ${display(entry.name)}?`)
      ? omp("ssh", "remove", entry.name, `--scope=${entry.scope}`) : 0;
  }
  console.log(formatSshHostPreview(entry, USE_COLOR && Boolean(process.stdout.isTTY)));
  return 0;
}

function plugins(args: string[]): number {
  if (args.length) return omp("plugin", ...args);
  const raw = ompJson(["plugin", "list"]);
  if (typeof raw === "number") return raw;
  const entries = parsePluginListJson(raw);
  const nameWidth = width(entries, (entry) => entry.name);
  const interactive = hasPicker();
  if (!interactive) {
    if (!entries.length) {
      console.log(paint("No plugins installed. Try ':plugins install <pkg>', ':plugins discover', or ':marketplace'.",
        DIM, USE_COLOR && Boolean(process.stdout.isTTY)));
      return 0;
    }
    console.log(entries.map((entry) => formatPluginRow(entry, nameWidth, USE_COLOR && Boolean(process.stdout.isTTY))).join("\n"));
    return 0;
  }
  const baseHeader = entries.length
    ? "Enter: details  ·  Ctrl-E: enable  ·  Ctrl-D: disable  ·  Ctrl-U: upgrade  ·  Ctrl-X: uninstall  ·  Ctrl-I: install  ·  Ctrl-M: marketplace  ·  Esc: cancel"
    : `${paint("No plugins installed.", DIM, USE_COLOR)}\nCtrl-I: install pkg  ·  Ctrl-M: marketplace  ·  Esc: cancel`;
  const choice = pick(entries, (entry) => formatPluginRow(entry, nameWidth, USE_COLOR), {
    prompt: "plugins> ",
    header: baseHeader,
    expect: "ctrl-e,ctrl-d,ctrl-u,ctrl-x,ctrl-i,ctrl-m",
    preview: "plugin-preview",
  });
  if (!choice) return 0;
  if (choice.action === "ctrl-i") {
    const pkg = ask("Plugin package/spec to install (empty to cancel): ");
    return pkg ? omp("plugin", "install", pkg) : 0;
  }
  if (choice.action === "ctrl-m") {
    return omp("plugin", "marketplace", "list");
  }
  if (!choice.entry) return 0;
  const { entry, action } = choice;
  const target = [entry.id];
  if (entry.scope === "user" || entry.scope === "project") target.push(`--scope=${entry.scope}`);
  switch (action) {
    case "ctrl-e": return omp("plugin", "enable", ...target);
    case "ctrl-d": return omp("plugin", "disable", ...target);
    case "ctrl-u": return omp("plugin", "upgrade", ...target);
    case "ctrl-x": return confirm(`Uninstall plugin ${display(entry.id)}?`)
      ? omp("plugin", "uninstall", ...target) : 0;
    default:
      console.log(formatPluginPreview(entry, USE_COLOR && Boolean(process.stdout.isTTY)));
      return 0;
  }
}

function searchSkills(query?: string): number {
  const term = query || ask("Search the skill registry (empty to cancel): ");
  if (!term) return 0;
  const raw = ompJson(["skill", "search", term]);
  if (typeof raw === "number") return raw;
  const entries = parseSkillListJson(raw);
  if (!entries.length) {
    console.log(`No skills found for ${display(JSON.stringify(term))}.`);
    return 0;
  }
  const nameWidth = width(entries, (entry) => entry.name);
  const choice = pick(entries, (entry) => formatSkillRow(entry, nameWidth, USE_COLOR), {
    prompt: "skill search> ", header: "Enter: install  ·  Ctrl-I: info  ·  Esc: cancel",
    expect: "ctrl-i", preview: "skill-preview",
  });
  if (!choice?.entry) return 0;
  return omp("skill", choice.action === "ctrl-i" || choice.action === "tab" ? "info" : "install", choice.entry.spec);
}

function skills(args: string[]): number {
  const op = args[0];
  if (op === "search") {
    const terms = args.slice(1);
    // Explicit native flags (including --json) must not be consumed as a picker query.
    return hasPicker() && !terms.some((arg) => arg.startsWith("-"))
      ? searchSkills(terms.join(" ")) : omp("skill", ...args);
  }
  if ((op && op !== "installed") || args.length > 1 || !hasPicker()) {
    return omp("skill", ...(!op || op === "installed" ? ["list", ...args.slice(1)] : args));
  }
  const raw = ompJson(["skill", "list"]);
  if (typeof raw === "number") return raw;
  const entries = parseSkillListJson(raw);
  const nameWidth = width(entries, (entry) => entry.name);
  const header = "Enter: info  ·  Ctrl-U: update  ·  Ctrl-X: uninstall  ·  Ctrl-F: search registry  ·  Esc: cancel";
  const choice = pick(entries, (entry) => formatSkillRow(entry, nameWidth, USE_COLOR), {
    prompt: "skills> ", header: entries.length ? header : `No installed skills.\n${header}`,
    expect: "ctrl-u,ctrl-x,ctrl-f,ctrl-s", preview: "skill-preview",
  });
  if (choice?.action === "ctrl-f" || choice?.action === "ctrl-s") return searchSkills();
  if (!choice?.entry) return 0;
  const { entry, action } = choice;
  const packageId = entry.spec.match(/^@[^/]+\/[^/@]+/)?.[0];
  if (entry.source && entry.path && !packageId) {
    if (action) return fail(`${display(entry.name)} is a local skill; manage it at ${display(entry.path)}.`);
    console.log(formatSkillPreview(entry, USE_COLOR && Boolean(process.stdout.isTTY)));
    return 0;
  }
  const id = packageId ?? entry.id;
  const scopeFlag = entry.scope === "global" || entry.scope === "user" ? ["--global"] : [];
  if (action === "ctrl-u") return omp("skill", "update", id, ...scopeFlag);
  if (action === "ctrl-x") {
    return confirm(`Uninstall skill ${display(id)}?`) ? omp("skill", "uninstall", id, ...scopeFlag) : 0;
  }
  return omp("skill", "info", entry.spec);
}

interface DirEntry {
  path: string;
  primary?: boolean;
}

function pickDir(entries: DirEntry[], cwd: string, options: Omit<PickerOptions, "cwd" | "preview">) {
  return pick(entries, (entry) => display(entry.path) + (entry.primary ? "  [primary]" : ""), {
    ...options, cwd, preview: "dir-preview",
  });
}

function scanSubdirs(root: string, maxDepth: number): string[] {
  const fd = Bun.which("fd");
  const result = fd
    ? spawnSync(
      fd,
      ["--type", "d", "--max-depth", String(maxDepth), "--hidden", "--exclude", ".git", "--exclude", "node_modules", "--print0"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    )
    : spawnSync(
      "find",
      [".", "-maxdepth", String(maxDepth), "(", "-name", ".git", "-o", "-name", "node_modules", ")", "-prune", "-o", "-type", "d", "-print0"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  if (result.error || result.status !== 0) return [];
  return normalizeDirList(result.stdout.split("\0"), root).filter((dir) => dir !== root);
}

/**
 * Discovers nearby candidate directories for `:add-dir` / `:dirs` Ctrl-A:
 * subdirectories of `cwd` plus sibling directories under `dirname(cwd)` (matching
 * multi-repo workspaces like `~/workspace/omp-zsh` + `~/workspace/browser`).
 */
export function findCandidateDirs(cwd: string, home = homedir()): string[] {
  const resolvedCwd = resolve(cwd);
  const unique = new Set<string>();
  const parent = dirname(resolvedCwd);
  if (parent && parent !== resolvedCwd && parent !== "/") {
    const siblingDepth = parent === home ? 1 : 2;
    for (const dir of scanSubdirs(parent, siblingDepth)) {
      if (dir !== resolvedCwd) unique.add(dir);
    }
  }
  for (const dir of scanSubdirs(resolvedCwd, 3)) {
    if (dir !== resolvedCwd) unique.add(dir);
  }
  return [...unique];
}

interface LocalOptions {
  args: string[];
  cwd: string;
  session?: string;
  sessionFile?: string;
  stateFile?: string;
  overrideModel?: string;
  extraDirs: string[];
}

function parseLocalArgs(argv: string[]): LocalOptions {
  const options: LocalOptions = { args: [], cwd: process.cwd(), extraDirs: [] };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--" || !flag.startsWith("-")) {
      options.args = argv.slice(flag === "--" ? i + 1 : i);
      break;
    }
    const value = argv[++i];
    if (!value) throw new Error(`Missing value for ${flag}.`);
    switch (flag) {
      case "--cwd": options.cwd = resolve(value); break;
      case "--session": options.session = value; break;
      case "--session-file": options.sessionFile = resolve(value); break;
      case "--state-file": options.stateFile = resolve(value); break;
      case "--override": options.overrideModel = value; break;
      case "--extra-dir": options.extraDirs.push(value); break;
      default: throw new Error(`Unknown option: ${flag}`);
    }
  }
  return options;
}

interface LiveDirsState {
  cwd: string;
  primaryDir: string;
  session?: string;
  paths: string[];
  removedCount: number;
  addedCount: number;
  notice?: string;
  noticeError?: boolean;
}

const DIRS_BASE_HEADER =
  "Enter: cd into dir  ·  Ctrl-A: add dir  ·  Ctrl-D: remove extra dir (stays open)  ·  Esc: done";

function formatLiveDirsHeader(state: LiveDirsState, useColor = USE_COLOR): string {
  const lines: string[] = [];
  if (state.primaryDir && state.primaryDir !== state.cwd) {
    lines.push(
      paint(
        `Shell cwd: ${display(state.cwd)} (session stays in ${display(state.primaryDir)}; use :move to relocate)`,
        DIM,
        useColor,
      ),
    );
  }
  if (state.notice) {
    lines.push(
      state.noticeError
        ? paint(display(state.notice), RED, useColor)
        : paint(display(state.notice), GREEN, useColor),
    );
  }
  lines.push(DIRS_BASE_HEADER);
  return lines.join("\n");
}

function formatLiveDirLines(state: LiveDirsState): string[] {
  const primary = state.primaryDir || state.cwd;
  const extras = state.paths.filter((dir) => dir !== primary);
  return [
    `0\t${display(primary)}  [primary]`,
    ...extras.map((dir, i) => `${i + 1}\t${display(dir)}`),
  ];
}
function dirListLive(liveFile: string): number {
  const state = parseJson(readFileSync(liveFile, "utf8")) as LiveDirsState | undefined;
  if (!state) return 1;
  console.log(formatLiveDirLines(state).join("\n"));
  return 0;
}

function dirHeaderLive(liveFile: string): number {
  const state = parseJson(readFileSync(liveFile, "utf8")) as LiveDirsState | undefined;
  if (!state) return 1;
  console.log(formatLiveDirsHeader(state, USE_COLOR));
  return 0;
}

function dirRemoveLive(liveFile: string, rawIdx: string): number {
  const state = parseJson(readFileSync(liveFile, "utf8")) as LiveDirsState | undefined;
  if (!state) return 1;
  const idx = Number(rawIdx);
  if (!Number.isInteger(idx) || idx < 0) return 0;
  if (idx === 0) {
    state.notice = "Cannot remove primary working directory (use :move to change it).";
    state.noticeError = true;
    writeFileSync(liveFile, JSON.stringify(state));
    return 0;
  }
  const primary = state.primaryDir || state.cwd;
  const extras = state.paths.filter((dir) => dir !== primary);
  const target = extras[idx - 1];
  if (!target) return 0;
  state.paths = state.paths.filter((dir) => dir !== target);
  state.removedCount = (state.removedCount || 0) + 1;
  state.notice = `Removed directory: ${target}`;
  state.noticeError = false;
  writeFileSync(liveFile, JSON.stringify(state));
  if (state.session) {
    spawnSync("bun", [RPC, "remove-dir", "--session", state.session, "--", target], {
      cwd: state.cwd,
      stdio: "ignore",
    });
  }
  return 0;
}

function dirPreviewLive(liveFile: string, rawIdx: string): number {
  const state = parseJson(readFileSync(liveFile, "utf8")) as LiveDirsState | undefined;
  if (!state) return 1;
  const idx = Number(rawIdx);
  if (!Number.isInteger(idx) || idx < 0) return 1;
  const primary = state.primaryDir || state.cwd;
  const extras = state.paths.filter((dir) => dir !== primary);
  const target = idx === 0 ? primary : extras[idx - 1];
  if (!target) return 1;
  return run("ls", ["-la", "--", target]);
}

function dirPreviewAdd(dataFile: string, rawIdx: string, rawQuery: string, cwd: string): number {
  const data = parseJson(readFileSync(dataFile, "utf8"));
  const entries = Array.isArray(data) ? (data as DirEntry[]) : [];
  let target: string | undefined;
  if (rawIdx && /^\d+$/.test(rawIdx)) {
    target = entries[Number(rawIdx)]?.path;
  }
  if (!target && rawQuery?.trim()) {
    target = resolveUserPath(rawQuery.trim(), cwd);
  }
  if (!target) {
    console.log(paint("Type any directory path (e.g. ~/workspace/other, ../sibling, /opt/data).", DIM, USE_COLOR));
    return 0;
  }
  if (!existsSync(target)) {
    console.log(paint(`No such directory: ${display(target)}`, RED, USE_COLOR));
    return 0;
  }
  let isDir = false;
  try { isDir = statSync(target).isDirectory(); } catch { /* ignore */ }
  if (!isDir) {
    console.log(paint(`Not a directory: ${display(target)}`, RED, USE_COLOR));
    return 0;
  }
  return run("ls", ["-la", "--", target]);
}

export interface DirMutationResult {
  ok: boolean;
  changed: boolean;
  path: string;
  message: string;
}

export function applyAddDir(
  rawTarget: string,
  cwd: string,
  paths: string[],
  home = homedir(),
  primaryDir = cwd,
): DirMutationResult {
  const resolvedCwd = resolve(cwd);
  const resolvedPrimary = resolve(primaryDir);
  const absPath = resolveUserPath(rawTarget.trim(), resolvedCwd, home);
  if (!existsSync(absPath)) {
    return { ok: false, changed: false, path: absPath, message: `No such directory: ${absPath}` };
  }
  let isDirectory = false;
  try { isDirectory = statSync(absPath).isDirectory(); } catch { /* ignore */ }
  if (!isDirectory) {
    return { ok: false, changed: false, path: absPath, message: `Not a directory: ${absPath}` };
  }
  if (absPath === resolvedPrimary) {
    return {
      ok: false,
      changed: false,
      path: absPath,
      message: `Already the primary working directory: ${resolvedPrimary}`,
    };
  }
  if (paths.includes(absPath)) {
    return { ok: true, changed: false, path: absPath, message: `Directory already added: ${absPath}` };
  }
  paths.push(absPath);
  return { ok: true, changed: true, path: absPath, message: `Added directory: ${absPath}` };
}

export function applyRemoveDir(
  rawTarget: string,
  cwd: string,
  paths: string[],
  home = homedir(),
  primaryDir = cwd,
): DirMutationResult {
  const resolvedCwd = resolve(cwd);
  const resolvedPrimary = resolve(primaryDir);
  const absPath = resolveUserPath(rawTarget.trim(), resolvedCwd, home);
  const idx = paths.indexOf(absPath);
  if (idx < 0) {
    if (absPath === resolvedPrimary) {
      return {
        ok: false,
        changed: false,
        path: absPath,
        message: `Cannot remove primary working directory (${resolvedPrimary}); use :move to change it.`,
      };
    }
    return { ok: false, changed: false, path: absPath, message: `Not an extra directory: ${absPath}` };
  }
  paths.splice(idx, 1);
  return { ok: true, changed: true, path: absPath, message: `Removed directory: ${absPath}` };
}

function pickAddDirPath(cwd: string, existingPaths: string[]): string | undefined {
  const candidates = findCandidateDirs(cwd).filter((d) => !existingPaths.includes(d));
  const entries: DirEntry[] = candidates.map((path) => ({ path }));
  const dir = mkdtempSync(join(tmpdir(), "omp-zsh-add-dir-"));
  const dataFile = join(dir, "dirs.json");
  try {
    writeFileSync(dataFile, JSON.stringify(entries));
    const lines = entries.map((entry, idx) => `${idx}\t${display(entry.path)}`);
    const previewCmd = `bun ${shellQuote(SELF)} dir-preview-add ${shellQuote(dataFile)} {1} {q} ${shellQuote(cwd)}`;
    const res = runFzf(
      lines,
      [
        ...FZF_BASE_ARGS,
        "--height=75%",
        "--no-multi",
        "--print-query",
        "--expect=ctrl-p",
        "--delimiter=\t",
        "--with-nth=2..",
        "--prompt=add-dir> ",
        "--header=Enter: add selected (or typed path, e.g. ~/other/repo)  ·  Ctrl-P: type custom path  ·  Esc: cancel",
        `--preview=${previewCmd}`,
        "--preview-window=right:52%:wrap",
      ],
      { cwd },
    );
    if (res.code !== 0 && res.code !== 1) return undefined;
    const outLines = res.stdout.split("\n");
    const query = (outLines[0] ?? "").trim();
    const key = (outLines[1] ?? "").trim();
    const pickedLine = (outLines[2] ?? "").trim();
    if (key === "ctrl-p") {
      const typed = ask("Directory path to add (empty to cancel): ");
      return typed || undefined;
    }
    const rawIdx = pickedLine.split("\t", 1)[0];
    if (rawIdx && /^\d+$/.test(rawIdx)) {
      const entry = entries[Number(rawIdx)];
      if (entry) return entry.path;
    }
    return query || undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function dirs({ args, cwd, session, sessionFile, stateFile, extraDirs }: LocalOptions): number {
  if (!stateFile) return fail("dirs requires --state-file <path>.");
  const sessionCwd = sessionFile ? readSessionSummary(sessionFile)?.cwd : undefined;
  const primaryDir = sessionCwd ? resolve(sessionCwd) : cwd;
  let paths = normalizeDirList(extraDirs, cwd);
  let [action = "pick", target] = args;
  let message = "";
  let cdTarget: string | undefined;
  const interactive = hasPicker();

  if (action === "list" || (action === "pick" && !interactive)) {
    const lines = [
      `${display(primaryDir)}  [primary]`,
      ...paths.filter((dir) => dir !== primaryDir).map((dir) => `${display(dir)}  [extra]`),
    ];
    if (primaryDir !== cwd) {
      lines.push(`(shell cwd: ${display(cwd)} — session stays in ${display(primaryDir)}; use :move to relocate)`);
    }
    console.log(lines.join("\n"));
  } else if (action === "pick") {
    const tmpDir = mkdtempSync(join(tmpdir(), "omp-zsh-dirs-live-"));
    const liveFile = join(tmpDir, "dirs.json");
    try {
      const liveState: LiveDirsState = {
        cwd,
        primaryDir,
        session,
        paths: [...paths],
        removedCount: 0,
        addedCount: 0,
      };
      writeFileSync(liveFile, JSON.stringify(liveState));
      const removeCmd = `bun ${shellQuote(SELF)} dir-remove-live ${shellQuote(liveFile)} {1}`;
      const reloadCmd = `bun ${shellQuote(SELF)} dir-list-live ${shellQuote(liveFile)}`;
      const headerCmd = `bun ${shellQuote(SELF)} dir-header-live ${shellQuote(liveFile)}`;
      const previewCmd = `bun ${shellQuote(SELF)} dir-preview-live ${shellQuote(liveFile)} {1}`;

      while (true) {
        const current = parseJson(readFileSync(liveFile, "utf8")) as LiveDirsState;
        const lines = formatLiveDirLines(current);
        const res = runFzf(
          lines,
          [
            ...FZF_BASE_ARGS,
            "--height=75%",
            "--no-multi",
            "--delimiter=\t",
            "--with-nth=2..",
            "--prompt=dirs> ",
            `--header=${formatLiveDirsHeader(current, USE_COLOR)}`,
            "--expect=ctrl-a",
            `--bind=ctrl-d:execute-silent(${removeCmd})+reload(${reloadCmd})+transform-header(${headerCmd})`,
            `--preview=${previewCmd}`,
            "--preview-window=right:52%:wrap",
          ],
          { cwd },
        );
        if (res.code !== 0 && res.code !== 1) break;
        const outLines = res.stdout.split("\n");
        const key = (outLines[0] ?? "").trim();
        const pickedLine = (outLines[1] ?? "").trim();
        if (key === "ctrl-a") {
          const latest = parseJson(readFileSync(liveFile, "utf8")) as LiveDirsState;
          const chosen = pickAddDirPath(cwd, [primaryDir, ...latest.paths]);
          if (chosen) {
            const result = applyAddDir(chosen, cwd, latest.paths, homedir(), primaryDir);
            if (result.ok && result.changed) {
              latest.addedCount = (latest.addedCount || 0) + 1;
              if (session) {
                spawnSync("bun", [RPC, "add-dir", "--session", session, "--", result.path], {
                  cwd,
                  stdio: "ignore",
                });
              }
            }
            latest.notice = result.ok ? `✓ ${result.message}` : `✗ ${result.message}`;
            latest.noticeError = !result.ok;
            writeFileSync(liveFile, JSON.stringify(latest));
          }
          continue;
        }
        const rawIdx = pickedLine.split("\t", 1)[0];
        if (rawIdx && /^\d+$/.test(rawIdx)) {
          const latest = parseJson(readFileSync(liveFile, "utf8")) as LiveDirsState;
          const extras = latest.paths.filter((dir) => dir !== primaryDir);
          const idx = Number(rawIdx);
          cdTarget = idx === 0 ? primaryDir : extras[idx - 1];
        }
        break;
      }

      const finalState = parseJson(readFileSync(liveFile, "utf8")) as LiveDirsState;
      paths = finalState.paths;
      const notes: string[] = [];
      if (finalState.addedCount > 0) notes.push(`added ${finalState.addedCount}`);
      if (finalState.removedCount > 0) notes.push(`removed ${finalState.removedCount}`);
      if (notes.length > 0) {
        message = `Updated extra directories (${notes.join(", ")})`;
      } else if (finalState.notice) {
        message = finalState.notice;
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } else if (action === "add" || action === "remove") {
    if (!target && !interactive) return fail(`Usage: :${action}-dir <path>`);
    if (!target) {
      if (action === "add") {
        target = pickAddDirPath(cwd, [primaryDir, ...paths]);
      } else if (paths.length) {
        target = pickDir(paths.map((path) => ({ path })), cwd, { prompt: "remove-dir> " })?.entry?.path;
      } else {
        message = "No extra directories to remove.";
      }
    }
    if (target) {
      const result = action === "add"
        ? applyAddDir(target, cwd, paths, homedir(), primaryDir)
        : applyRemoveDir(target, cwd, paths, homedir(), primaryDir);
      if (!result.ok) return fail(result.message);
      message = result.message;
      if (session && result.changed) {
        // A just-created session may not have reached disk yet; shell state still applies on the next prompt.
        spawnSync("bun", [RPC, `${action}-dir`, "--session", session, "--", result.path], {
          cwd,
          stdio: "ignore",
        });
      }
    }
  } else {
    return fail(`Unknown directory action: ${display(action)}`);
  }

  writeFileSync(stateFile, [
    formatDirShellArray(paths),
    `OMP_ZSH_DIRS_ACTION=${shellQuote(action)}`,
    `OMP_ZSH_DIRS_MSG=${shellQuote(message)}`,
    ...(cdTarget ? [`OMP_ZSH_CD_TARGET=${shellQuote(cdTarget)}`] : []),
    "",
  ].join("\n"));
  return 0;
}

function preview<T>(
  args: string[],
  key: (entry: T) => string,
  show: (entry: T) => number,
): number {
  const [file, id, indexFlag] = args;
  if (!file || id === undefined) return 1;
  const data = parseJson(readFileSync(file, "utf8"));
  if (!Array.isArray(data)) return 1;
  const entries = data as T[];
  const entry = indexFlag === "--index" ? entries[Number(id)] : entries.find((entry) => key(entry) === id);
  return entry === undefined ? 1 : show(entry);
}

function printPreview<T>(args: string[], key: (entry: T) => string, format: (entry: T, useColor: boolean) => string): number {
  return preview(args, key, (entry) => {
    console.log(format(entry, USE_COLOR));
    return 0;
  });
}

function main([sub, ...args]: string[]): number {
  const passthrough = args[0] === "--" ? args.slice(1) : args;
  try {
    switch (sub) {
      case "modelpreset": return modelpreset(parseLocalArgs(args));
      case "ssh": return ssh(passthrough);
      case "plugins": return plugins(passthrough);
      case "marketplace": return omp("plugin", "marketplace", ...passthrough);
      case "skills": return skills(passthrough);
      case "dirs": return dirs(parseLocalArgs(args));
      case "preset-preview": return printPreview(args, (entry: ModelPresetEntry) => entry.name, formatPresetPreview);
      case "ssh-preview": return printPreview(args, (entry: SshHostEntry) => `${entry.scope}:${entry.name}`, formatSshHostPreview);
      case "plugin-preview": return printPreview(args, (entry: PluginEntry) => entry.id, formatPluginPreview);
      case "skill-preview": return printPreview(args, (entry: SkillEntry) => entry.id, formatSkillPreview);
      case "dir-preview": return preview(args, (entry: DirEntry) => entry.path, (entry) => run("ls", ["-la", "--", entry.path]));
      case "dir-list-live": return args[0] ? dirListLive(args[0]) : 1;
      case "dir-header-live": return args[0] ? dirHeaderLive(args[0]) : 1;
      case "dir-remove-live": return args[0] && args[1] !== undefined ? dirRemoveLive(args[0], args[1]) : 1;
      case "dir-preview-live": return args[0] && args[1] !== undefined ? dirPreviewLive(args[0], args[1]) : 1;
      case "dir-preview-add": return args[0] ? dirPreviewAdd(args[0], args[1] ?? "", args[2] ?? "", args[3] ?? process.cwd()) : 1;
      default: return fail("Usage: omp-pickers.ts <modelpreset|ssh|plugins|marketplace|skills|dirs> [options]");
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
