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
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { FZF_BASE_ARGS, canUseInteractiveFzf, formatFzfHeader, getFzfPaneWidth, getFzfPreviewWindow, runFzf, shQuote } from "./fzf.ts";
import { splitModelSpec } from "./models.ts";
import { loadModelPresets as loadSharedModelPresets, type ModelPresetEntry } from "./model-presets.ts";
import { getAgentDir, readSessionSummary, resolveConfigPath } from "./session.ts";
export type { ModelPresetEntry } from "./model-presets.ts";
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

export function loadModelPresets(cwd: string, agentDir = getAgentDir()) {
  return loadSharedModelPresets(cwd, agentDir);
}

function modelRoles(value: unknown): Record<string, string | null> {
  return Object.fromEntries(
    Object.entries(record(value) ?? {}).filter((pair): pair is [string, string | null] =>
      pair[1] === null || (typeof pair[1] === "string" && pair[1].trim().length > 0),
    ),
  );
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
    ...Object.entries(entry.modelRoles).map(([role, model]) => [role, model ?? "unset"] as [string, string]),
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
  presets: Record<string, { modelRoles: Record<string, string | null>; defaultThinkingLevel?: string }>,
): string[] | null {
  const names = Object.keys(presets);
  if (names.length === 0) return null;
  const out: string[] = ["modelPresets:"];
  for (const name of names) {
    const p = presets[name];
    out.push(`  ${yamlScalar(name)}:`);
    const roleEntries = Object.entries(p.modelRoles);
    out.push(roleEntries.length ? "    modelRoles:" : "    modelRoles: {}");
    for (const [role, model] of roleEntries) {
      out.push(`      ${yamlScalar(role)}: ${model === null ? "null" : yamlScalar(model.trim())}`);
    }
    if (p.defaultThinkingLevel) {
      out.push(`    defaultThinkingLevel: ${yamlScalar(p.defaultThinkingLevel)}`);
    }
  }
  return out;
}

function readGlobalPresetsMap(
  agentDir: string,
): Record<string, { modelRoles: Record<string, string | null>; defaultThinkingLevel?: string }> {
  const globalCfg = readConfig(agentDir);
  const out: Record<string, { modelRoles: Record<string, string | null>; defaultThinkingLevel?: string }> = {};
  for (const [name, raw] of Object.entries(record(globalCfg.modelPresets) ?? {})) {
    const preset = record(raw);
    if (!record(preset?.modelRoles)) continue;
    const roles = modelRoles(preset?.modelRoles);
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
  const selected = loaded.presets.find((preset) => preset.name === loaded.selectedPreset);
  const roles: Record<string, string | null> = { ...selected?.modelRoles, ...loaded.currentRoles };
  let thinking = loaded.currentThinking;

  if (opts.overrideModel?.trim()) {
    const split = splitModelSpec(opts.overrideModel.trim());
    if (split.model) roles.default = split.model;
    if (split.thinking) thinking = split.thinking;
  }
  if (Object.keys(roles).length === 0) {
    throw new Error("No model roles configured to save. Set a model first with ':config-model' or ':model'.");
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
  if (hasGlobal && !hasProject && readConfig(agentDir).modelPreset === name) {
    const raw = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    writeFileSync(configPath, replaceTopLevelYamlBlock(raw, "modelPreset", null), "utf8");
  }
  return { path: configPath, deleted: hasGlobal, shadowedByProject: hasProject };
}

export function applyModelPresetToConfig(
  preset: ModelPresetEntry,
  opts: { cwd?: string; agentDir?: string; legacy?: boolean } = {},
): { path: string } {
  const cwd = opts.cwd ?? process.cwd();
  const agentDir = opts.agentDir ?? getAgentDir();
  if (opts.legacy) {
    const configPath = resolveConfigPath("global", cwd, agentDir);
    let raw = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    const roleLines = ["modelRoles:"];
    for (const [role, model] of Object.entries(preset.modelRoles)) {
      roleLines.push(`  ${yamlScalar(role)}: ${model === null ? "null" : yamlScalar(model.trim())}`);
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
  const projectSelected = Object.hasOwn(readConfig(join(cwd, ".omp")), "modelPreset");
  const scope = projectSelected ? "project" : preset.scope;
  const configPath = resolveConfigPath(scope, cwd, agentDir);
  const raw = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const updated = replaceTopLevelYamlBlock(raw, "modelPreset", [`modelPreset: ${yamlScalar(preset.name)}`]);
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, updated, "utf8");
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

interface DiscoveryOptions {
  agentDir?: string;
  home?: string;
}

function discoveryPaths(cwd: string, opts: DiscoveryOptions) {
  const home = opts.home ?? homedir();
  const agentDir = opts.agentDir ?? (opts.home ? join(home, ".omp", "agent") : getAgentDir());
  const roots: { path: string; scope: "project" | "user" }[] = [
    ...[".omp", ".claude", ".agents"].map((dir) => ({ path: resolve(cwd, dir), scope: "project" as const })),
    ...[agentDir, join(home, ".claude"), join(home, ".agents")]
      .map((path) => ({ path: resolve(path), scope: "user" as const })),
  ];
  return { agentDir, roots };
}

function children(path: string): string[] {
  try {
    return readdirSync(path).sort().map((name) => join(path, name));
  } catch {
    return [];
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function readDocument(path: string): { metadata: Dict; body: string } {
  let body: string;
  try {
    body = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return { metadata: {}, body: "" };
  }
  const frontmatter = body.match(/^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)(?:\r?\n|$)/);
  if (!frontmatter) return { metadata: {}, body };
  body = body.slice(frontmatter[0].length);
  try {
    return { metadata: record(Bun.YAML.parse(frontmatter[1])) ?? {}, body };
  } catch {
    return { metadata: {}, body };
  }
}

function fileSnippet(path: string | undefined, lines: number): string {
  if (!path || !isFile(path)) return "";
  return readDocument(path).body.trim().split(/\r?\n/).slice(0, lines)
    .map((line) => display(line).slice(0, 240)).join("\n");
}

export function discoverLocalSkills(cwd: string, opts: DiscoveryOptions = {}): SkillEntry[] {
  const entries: SkillEntry[] = [];
  const seen = new Set<string>();
  for (const root of discoveryPaths(cwd, opts).roots) {
    for (const child of children(join(root.path, "skills"))) {
      for (const dir of [child, ...children(child)]) {
        const path = join(dir, "SKILL.md");
        if (!isFile(path)) continue;
        const canonical = canonicalPath(path);
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        const { metadata } = readDocument(path);
        const name = text(metadata.name) ?? basename(dir);
        entries.push({
          id: name, name, spec: name, scope: root.scope, source: `local:${root.scope}`,
          path, description: text(metadata.description),
        });
      }
    }
  }
  return entries;
}

function mergeSkills(entries: SkillEntry[]): SkillEntry[] {
  const merged: SkillEntry[] = [];
  const names = new Map<string, number>();
  const paths = new Map<string, number>();
  const score = (entry: SkillEntry) => Object.values(entry).filter(Boolean).length
    + (entry.spec.startsWith("@") ? 2 : 0);
  for (const entry of entries) {
    const path = entry.path ? canonicalPath(entry.path) : undefined;
    const index = (path ? paths.get(path) : undefined) ?? names.get(entry.name);
    if (index === undefined) {
      names.set(entry.name, merged.length);
      if (path) paths.set(path, merged.length);
      merged.push(entry);
    } else {
      const previous = merged[index];
      const [preferred, fallback] = score(entry) > score(previous) ? [entry, previous] : [previous, entry];
      merged[index] = { ...fallback, ...Object.fromEntries(Object.entries(preferred).filter(([, value]) => value !== undefined)) };
      names.set(entry.name, index);
      if (path) paths.set(path, index);
    }
  }
  return merged;
}

function optionalOmpJson(args: string[], cwd: string): string {
  const result = spawnSync("omp", [...args, "--json"], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 ? result.stdout : "[]";
}

export type ExtensionKind = "extension" | "plugin" | "skill" | "mcp" | "command" | "rule" | "hook" | "tool" | "context";

export interface ExtensionItem {
  id: string;
  kind: ExtensionKind;
  name: string;
  scope: "project" | "user";
  state: "active" | "disabled";
  description?: string;
  path?: string;
  trigger?: string;
  detail?: string;
}

const EXTENSION_KINDS: ExtensionKind[] = ["extension", "plugin", "mcp", "skill", "command", "rule", "hook", "tool", "context"];

export function loadDisabledExtensions(cwd: string, opts: DiscoveryOptions = {}): Set<string> {
  const { agentDir } = discoveryPaths(cwd, opts);
  const disabled = new Set<string>();
  const global = readConfig(agentDir);
  const project = readConfig(join(cwd, ".omp"));
  for (const config of [global, project]) {
    const list = config.disabledExtensions;
    if (Array.isArray(list)) {
      for (const key of list) if (typeof key === "string") disabled.add(key);
    }
  }
  if (Array.isArray(project.enabledExtensions)) {
    for (const key of project.enabledExtensions) if (typeof key === "string") disabled.delete(key);
  }
  return disabled;
}

export function discoverExtensions(
  cwd: string,
  opts: DiscoveryOptions & { includeCli?: boolean } = {},
): ExtensionItem[] {
  const { agentDir, roots } = discoveryPaths(cwd, opts);
  const disabled = loadDisabledExtensions(cwd, opts);
  const items: ExtensionItem[] = [];
  const seen = new Set<string>();
  function add(item: Omit<ExtensionItem, "id" | "state">, keys: string[], inactive = false): void {
    const identity = `${item.kind}:${item.path ? canonicalPath(item.path) : item.scope}:${item.name}`;
    if (seen.has(identity)) return;
    seen.add(identity);
    items.push({ ...item, id: identity, state: inactive || keys.some((key) => disabled.has(key)) ? "disabled" : "active" });
  }
  for (const root of roots) {
    for (const kind of ["extension", "command", "rule", "hook", "tool"] as const) {
      for (const candidate of children(join(root.path, `${kind}s`))) {
        let path = candidate;
        let name = basename(candidate, extname(candidate));
        if (kind === "extension" && !isFile(candidate)) {
          path = ["index.ts", "index.js"].map((file) => join(candidate, file)).find(isFile) ?? "";
          name = basename(candidate);
        } else if (kind === "extension" || kind === "tool") {
          if (!/\.(ts|js|mjs)$/.test(candidate)) continue;
        } else if (kind === "command") {
          if (!candidate.endsWith(".md")) continue;
        } else if (kind === "rule" && !/\.(md|mdc|txt)$/.test(candidate)) continue;
        if (!path || !isFile(path)) continue;
        const document = kind === "command" || kind === "rule" ? readDocument(path) : undefined;
        const description = document
          ? text(document.metadata.description, document.body.match(/^\s*#+\s+(.+)$/m)?.[1]) : undefined;
        const key = kind === "command" ? "slash-command" : kind;
        add({ kind, name, scope: root.scope, path, description, trigger: kind === "command" ? `/${name}` : undefined },
          kind === "extension" ? [`extension-module:${name}`, `extension:${name}`] : [`${key}:${name}`]);
      }
    }
  }
  const localSkills = discoverLocalSkills(cwd, opts);
  const skills = opts.includeCli === false ? mergeSkills(localSkills)
    : mergeSkills([...parseSkillListJson(optionalOmpJson(["skill", "list"], cwd)), ...localSkills]);
  for (const skill of skills) {
    add({ kind: "skill", name: skill.name, scope: skill.scope === "project" ? "project" : "user",
      description: skill.description, path: skill.path, trigger: `/skill:${skill.name}`, detail: skill.source },
    [`skill:${skill.name}`]);
  }
  if (opts.includeCli !== false) {
    for (const plugin of parsePluginListJson(optionalOmpJson(["plugin", "list"], cwd))) {
      add({ kind: "plugin", name: plugin.name, scope: plugin.scope === "project" ? "project" : "user",
        description: plugin.description, path: plugin.path, detail: plugin.features.join(", ") || undefined },
      [`plugin:${plugin.name}`], plugin.enabled === false);
    }
  }
  const mcpFiles: { path: string; scope: "project" | "user" }[] = [
    { path: resolve(cwd, ".omp/mcp.json"), scope: "project" },
    { path: resolve(cwd, ".mcp.json"), scope: "project" },
    { path: resolve(agentDir, "mcp.json"), scope: "user" },
  ];
  for (const { path, scope } of mcpFiles) {
    let config: Dict | undefined;
    try {
      config = record(parseJson(readFileSync(path, "utf8")));
    } catch {
      continue;
    }
    for (const [name, value] of Object.entries(record(config?.mcpServers) ?? {})) {
      const server = record(value);
      if (!server) continue;
      const transport = server.command ? "stdio"
        : text(server.type, server.transport) === "sse" || /(?:^|\/)sse(?:[/?#]|$)/i.test(text(server.url) ?? "") ? "sse" : "http";
      add({ kind: "mcp", name, scope, path, trigger: transport, description: text(server.description),
        detail: text(server.command, server.url) }, [`mcp:${name}`],
      server.enabled === false || (Array.isArray(config?.disabledServers) && config.disabledServers.includes(name)));
    }
  }
  const contextFiles: { path: string; scope: "project" | "user" }[] = [
    ...["AGENTS.md", "CLAUDE.md", ".omp/AGENTS.md"].map((file) => ({ path: resolve(cwd, file), scope: "project" as const })),
    { path: resolve(agentDir, "AGENTS.md"), scope: "user" },
  ];
  for (const { path, scope } of contextFiles) {
    if (!isFile(path)) continue;
    const name = basename(path);
    add({ kind: "context", name, scope, path }, [`context-file:${scope}:${name}`]);
  }
  return items.sort((a, b) => EXTENSION_KINDS.indexOf(a.kind) - EXTENSION_KINDS.indexOf(b.kind)
    || Number(a.state === "disabled") - Number(b.state === "disabled")
    || Number(a.scope === "user") - Number(b.scope === "user") || a.name.localeCompare(b.name)
    || a.id.localeCompare(b.id));
}

export function formatExtensionRow(item: ExtensionItem, kindWidth: number, nameWidth: number, useColor = true): string {
  return `${paint(item.kind.padEnd(kindWidth), CYAN, useColor)}  ${paint(display(item.name).padEnd(nameWidth), BOLD, useColor)}  `
    + `${paint(item.state.padEnd(8), item.state === "active" ? GREEN : DIM, useColor)}  ${item.scope.padEnd(7)}`
    + (item.trigger || item.description ? `  ${paint(display([item.trigger, item.description].filter(Boolean).join(" · ")), DIM, useColor)}` : "");
}

export function formatExtensionPreview(item: ExtensionItem, useColor = true): string {
  const details = detailPreview(item.name, [
    ["Kind", item.kind], ["State", item.state], ["Scope", item.scope], ["Trigger", item.trigger],
    ["Description", item.description], ["Path", item.path], ["Detail", item.detail],
  ], useColor);
  const snippet = fileSnippet(item.path, 40);
  return details + (snippet ? `\n\n${snippet}` : "");
}

function extensionCounts(items: ExtensionItem[]): string {
  const active = items.filter((item) => item.state === "active").length;
  const counts = EXTENSION_KINDS.map((kind) => {
    const count = items.filter((item) => item.kind === kind).length;
    return count ? `${count} ${kind}` : "";
  }).filter(Boolean).join(", ");
  return `${active} active · ${items.length - active} disabled${counts ? ` (${counts})` : ""}`;
}

export function formatExtensionsSummary(items: ExtensionItem[], useColor = true): string {
  const nameWidth = items.reduce((max, item) => Math.max(max, display(item.name).length), 4);
  const kindWidth = items.reduce((max, item) => Math.max(max, item.kind.length), 4);
  const groups = EXTENSION_KINDS.map((kind) => items.filter((item) => item.kind === kind)
    .map((item) => formatExtensionRow(item, kindWidth, nameWidth, useColor)).join("\n")).filter(Boolean);
  return [paint(extensionCounts(items), BOLD, useColor), "", groups.join("\n\n") || "No extensions found.", "",
    "Tip: use :info (or :session info) for shell session details; :tui /status to toggle extensions."].join("\n");
}

export function formatSkillRow(entry: SkillEntry, nameWidth: number, useColor = true): string {
  return row(entry.name, nameWidth, [entry.version, entry.scope, entry.description].filter(Boolean).join(" · "), useColor);
}

function formatSkillDetails(entry: SkillEntry, useColor: boolean, bodyLines: number): string {
  const document = entry.path && basename(entry.path) === "SKILL.md" ? readDocument(entry.path) : undefined;
  const details = detailPreview(entry.name, [
    ["Spec", entry.spec], ["Version", entry.version], ["Scope", entry.scope],
    ["Source", entry.source], ["Path", entry.path], ["Description", entry.description ?? text(document?.metadata.description)],
  ], useColor);
  const snippet = document?.body.trim().split(/\r?\n/).slice(0, bodyLines)
    .map((line) => display(line).slice(0, 240)).join("\n");
  return details + (snippet ? `\n\n${snippet}` : "");
}

export function formatSkillPreview(entry: SkillEntry, useColor = true): string {
  return formatSkillDetails(entry, useColor, 20);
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

function ompJson(args: string[], cwd?: string): string | number {
  const result = spawnSync("omp", [...args, "--json"], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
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

function askOptional(prompt: string): string | undefined {
  let fd: number;
  try {
    fd = openSync("/dev/tty", "r+");
  } catch {
    fail("No controlling terminal available.");
    return;
  }
  let settings: string | undefined;
  try {
    const saved = spawnSync("stty", ["-g"], { stdio: [fd, "pipe", "ignore"], encoding: "utf8" });
    if (saved.status !== 0) return;
    settings = saved.stdout.trim();
    if (spawnSync("stty", ["-icanon", "-echo", "-isig", "min", "1", "time", "0"], { stdio: [fd, "ignore", "ignore"] }).status !== 0) return;
    writeSync(fd, prompt);
    const buffer = Buffer.allocUnsafe(1);
    const bytes: number[] = [];
    while (readSync(fd, buffer, 0, 1, null)) {
      const byte = buffer[0];
      if (byte === 3 || byte === 4 || byte === 27) return;
      if (byte === 10 || byte === 13) return Buffer.from(bytes).toString("utf8").trim();
      if (byte === 8 || byte === 127) {
        if (bytes.length) {
          while (bytes.length && (bytes[bytes.length - 1] & 0xc0) === 0x80) bytes.pop();
          bytes.pop();
          writeSync(fd, "\b \b");
        }
      } else if (byte >= 32) {
        bytes.push(byte);
        writeSync(fd, buffer);
      }
    }
  } finally {
    if (settings) spawnSync("stty", [settings], { stdio: [fd, "ignore", "ignore"] });
    writeSync(fd, "\n");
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

function supportsNamedModelPreset(version: string | undefined): boolean {
  const match = version?.match(/(?:^|[^0-9])(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?/);
  if (!match) return false;
  const [, major, minor, patch] = match.map(Number);
  return major! > 19 || (major === 19 && (minor! > 6 || (minor === 6 && patch! >= 1)));
}

function installedOmpVersion(): string | undefined {
  const result = spawnSync("omp", ["--version"], { encoding: "utf8", timeout: 3000 });
  if (result.error || result.status !== 0) return undefined;
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
}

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
    const legacy = !supportsNamedModelPreset(installedOmpVersion());
    const { path } = applyModelPresetToConfig(preset, { cwd, legacy });
    const { currentRoles, currentThinking } = legacy
      ? { currentRoles: preset.modelRoles, currentThinking: preset.defaultThinkingLevel }
      : loadModelPresets(cwd);
    const defModel = typeof currentRoles.default === "string" ? currentRoles.default : undefined;
    const nextSpec =
      defModel && currentThinking && !defModel.includes(":")
        ? `${defModel}:${currentThinking}`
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
    const latest = loadModelPresets(cwd).presets.find((p) => p.name === match.name);
    if (!latest) return fail(`Model preset no longer exists: ${match.name}`);
    return doSwitch(latest);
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
    const latest = loadModelPresets(cwd).presets.find((entry) =>
      entry.name === choice.entry!.name && entry.scope === choice.entry!.scope);
    if (!latest) continue;
    return doSwitch(latest);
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

function searchSkills(query?: string, cwd?: string): number {
  const term = query || ask("Search the skill registry (empty to cancel): ");
  if (!term) return 0;
  const raw = ompJson(["skill", "search", term], cwd);
  if (typeof raw === "number") return raw;
  const entries = parseSkillListJson(raw);
  if (!entries.length) {
    console.log(`No skills found for ${display(JSON.stringify(term))}.`);
    return 0;
  }
  const nameWidth = width(entries, (entry) => entry.name);
  const choice = pick(entries, (entry) => formatSkillRow(entry, nameWidth, USE_COLOR), {
    prompt: "skill search> ", header: "Enter: install  ·  Ctrl-I: info  ·  Esc: cancel",
    expect: "ctrl-i", preview: "skill-preview", cwd,
  });
  if (!choice?.entry) return 0;
  return run("omp", ["skill", choice.action === "ctrl-i" || choice.action === "tab" ? "info" : "install", choice.entry.spec], cwd);
}

function skills({ args, cwd, stateFile }: LocalOptions): number {
  const op = args[0];
  const runSkill = (...args: string[]) => run("omp", ["skill", ...args], cwd);
  if (op === "search") {
    const terms = args.slice(1);
    // Explicit native flags (including --json) must not be consumed as a picker query.
    return hasPicker() && !terms.some((arg) => arg.startsWith("-"))
      ? searchSkills(terms.join(" "), cwd) : runSkill(...args);
  }
  if ((op && op !== "installed") || args.length > 1 || !hasPicker()) {
    return runSkill(...(!op || op === "installed" ? ["list", ...args.slice(1)] : args));
  }
  const entries = mergeSkills([
    ...parseSkillListJson(optionalOmpJson(["skill", "list"], cwd)), ...discoverLocalSkills(cwd),
  ]);
  const nameWidth = width(entries, (entry) => entry.name);
  const header = "Enter: run /skill:<name>  ·  Ctrl-I: info  ·  Ctrl-U: update  ·  Ctrl-X: uninstall  ·  Ctrl-F: search registry  ·  Esc: cancel";
  const choice = pick(entries, (entry) => formatSkillRow(entry, nameWidth, USE_COLOR), {
    prompt: "skills> ", header: entries.length ? header : `No skills found. Press Ctrl-F to search registry.\n${header}`,
    expect: "ctrl-i,ctrl-u,ctrl-x,ctrl-f", preview: "skill-preview", cwd,
  });
  if (choice?.action === "ctrl-f") return searchSkills(undefined, cwd);
  if (!choice?.entry) return 0;
  const { entry, action } = choice;
  if (action === "") {
    const args = askOptional(`Args for /skill:${display(entry.name)} (optional, Enter to run): `);
    if (args === undefined) return 0;
    const skillPrompt = `/skill:${entry.name}${args ? ` ${args}` : ""}`;
    if (stateFile) writeFileSync(stateFile, `OMP_ZSH_SKILL_RUN=${shellQuote(skillPrompt)}\n`);
    else console.log(skillPrompt);
    return 0;
  }
  const packageId = entry.spec.match(/^@[^/]+\/[^/@]+/)?.[0];
  if (entry.path && (entry.source?.startsWith("local:") || (entry.source && !packageId))) {
    if (action !== "ctrl-i" && action !== "tab") return fail(`${display(entry.name)} is a local skill; manage it at ${display(entry.path)}.`);
    console.log(formatSkillDetails(entry, USE_COLOR && Boolean(process.stdout.isTTY), 40));
    return 0;
  }
  const id = packageId ?? entry.id;
  const scopeFlag = entry.scope === "global" || entry.scope === "user" ? ["--global"] : [];
  if (action === "ctrl-u") return runSkill("update", id, ...scopeFlag);
  if (action === "ctrl-x") {
    return confirm(`Uninstall skill ${display(id)}?`) ? runSkill("uninstall", id, ...scopeFlag) : 0;
  }
  return runSkill("info", entry.spec);
}

function extensions({ args, cwd, stateFile }: LocalOptions): number {
  const list = args[0] === "list" || args[0] === "ls";
  const terms = list ? args.slice(1) : args;
  const query = terms.map((term) => {
    const lower = term.toLowerCase();
    return EXTENSION_KINDS.find((kind) => lower === `${kind}s`) ?? term;
  }).join(" ");
  const items = discoverExtensions(cwd);
  if (list || !hasPicker()) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const filtered = items.filter((item) => {
      const haystack = [item.kind, item.name, item.scope, item.state, item.description, item.trigger, item.path]
        .filter(Boolean).join(" ").toLowerCase();
      return words.every((word) => EXTENSION_KINDS.includes(word as ExtensionKind)
        ? item.kind === word : haystack.includes(word));
    });
    console.log(formatExtensionsSummary(filtered, USE_COLOR && Boolean(process.stdout.isTTY)));
    return 0;
  }
  const nameWidth = width(items, (item) => item.name);
  const kindWidth = width(items, (item) => item.kind);
  const choice = pick(items, (item) => formatExtensionRow(item, kindWidth, nameWidth, USE_COLOR), {
    prompt: "status> ",
    header: `${extensionCounts(items)}  |  Enter: view  ·  Ctrl-E: $EDITOR  ·  Esc: close  (toggle in :tui /status)`,
    expect: "ctrl-e", preview: "extension-preview", query, cwd,
  });
  if (choice?.action === "ctrl-e") {
    if (choice.entry?.path && stateFile) writeFileSync(stateFile, `OMP_ZSH_EXT_EDIT=${shellQuote(choice.entry.path)}\n`);
    return 0;
  }
  if (choice?.entry && choice.action === "") console.log(formatExtensionPreview(choice.entry, USE_COLOR && Boolean(process.stdout.isTTY)));
  return 0;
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
    unique.add(parent);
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

function isExplicitPathQuery(rawQuery: string): boolean {
  const q = rawQuery.trim();
  return (
    q === "~" ||
    q.startsWith("~/") ||
    q.startsWith("/") ||
    q === ".." ||
    q.startsWith("../") ||
    q.startsWith("./")
  );
}

export function resolveDirectoryPickerOutput(
  stdout: string,
  entries: ReadonlyArray<DirEntry>,
  cwd: string,
  home = homedir(),
): { kind: "custom" | "picked" | "none"; path?: string } {
  const outLines = stdout.split("\n");
  const query = (outLines[0] ?? "").trim();
  const key = (outLines[1] ?? "").trim();
  const pickedLine = (outLines[2] ?? "").trim();
  if (key === "ctrl-p") {
    return { kind: "custom" };
  }
  if (query && isExplicitPathQuery(query)) {
    const resolvedQuery = resolveUserPath(query, cwd, home);
    try {
      if (existsSync(resolvedQuery) && statSync(resolvedQuery).isDirectory()) {
        return { kind: "picked", path: resolvedQuery };
      }
    } catch {
      // fall through to picked entry or raw query
    }
  }
  const rawIdx = pickedLine.split("\t", 1)[0];
  if (rawIdx && /^\d+$/.test(rawIdx)) {
    const entry = entries[Number(rawIdx)];
    if (entry) return { kind: "picked", path: entry.path };
  }
  return query ? { kind: "picked", path: query } : { kind: "none" };
}

function dirPreviewAdd(dataFile: string, rawIdx: string, rawQuery: string, cwd: string): number {
  const data = parseJson(readFileSync(dataFile, "utf8"));
  const entries = Array.isArray(data) ? (data as DirEntry[]) : [];
  let target: string | undefined;
  const trimmedQuery = rawQuery?.trim() ?? "";
  if (trimmedQuery && isExplicitPathQuery(trimmedQuery)) {
    target = resolveUserPath(trimmedQuery, cwd);
  }
  if (!target && rawIdx && /^\d+$/.test(rawIdx)) {
    target = entries[Number(rawIdx)]?.path;
  }
  if (!target && trimmedQuery) {
    target = resolveUserPath(trimmedQuery, cwd);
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

interface PickDirectoryOptions {
  excludePaths?: string[];
  prompt: string;
  actionLabel: string;
  customPrompt: string;
}

function pickDirectoryPath(cwd: string, opts: PickDirectoryOptions): string | undefined {
  const exclude = new Set(opts.excludePaths ?? []);
  const candidates = findCandidateDirs(cwd).filter((d) => !exclude.has(d));
  const entries: DirEntry[] = candidates.map((path) => ({ path }));
  const dir = mkdtempSync(join(tmpdir(), "omp-zsh-pick-dir-"));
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
        `--prompt=${opts.prompt}`,
        `--header=${formatFzfHeader(
          "Type any path (e.g. ~/other/repo, ../sibling) or pick below",
          [
            ["Enter", opts.actionLabel],
            ["^P", "custom path"],
            ["Esc", "cancel"],
          ],
          { maxWidth: getFzfPaneWidth(52) },
        )}`,
        `--preview=${previewCmd}`,
        `--preview-window=${getFzfPreviewWindow(52)}`,
      ],
      { cwd },
    );
    if (res.code !== 0 && res.code !== 1) return undefined;
    const resolved = resolveDirectoryPickerOutput(res.stdout, entries, cwd);
    if (resolved.kind === "custom") {
      const typed = ask(opts.customPrompt);
      return typed || undefined;
    }
    return resolved.path;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function pickAddDirPath(cwd: string, existingPaths: string[]): string | undefined {
  return pickDirectoryPath(cwd, {
    excludePaths: existingPaths,
    prompt: "add-dir> ",
    actionLabel: "add",
    customPrompt: "Directory path to add (empty to cancel): ",
  });
}

function moveDir({ cwd, sessionFile, stateFile }: LocalOptions): number {
  if (!stateFile) return fail("move-dir requires --state-file <path>.");
  if (!hasPicker()) return fail("Usage: :move <directory>");
  const sessionCwd = sessionFile ? readSessionSummary(sessionFile)?.cwd : undefined;
  const exclude = sessionCwd ? [resolve(sessionCwd)] : [];
  const picked = pickDirectoryPath(cwd, {
    excludePaths: exclude,
    prompt: "move to> ",
    actionLabel: "move",
    customPrompt: "Directory path to move to (empty to cancel): ",
  });
  if (!picked) {
    writeFileSync(stateFile, "");
    return 0;
  }
  const absPath = resolveUserPath(picked.trim(), resolve(cwd), homedir());
  writeFileSync(stateFile, `OMP_ZSH_MOVE_TARGET=${shellQuote(absPath)}\n`);
  return 0;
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
            `--preview-window=${getFzfPreviewWindow(52)}`,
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
      case "skills": return skills(parseLocalArgs(args));
      case "extensions": return extensions(parseLocalArgs(args));
      case "dirs": return dirs(parseLocalArgs(args));
      case "move-dir": return moveDir(parseLocalArgs(args));
      case "preset-preview": return printPreview(args, (entry: ModelPresetEntry) => entry.name, formatPresetPreview);
      case "ssh-preview": return printPreview(args, (entry: SshHostEntry) => `${entry.scope}:${entry.name}`, formatSshHostPreview);
      case "plugin-preview": return printPreview(args, (entry: PluginEntry) => entry.id, formatPluginPreview);
      case "skill-preview": return printPreview(args, (entry: SkillEntry) => entry.id, formatSkillPreview);
      case "extension-preview": return printPreview(args, (entry: ExtensionItem) => entry.id, formatExtensionPreview);
      case "dir-preview": return preview(args, (entry: DirEntry) => entry.path, (entry) => run("ls", ["-la", "--", entry.path]));
      case "dir-list-live": return args[0] ? dirListLive(args[0]) : 1;
      case "dir-header-live": return args[0] ? dirHeaderLive(args[0]) : 1;
      case "dir-remove-live": return args[0] && args[1] !== undefined ? dirRemoveLive(args[0], args[1]) : 1;
      case "dir-preview-live": return args[0] && args[1] !== undefined ? dirPreviewLive(args[0], args[1]) : 1;
      case "dir-preview-add": return args[0] ? dirPreviewAdd(args[0], args[1] ?? "", args[2] ?? "", args[3] ?? process.cwd()) : 1;
      default: return fail("Usage: omp-pickers.ts <modelpreset|ssh|plugins|marketplace|skills|extensions|dirs|move-dir> [options]");
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
