import { getPreviewWidth } from "./fzf.ts";
import { StreamingMarkdownRenderer } from "./markdown.ts";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { splitModelSpec } from "./models.ts";
import { loadModelPresets } from "./model-presets.ts";
import type { TuiExitState } from "./term-context-ext.ts";

export interface SessionState {
  sessionId?: string;
  sessionFile?: string;
  model?: string;
  predictionPending?: boolean;
}

export function getAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
}

export function findSessionFile(
  sessionIdOrPrefix: string,
  agentDir: string = getAgentDir(),
): string | null {
  const needle = sessionIdOrPrefix.trim();
  if (!needle) return null;

  // Allow direct path
  if (needle.endsWith(".jsonl") && existsSync(needle)) {
    return needle;
  }

  const sessionsRoot = join(agentDir, "sessions");
  if (!existsSync(sessionsRoot)) return null;

  let bestPath: string | null = null;
  let bestMtime = -1;

  for (const dirEntry of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!dirEntry.isDirectory()) continue;
    const subDir = join(sessionsRoot, dirEntry.name);
    let files: string[];
    try {
      files = readdirSync(subDir);
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".jsonl") || file.startsWith(".")) continue;
      const idx = file.lastIndexOf("_");
      if (idx === -1) continue;
      const idPart = file.slice(idx + 1, -".jsonl".length);
      if (idPart === needle || idPart.startsWith(needle)) {
        const fullPath = join(subDir, file);
        try {
          const mtime = statSync(fullPath).mtimeMs;
          if (mtime > bestMtime) {
            bestMtime = mtime;
            bestPath = fullPath;
          }
        } catch {
          // ignore unreadable entry
        }
      }
    }
  }

  return bestPath;
}

export function extractSessionIdFromFile(sessionFile: string): string | null {
  try {
    const content = readFileSync(sessionFile, "utf8");
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.type === "session" && typeof obj.id === "string") {
          return obj.id;
        }
      } catch {
        // skip malformed line
      }
    }
  } catch {
    // ignore read failure
  }
  const base = sessionFile.slice(sessionFile.lastIndexOf("/") + 1);
  const idx = base.lastIndexOf("_");
  if (idx !== -1 && base.endsWith(".jsonl")) {
    return base.slice(idx + 1, -".jsonl".length);
  }
  return null;
}

export function readSessionModel(sessionFile: string): string | null {
  if (!existsSync(sessionFile)) return null;
  let content: string;
  try {
    content = readFileSync(sessionFile, "utf8");
  } catch {
    return null;
  }

  let model: string | null = null;
  let thinkingLevel: string | null = null;
  let assistantModel: string | null = null;

  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (obj.type === "model_change" && typeof obj.model === "string" && obj.model) {
      model = obj.model;
    } else if (obj.type === "thinking_level_change") {
      thinkingLevel =
        typeof obj.thinkingLevel === "string" && obj.thinkingLevel.length > 0
          ? obj.thinkingLevel
          : null;
    } else if (obj.type === "message" && obj.message && typeof obj.message === "object") {
      const msg = obj.message as Record<string, unknown>;
      if (msg.role === "assistant" && typeof msg.model === "string" && msg.model) {
        assistantModel =
          typeof msg.provider === "string" && msg.provider
            ? `${msg.provider}/${msg.model}`
            : msg.model;
      }
    }
  }

  const resolved = model || assistantModel;
  if (!resolved) return null;
  if (thinkingLevel && !resolved.includes(":")) {
    return `${resolved}:${thinkingLevel}`;
  }
  return resolved;
}

export function resolveConfigPath(
  scope: "global" | "project",
  cwd: string = process.cwd(),
  agentDir: string = getAgentDir(),
): string {
  const dir = scope === "project" ? join(cwd, ".omp") : agentDir;
  const yml = join(dir, "config.yml");
  const yaml = join(dir, "config.yaml");
  if (!existsSync(yml) && existsSync(yaml)) {
    return yaml;
  }
  return yml;
}

export function readConfigModelRoleFromFile(configPath: string, role: string): string | null {
  const cleanRole = role.trim();
  if (!cleanRole || !existsSync(configPath)) return null;
  let content: string;
  try {
    content = readFileSync(configPath, "utf8");
  } catch {
    return null;
  }
  const roleRe = new RegExp(`^\\s+${cleanRole.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s*(.+?)\\s*$`);
  let inModelRoles = false;
  for (const rawLine of content.split(/\r?\n/)) {
    if (/^modelRoles:\s*(?:#.*)?$/.test(rawLine)) {
      inModelRoles = true;
      continue;
    }
    if (inModelRoles && /^\S/.test(rawLine)) {
      inModelRoles = false;
    }
    if (inModelRoles) {
      const m = rawLine.match(roleRe);
      if (m) {
        const cleaned = m[1]
          .replace(/\s+#.*$/, "")
          .replace(/^["']|["']$/g, "")
          .trim();
        if (cleaned) return cleaned;
      }
    }
  }
  return null;
}

export function readConfigModelRole(
  role: string,
  cwd: string = process.cwd(),
  agentDir: string = getAgentDir(),
): string | null {
  return loadModelPresets(cwd, agentDir).currentRoles[role.trim()] ?? null;
}

export function readConfigDefaultModelFromFile(configPath: string): string | null {
  return readConfigModelRoleFromFile(configPath, "default");
}

export function readConfigDefaultModel(
  cwd: string = process.cwd(),
  agentDir: string = getAgentDir(),
): string | null {
  return readConfigModelRole("default", cwd, agentDir);
}

function formatYamlScalar(value: string): string {
  const needsQuotes =
    value.length === 0 ||
    /^\s|\s$/.test(value) ||
    /^[-?:,[\]{}#&*!|>'"%@`]/.test(value) ||
    /:\s|\s#|\n|\r/.test(value) ||
    /^(true|false|null|~)$/i.test(value);
  if (!needsQuotes) return value;
  return JSON.stringify(value);
}

export interface UpdateConfigDefaultResult {
  path: string;
  previous: string | null;
  value: string | null;
  changed: boolean;
}

/**
 * Surgically sets or removes `modelRoles.default` in a YAML config file while
 * preserving comments, formatting, and sibling keys (e.g. `smol`, `tiny`, `plan`).
 */
export function updateConfigDefaultModel(
  configPath: string,
  modelSpec: string | null,
): UpdateConfigDefaultResult {
  const previous = readConfigDefaultModelFromFile(configPath);
  const exists = existsSync(configPath);

  if (modelSpec === null) {
    if (!exists) {
      return { path: configPath, previous: null, value: null, changed: false };
    }
    const raw = readFileSync(configPath, "utf8");
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const hadTrailingNewline = raw.endsWith("\n");
    const lines = raw.split(/\r?\n/);
    if (hadTrailingNewline && lines[lines.length - 1] === "") lines.pop();

    let rolesIdx = -1;
    let blockEnd = lines.length;
    for (let i = 0; i < lines.length; i++) {
      if (/^modelRoles:\s*(?:#.*)?$/.test(lines[i])) {
        rolesIdx = i;
        blockEnd = lines.length;
        for (let j = i + 1; j < lines.length; j++) {
          if (/^\S/.test(lines[j])) {
            blockEnd = j;
            break;
          }
        }
        break;
      }
    }

    if (rolesIdx === -1) {
      return { path: configPath, previous, value: null, changed: false };
    }

    let removed = false;
    const keptChildLines: string[] = [];
    for (let j = rolesIdx + 1; j < blockEnd; j++) {
      if (/^\s+default\s*:/.test(lines[j])) {
        removed = true;
        continue;
      }
      keptChildLines.push(lines[j]);
    }

    if (!removed) {
      return { path: configPath, previous, value: null, changed: false };
    }

    const hasOtherRoles = keptChildLines.some((l) => /^\s+[A-Za-z0-9_.-]+\s*:/.test(l));
    const nextLines = hasOtherRoles
      ? [...lines.slice(0, rolesIdx + 1), ...keptChildLines, ...lines.slice(blockEnd)]
      : [...lines.slice(0, rolesIdx), ...keptChildLines.filter((l) => l.trim().startsWith("#")), ...lines.slice(blockEnd)];

    const out = nextLines.length > 0 ? `${nextLines.join(eol)}${eol}` : "";
    writeFileSync(configPath, out, "utf8");
    return { path: configPath, previous, value: null, changed: true };
  }

  const formatted = formatYamlScalar(modelSpec);
  if (!exists) {
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, `modelRoles:\n  default: ${formatted}\n`, "utf8");
    return { path: configPath, previous: null, value: modelSpec, changed: true };
  }

  const raw = readFileSync(configPath, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingNewline = raw.endsWith("\n");
  const lines = raw.split(/\r?\n/);
  if (hadTrailingNewline && lines[lines.length - 1] === "") lines.pop();

  let rolesIdx = -1;
  let inlineEmptyRoles = false;
  let blockEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (/^modelRoles:\s*\{\s*\}\s*(?:#.*)?$/.test(lines[i])) {
      rolesIdx = i;
      inlineEmptyRoles = true;
      blockEnd = i + 1;
      break;
    }
    if (/^modelRoles:\s*(?:#.*)?$/.test(lines[i])) {
      rolesIdx = i;
      blockEnd = lines.length;
      for (let j = i + 1; j < lines.length; j++) {
        if (/^\S/.test(lines[j])) {
          blockEnd = j;
          break;
        }
      }
      break;
    }
  }

  if (rolesIdx === -1) {
    const nextLines = [...lines];
    while (nextLines.length > 0 && nextLines[nextLines.length - 1].trim() === "") {
      nextLines.pop();
    }
    nextLines.push("modelRoles:", `  default: ${formatted}`);
    writeFileSync(configPath, `${nextLines.join(eol)}${eol}`, "utf8");
    return { path: configPath, previous, value: modelSpec, changed: previous !== modelSpec };
  }

  if (inlineEmptyRoles) {
    lines[rolesIdx] = "modelRoles:";
    lines.splice(rolesIdx + 1, 0, `  default: ${formatted}`);
    writeFileSync(configPath, `${lines.join(eol)}${eol}`, "utf8");
    return { path: configPath, previous, value: modelSpec, changed: previous !== modelSpec };
  }

  let defaultIdx = -1;
  let childIndent = "  ";
  for (let j = rolesIdx + 1; j < blockEnd; j++) {
    const mIndent = lines[j].match(/^(\s+)[A-Za-z0-9_.-]+\s*:/);
    if (mIndent) {
      childIndent = mIndent[1];
    }
    if (/^\s+default\s*:/.test(lines[j])) {
      defaultIdx = j;
      break;
    }
  }

  if (defaultIdx !== -1) {
    lines[defaultIdx] = `${childIndent}default: ${formatted}`;
  } else {
    lines.splice(rolesIdx + 1, 0, `${childIndent}default: ${formatted}`);
  }

  writeFileSync(configPath, `${lines.join(eol)}${eol}`, "utf8");
  return { path: configPath, previous, value: modelSpec, changed: previous !== modelSpec };
}

function shQuote(val: string): string {
  return `'${val.replace(/'/g, "'\\''")}'`;
}

export function writeStateFile(stateFile: string, state: SessionState): void {
  const lines: string[] = [];
  if (state.sessionId) {
    lines.push(`OMP_ZSH_SESSION_ID=${shQuote(state.sessionId)}`);
  }
  if (state.sessionFile) {
    lines.push(`OMP_ZSH_SESSION_FILE=${shQuote(state.sessionFile)}`);
  }
  if (state.model) {
    lines.push(`OMP_ZSH_MODEL=${shQuote(state.model)}`);
  }
  if (state.predictionPending) lines.push("_OMP_ZSH_PREDICT_WATCH=1");
  writeFileSync(stateFile, lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
}

export type ParentSessionKind = "fork" | "rewind";

export interface SessionSummary {
  id: string;
  shortId: string;
  file: string;
  cwd: string;
  title: string;
  model: string | null;
  mtimeMs: number;
  turnCount: number;
  pinned?: boolean;
  parentSessionId?: string;
  parentSessionKind?: ParentSessionKind;
  origin?: string;
}

export interface SessionHeaderInfo {
  id: string;
  file: string;
  cwd: string;
  timestamp?: string;
  mtimeMs: number;
  parentSessionId?: string;
  parentSessionKind?: ParentSessionKind;
  origin?: string;
  cacheKeySessionId?: string;
  branchOf?: string;
  firstEntryId?: string;
  firstMessageId?: string;
}
/**
 * Normalizes `parentSession` from an omp session JSONL header.
 * - Explicit `forkTrigger` (`"rewind" | "edit" | "retry"`) resolves to `"rewind"`;
 *   other triggers (`"fork"`, `"btw"`, etc.) resolve to `"fork"`.
 * - Legacy fallback: `.jsonl` path -> `"rewind"`, bare UUID -> `"fork"`.
 */
export function normalizeParentSessionId(
  raw: unknown,
  forkTrigger?: unknown,
): { id: string; kind: ParentSessionKind } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const trigger = typeof forkTrigger === "string" ? forkTrigger.trim() : "";
  const explicitKind: ParentSessionKind | undefined =
    trigger === "rewind" || trigger === "edit" || trigger === "retry"
      ? "rewind"
      : trigger
        ? "fork"
        : undefined;
  const looksLikePath =
    trimmed.endsWith(".jsonl") || trimmed.includes("/") || trimmed.includes("\\");
  if (looksLikePath) {
    const normalized = trimmed.replace(/\\/g, "/");
    const base = normalized.slice(normalized.lastIndexOf("/") + 1);
    const stem = base.endsWith(".jsonl") ? base.slice(0, -".jsonl".length) : base;
    const underscoreIdx = stem.lastIndexOf("_");
    const extracted = underscoreIdx !== -1 ? stem.slice(underscoreIdx + 1) : stem;
    return extracted ? { id: extracted, kind: explicitKind ?? "rewind" } : null;
  }
  return { id: trimmed, kind: explicitKind ?? "fork" };
}

function readHeadChunkFast(filePath: string, maxBytes = 16384): string {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const chunkSize = 4096;
    let acc = "";
    const buf = Buffer.allocUnsafe(chunkSize);
    for (let total = 0; total < maxBytes; total += chunkSize) {
      const bytes = readSync(fd, buf, 0, chunkSize, total);
      if (bytes <= 0) break;
      acc += buf.toString("utf8", 0, bytes);
      if (bytes < chunkSize) break;
      // Once we have seen both `"type":"session"` and at least one `"type":"message"`, stop early
      if (acc.includes('"type":"session"') && acc.includes('"type":"message"')) {
        const lastNl = acc.lastIndexOf("\n");
        if (lastNl !== -1) break;
      }
    }
    return acc;
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function readSessionHeader(
  sessionFile: string,
  mtimeMs?: number,
): SessionHeaderInfo | null {
  if (!existsSync(sessionFile)) return null;
  let resolvedMtime = mtimeMs ?? 0;
  if (mtimeMs === undefined) {
    try {
      resolvedMtime = statSync(sessionFile).mtimeMs;
    } catch {
      return null;
    }
  }
  // Scan early lines (omp v19 writes `{"type":"title",...}` on line 1 and `{"type":"session",...}` on line 2)
  const head = readHeadChunkFast(sessionFile, 32768);
  let id: string | null = null;
  let cwd = "";
  let timestamp: string | undefined;
  let parentSessionId: string | undefined;
  let parentSessionKind: ParentSessionKind | undefined;
  let origin: string | undefined;
  let cacheKeySessionId: string | undefined;
  let branchOf: string | undefined;
  let firstEntryId: string | undefined;
  let firstMessageId: string | undefined;
  let sawSession = false;

  const lines = head.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // Last line in fixed chunk may be truncated mid-JSON; stop scanning
      continue;
    }
    const type = typeof obj.type === "string" ? obj.type : "";
    if (type === "session" && !sawSession) {
      sawSession = true;
      if (typeof obj.id === "string" && obj.id) id = obj.id;
      if (typeof obj.cwd === "string") cwd = obj.cwd;
      if (typeof obj.timestamp === "string" && obj.timestamp) timestamp = obj.timestamp;
      if (typeof obj.origin === "string" && obj.origin) origin = obj.origin;
      const parent = normalizeParentSessionId(obj.parentSession, obj.forkTrigger);
      if (parent) {
        parentSessionId = parent.id;
        parentSessionKind = parent.kind;
      }
      if (parent?.kind === "rewind" && typeof obj.branchOf === "string" && obj.branchOf !== id) {
        branchOf = obj.branchOf || undefined;
      }
      const cacheParent = normalizeParentSessionId(obj.providerPromptCacheKey);
      if (cacheParent && cacheParent.id !== id) {
        cacheKeySessionId = cacheParent.id;
      }
      continue;
    }
    if (
      type &&
      type !== "title" &&
      type !== "title_change" &&
      type !== "label" &&
      typeof obj.id === "string" &&
      obj.id
    ) {
      if (!firstEntryId) firstEntryId = obj.id;
      if (type === "message" && !firstMessageId) {
        firstMessageId = obj.id;
      }
    }
    if (sawSession && firstMessageId) break;
  }

  if (!id) {
    const base = basename(sessionFile);
    const idx = base.lastIndexOf("_");
    if (idx !== -1 && base.endsWith(".jsonl")) {
      id = base.slice(idx + 1, -".jsonl".length);
    }
  }
  if (!id) return null;

  return {
    id,
    file: sessionFile,
    cwd,
    ...(timestamp ? { timestamp } : {}),
    mtimeMs: resolvedMtime,
    ...(parentSessionId ? { parentSessionId, parentSessionKind } : {}),
    ...(origin ? { origin } : {}),
    ...(cacheKeySessionId ? { cacheKeySessionId } : {}),
    ...(branchOf ? { branchOf } : {}),
    ...(firstEntryId ? { firstEntryId } : {}),
    ...(firstMessageId ? { firstMessageId } : {}),
  };
}

export function discoverSessionFamily(
  activeSessionId: string,
  opts: { activeSessionFile?: string; agentDir?: string } = {},
): SessionHeaderInfo[] {
  const agentDir = opts.agentDir ?? getAgentDir();
  const sessionsRoot = join(agentDir, "sessions");
  const byId = new Map<string, SessionHeaderInfo>();

  const addHeader = (hdr: SessionHeaderInfo | null): void => {
    if (!hdr) return;
    const existing = byId.get(hdr.id);
    if (!existing || hdr.mtimeMs >= existing.mtimeMs) {
      byId.set(hdr.id, hdr);
    }
  };

  if (opts.activeSessionFile && existsSync(opts.activeSessionFile)) {
    addHeader(readSessionHeader(opts.activeSessionFile));
  }

  if (existsSync(sessionsRoot)) {
    for (const dirEntry of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!dirEntry.isDirectory()) continue;
      const subDir = join(sessionsRoot, dirEntry.name);
      let entries: ReturnType<typeof readdirSync>;
      try {
        entries = readdirSync(subDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = entry.name;
        if (!name.endsWith(".jsonl") || name.startsWith(".")) continue;
        const fullPath = join(subDir, name);
        try {
          const st = statSync(fullPath);
          addHeader(readSessionHeader(fullPath, st.mtimeMs));
        } catch {
          // skip unreadable file
        }
      }
    }
  }

  // Resolve active ID (exact or prefix)
  let seedId = byId.has(activeSessionId) ? activeSessionId : "";
  if (!seedId) {
    for (const id of byId.keys()) {
      if (id.startsWith(activeSessionId)) {
        seedId = id;
        break;
      }
    }
  }
  if (!seedId) return [];

  // Build undirected adjacency across:
  // 1. Explicit `parentSessionId` links
  // 2. Shared `cacheKeySessionId` (providerPromptCacheKey from fork)
  // 3. Shared `firstMessageId` (or `firstEntryId`) — stitches `aa -> (deleted bb) -> cc`!
  const neighbors = new Map<string, Set<string>>();
  const link = (a: string, b: string): void => {
    if (!a || !b || a === b) return;
    if (!byId.has(a) || !byId.has(b)) return;
    let sa = neighbors.get(a);
    if (!sa) {
      sa = new Set<string>();
      neighbors.set(a, sa);
    }
    sa.add(b);
    let sb = neighbors.get(b);
    if (!sb) {
      sb = new Set<string>();
      neighbors.set(b, sb);
    }
    sb.add(a);
  };

  const bySharedRootKey = new Map<string, string[]>();
  const registerSharedKey = (key: string | undefined, sessId: string): void => {
    if (!key) return;
    const list = bySharedRootKey.get(key) ?? [];
    list.push(sessId);
    bySharedRootKey.set(key, list);
  };

  for (const hdr of byId.values()) {
    if (hdr.parentSessionId) {
      link(hdr.id, hdr.parentSessionId);
      // Two orphaned children of the same deleted parent still belong to the same family
      registerSharedKey(`parent:${hdr.parentSessionId}`, hdr.id);
    }
    if (hdr.branchOf) link(hdr.id, hdr.branchOf);
    if (hdr.cacheKeySessionId) {
      link(hdr.id, hdr.cacheKeySessionId);
      registerSharedKey(`cache:${hdr.cacheKeySessionId}`, hdr.id);
    }
    if (hdr.firstMessageId) {
      registerSharedKey(`msg:${hdr.firstMessageId}`, hdr.id);
    } else if (hdr.firstEntryId) {
      registerSharedKey(`entry:${hdr.firstEntryId}`, hdr.id);
    }
  }

  for (const group of bySharedRootKey.values()) {
    if (group.length < 2) continue;
    const anchor = group[0]!;
    for (let i = 1; i < group.length; i++) {
      link(anchor, group[i]!);
    }
  }

  // Collect full connected component via BFS
  const visited = new Set<string>();
  const queue: string[] = [seedId];
  visited.add(seedId);
  while (queue.length > 0) {
    const curId = queue.shift()!;
    for (const nextId of neighbors.get(curId) ?? []) {
      if (!visited.has(nextId)) {
        visited.add(nextId);
        queue.push(nextId);
      }
    }
  }
  const family = [...visited].map((id) => byId.get(id)!).filter(Boolean);
  // Stable chronological order (creation timestamp if available, else mtime ascending)
  family.sort((a, b) => {
    const ta = a.timestamp ? Date.parse(a.timestamp) : a.mtimeMs;
    const tb = b.timestamp ? Date.parse(b.timestamp) : b.mtimeMs;
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
    return a.id.localeCompare(b.id);
  });
  return family;
}
function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string") {
        parts.push(rec.text);
      }
    }
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

export function readSessionSummary(sessionFile: string, mtimeMs?: number): SessionSummary | null {
  if (!existsSync(sessionFile)) return null;
  let content: string;
  let resolvedMtime = mtimeMs ?? 0;
  try {
    if (mtimeMs === undefined) {
      resolvedMtime = statSync(sessionFile).mtimeMs;
    }
    content = readFileSync(sessionFile, "utf8");
  } catch {
    return null;
  }

  let id: string | null = null;
  let cwd = "";
  let title = "";
  let firstUserPrompt = "";
  let model: string | null = null;
  let thinkingLevel: string | null = null;
  let assistantModel: string | null = null;
  let turnCount = 0;
  let parentSessionId: string | undefined;
  let parentSessionKind: ParentSessionKind | undefined;
  let origin: string | undefined;
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const type = obj.type;
    if ((type === "title" || type === "title_change") && typeof obj.title === "string" && obj.title.trim()) {
      title = obj.title.trim();
    } else if (type === "session") {
      if (typeof obj.id === "string" && obj.id) id = obj.id;
      if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
      if (typeof obj.origin === "string" && obj.origin) origin = obj.origin;
      const parent = normalizeParentSessionId(obj.parentSession, obj.forkTrigger);
      if (parent) {
        parentSessionId = parent.id;
        parentSessionKind = parent.kind;
      }
    } else if (type === "model_change" && typeof obj.model === "string" && obj.model) {
      model = obj.model;
    } else if (type === "thinking_level_change") {
      thinkingLevel =
        typeof obj.thinkingLevel === "string" && obj.thinkingLevel.length > 0
          ? obj.thinkingLevel
          : null;
    } else if (type === "message" && obj.message && typeof obj.message === "object") {
      const msg = obj.message as Record<string, unknown>;
      if (msg.role === "user") {
        turnCount++;
        if (!firstUserPrompt) {
          const txt = extractMessageText(msg.content);
          if (txt) firstUserPrompt = txt;
        }
      } else if (msg.role === "assistant" && typeof msg.model === "string" && msg.model) {
        assistantModel =
          typeof msg.provider === "string" && msg.provider
            ? `${msg.provider}/${msg.model}`
            : msg.model;
      }
    }
  }

  if (!id) {
    id = extractSessionIdFromFile(sessionFile);
  }
  if (!id) return null;

  const baseModel = model || assistantModel;
  const resolvedModel =
    baseModel && thinkingLevel && !baseModel.includes(":")
      ? `${baseModel}:${thinkingLevel}`
      : baseModel;

  const cleanTitle = (title || firstUserPrompt || "(empty session)").replace(/\s+/g, " ").trim();
  return {
    id,
    shortId: id.slice(0, 8),
    file: sessionFile,
    cwd,
    title: cleanTitle,
    model: resolvedModel,
    mtimeMs: resolvedMtime,
    turnCount,
    ...(parentSessionId ? { parentSessionId, parentSessionKind } : {}),
    ...(origin ? { origin } : {}),
  };
}

export interface ListSessionsOptions {
  agentDir?: string;
  cwd?: string;
  query?: string;
  limit?: number;
}

export function listSessions(opts: ListSessionsOptions = {}): SessionSummary[] {
  const agentDir = opts.agentDir ?? getAgentDir();
  const sessionsRoot = join(agentDir, "sessions");
  if (!existsSync(sessionsRoot)) return [];

  const candidates: Array<{ file: string; mtimeMs: number }> = [];

  for (const dirEntry of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!dirEntry.isDirectory()) continue;
    const subDir = join(sessionsRoot, dirEntry.name);
    let entries: ReturnType<typeof readdirSync>;
    try {
      entries = readdirSync(subDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (!name.endsWith(".jsonl") || name.startsWith(".")) continue;
      if (name.lastIndexOf("_") === -1) continue;
      const fullPath = join(subDir, name);
      try {
        const st = statSync(fullPath);
        candidates.push({ file: fullPath, mtimeMs: st.mtimeMs });
      } catch {
        // skip unreadable file
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const tokens = (opts.query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const targetCwd = opts.cwd ? opts.cwd.replace(/\/+$/, "") : "";
  const pinnedIds = loadPinnedSessionIds(agentDir);
  const results: SessionSummary[] = [];

  for (const cand of candidates) {
    const summary = readSessionSummary(cand.file, cand.mtimeMs);
    if (!summary) continue;
    if (summary.origin === "chrome") continue;
    if (pinnedIds.has(summary.id)) summary.pinned = true;

    if (targetCwd) {
      const sessCwd = summary.cwd.replace(/\/+$/, "");
      if (sessCwd !== targetCwd) continue;
    }

    if (tokens.length > 0) {
      const hay =
        `${summary.id} ${summary.title} ${summary.cwd} ${summary.model ?? ""}`.toLowerCase();
      if (!tokens.every((t) => hay.includes(t))) continue;
    }

    results.push(summary);
  }

  const ordered =
    pinnedIds.size > 0
      ? [...results.filter((s) => s.pinned), ...results.filter((s) => !s.pinned)]
      : results;

  return opts.limit && ordered.length > opts.limit ? ordered.slice(0, opts.limit) : ordered;
}

export function formatRelativeTime(mtimeMs: number, nowMs: number = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - mtimeMs) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  const diffMo = Math.floor(diffDay / 30);
  if (diffMo < 12) return `${diffMo}mo`;
  return `${Math.floor(diffDay / 365)}y`;
}

export function shortenPath(p: string, home: string = homedir()): string {
  if (!p) return "-";
  if (p === home) return "~";
  if (p.startsWith(`${home}/`)) return `~${p.slice(home.length)}`;
  return p;
}

export function truncateText(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(1, max - 1))}…`;
}

export function formatSessionDisplay(
  s: SessionSummary,
  activeSessionId?: string,
  useColor = true,
): string {
  const RESET = "\x1b[0m";
  const BOLD = "\x1b[1m";
  const DIM = "\x1b[2;38;5;245m";
  const CYAN = "\x1b[36m";
  const GREEN = "\x1b[32m";
  const MAGENTA = "\x1b[35m";

  const YELLOW = "\x1b[33m";
  const isActive = Boolean(activeSessionId && s.id === activeSessionId);
  const badge = isActive
    ? useColor
      ? `${GREEN}●${RESET}`
      : "*"
    : s.pinned
      ? useColor
        ? `${YELLOW}★${RESET}`
        : "★"
      : " ";
  const age = formatRelativeTime(s.mtimeMs).padStart(4);
  const cwdShort = truncateText(shortenPath(s.cwd), 24).padEnd(24);
  const title = truncateText(s.title, 44).padEnd(44);
  const modelShort = s.model ? truncateText(s.model, 32) : "default";

  if (!useColor) {
    return `${badge} ${age}  ${s.shortId}  ${cwdShort}  ${title}  ${modelShort}`;
  }
  return `${badge} ${DIM}${age}${RESET}  ${isActive ? BOLD + GREEN : CYAN}${s.shortId}${RESET}  ${DIM}${cwdShort}${RESET}  ${isActive ? BOLD : ""}${title}${RESET}  ${MAGENTA}${modelShort}${RESET}`;
}

export function renderSessionPreview(
  sessionFile: string,
  maxMessages = 8,
  width = getPreviewWidth(),
): string {
  const summary = readSessionSummary(sessionFile);
  if (!summary) return "Unable to read session.";

  const RESET = "\x1b[0m";
  const BOLD = "\x1b[1m";
  const DIM = "\x1b[2;38;5;245m";
  const CYAN = "\x1b[36m";
  const GREEN = "\x1b[32m";
  const MAGENTA = "\x1b[35m";

  const lines: string[] = [];
  lines.push(`${BOLD}${summary.title}${RESET}`);
  lines.push(
    `${DIM}id:${RESET} ${CYAN}${summary.id}${RESET}   ${DIM}updated:${RESET} ${new Date(summary.mtimeMs).toLocaleString()}`,
  );
  lines.push(
    `${DIM}cwd:${RESET} ${shortenPath(summary.cwd)}   ${DIM}model:${RESET} ${MAGENTA}${summary.model ?? "default"}${RESET}   ${DIM}turns:${RESET} ${summary.turnCount}`,
  );
  lines.push(`${DIM}${"─".repeat(Math.max(24, width))}${RESET}`);

  const messages: Array<{ role: "user" | "assistant"; text: string }> = [];
  try {
    const raw = readFileSync(sessionFile, "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj.type === "message" && obj.message && typeof obj.message === "object") {
          const role = obj.message.role;
          if (role === "user" || role === "assistant") {
            const text = extractRichText(obj.message.content);
            if (text) messages.push({ role, text });
          }
        }
      } catch {
        // skip malformed
      }
    }
  } catch {
    // ignore
  }

  const recent = messages.slice(-maxMessages);
  if (recent.length === 0) {
    lines.push(`${DIM}(no messages yet)${RESET}`);
  } else {
    if (messages.length > recent.length) {
      lines.push(`${DIM}… ${messages.length - recent.length} earlier messages …${RESET}`);
    }
    const md = new StreamingMarkdownRenderer({ isTTY: true, width, osc8: false });
    for (const m of recent) {
      const tag =
        m.role === "user" ? `${BOLD}${GREEN}You:${RESET}` : `${BOLD}${CYAN}omp:${RESET}`;
      const rendered = (md.push(`${m.text}\n`) + md.flush()).trimEnd();
      const bodyLines = rendered ? rendered.split("\n") : [m.text];
      if (bodyLines.length === 1 && Bun.stringWidth(bodyLines[0]!) + 5 <= width) {
        lines.push(`${tag} ${bodyLines[0]}`);
      } else {
        lines.push(tag);
        lines.push(...bodyLines);
      }
    }
  }

  return lines.join("\n") + "\n";
}

export type LeaseStatus = "free" | "held" | "unknown";
export type LeaseChecker = (sessionId: string) => LeaseStatus;

export function checkSessionLeases(sessionIds: string[]): Map<string, LeaseStatus> {
  const result = new Map<string, LeaseStatus>();
  const uniqueIds = Array.from(new Set(sessionIds.map((s) => s.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return result;
  try {
    const res = spawnSync("omp", ["session", "lease", "--json", "--", ...uniqueIds], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (res.status !== 0 || typeof res.stdout !== "string" || !res.stdout.trim()) {
      for (const id of uniqueIds) result.set(id, "unknown");
      return result;
    }
    const parsed = JSON.parse(res.stdout) as { held?: unknown; unknown?: unknown };
    const held = new Set(Array.isArray(parsed.held) ? parsed.held.map(String) : []);
    const unknown = new Set(Array.isArray(parsed.unknown) ? parsed.unknown.map(String) : []);
    for (const id of uniqueIds) {
      if (held.has(id)) result.set(id, "held");
      else if (unknown.has(id)) result.set(id, "unknown");
      else result.set(id, "free");
    }
    return result;
  } catch {
    for (const id of uniqueIds) result.set(id, "unknown");
    return result;
  }
}

export function checkSessionLease(sessionId: string): LeaseStatus {
  const id = sessionId.trim();
  if (!id) return "free";
  return checkSessionLeases([id]).get(id) ?? "unknown";
}

export interface SessionRelatedPaths {
  jsonl: string;
  artifactsDir: string;
  lockFile: string;
}

export function getSessionRelatedPaths(sessionFile: string): SessionRelatedPaths {
  const artifactsDir = sessionFile.endsWith(".jsonl")
    ? sessionFile.slice(0, -".jsonl".length)
    : "";
  const lockFile = join(dirname(sessionFile), `.${basename(sessionFile)}.lock.os`);
  return { jsonl: sessionFile, artifactsDir, lockFile };
}

export interface DeleteSessionOptions {
  force?: boolean;
  leaseChecker?: LeaseChecker;
  cacheDir?: string;
}

export interface DeleteSessionResult {
  deleted: boolean;
  reason?: "not_found" | "held" | "invalid_path" | "error";
  id: string;
  file: string;
  removedPaths: string[];
  error?: string;
}

export function deleteSessionFiles(
  sessionFile: string,
  opts: DeleteSessionOptions = {},
): DeleteSessionResult {
  const id = extractSessionIdFromFile(sessionFile) || "";
  if (!sessionFile || !sessionFile.endsWith(".jsonl")) {
    return {
      deleted: false,
      reason: "invalid_path",
      id,
      file: sessionFile,
      removedPaths: [],
      error: "Not a valid .jsonl session file.",
    };
  }
  if (!existsSync(sessionFile)) {
    return {
      deleted: false,
      reason: "not_found",
      id,
      file: sessionFile,
      removedPaths: [],
      error: "Session file does not exist.",
    };
  }

  const { jsonl, artifactsDir, lockFile } = getSessionRelatedPaths(sessionFile);
  const home = homedir();
  if (!artifactsDir || artifactsDir === "/" || artifactsDir === home) {
    return {
      deleted: false,
      reason: "invalid_path",
      id,
      file: sessionFile,
      removedPaths: [],
      error: "Refusing to remove unsafe session artifact path.",
    };
  }

  if (!opts.force && id) {
    const lease = (opts.leaseChecker ?? checkSessionLease)(id);
    if (lease === "held") {
      return {
        deleted: false,
        reason: "held",
        id,
        file: sessionFile,
        removedPaths: [],
        error: `Session ${id.slice(0, 8)} is currently open in a running omp process.`,
      };
    }
  }

  const removedPaths: string[] = [];
  try {
    rmSync(jsonl, { force: true });
    removedPaths.push(jsonl);

    if (existsSync(artifactsDir)) {
      try {
        if (statSync(artifactsDir).isDirectory()) {
          rmSync(artifactsDir, { recursive: true, force: true });
          removedPaths.push(artifactsDir);
        }
      } catch {
        // ignore unreadable artifact dir
      }
    }

    if (existsSync(lockFile)) {
      rmSync(lockFile, { force: true });
      removedPaths.push(lockFile);
    }

    // Clean up matching omp-starship-model cache file if present
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const cacheDir = opts.cacheDir ?? join(process.env.TMPDIR || tmpdir(), `omp-zsh-starship-${uid}`);
    const cacheKey = basename(jsonl).replace(/[^A-Za-z0-9._-]/g, "");
    if (cacheKey) {
      for (const suffix of [".cache", ".cache.sub"]) {
        const cacheFile = join(cacheDir, `${cacheKey}${suffix}`);
        if (existsSync(cacheFile)) {
          rmSync(cacheFile, { force: true });
          removedPaths.push(cacheFile);
        }
      }
    }
  } catch (err) {
    return {
      deleted: false,
      reason: "error",
      id,
      file: sessionFile,
      removedPaths,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  return { deleted: true, id, file: sessionFile, removedPaths };
}

function sanitizeTerminalId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

export function deriveTerminalBreadcrumbIds(
  env: NodeJS.ProcessEnv = process.env,
  ttyPath?: string,
): string[] {
  const ids: string[] = [];
  const add = (candidate: string) => {
    const clean = sanitizeTerminalId(candidate);
    if (clean && !ids.includes(clean)) ids.push(clean);
  };

  if (ttyPath && ttyPath.trim()) {
    const stripped = ttyPath.trim().replace(/^\/dev\//, "");
    add(stripped);
  }
  if (env.ZELLIJ_PANE_ID) {
    const prefix = env.ZELLIJ_SESSION_NAME ? `zellij-${env.ZELLIJ_SESSION_NAME}-` : "zellij-";
    add(`${prefix}${env.ZELLIJ_PANE_ID}`);
  }
  if (env.TMUX_PANE) {
    add(`tmux-${env.TMUX_PANE}`);
    add(`tmux-${env.TMUX_PANE.replace(/^%/, "")}`);
  }
  if (env.CMUX_SURFACE_ID) add(`cmux-${env.CMUX_SURFACE_ID}`);
  if (env.KITTY_WINDOW_ID) add(`kitty-${env.KITTY_WINDOW_ID}`);
  if (env.WEZTERM_PANE) add(`wezterm-${env.WEZTERM_PANE}`);
  if (env.TERM_SESSION_ID) add(`apple-${env.TERM_SESSION_ID}`);
  if (env.WT_SESSION) add(`wt-${env.WT_SESSION}`);

  return ids;
}

export interface TerminalBreadcrumb {
  cwd: string;
  sessionFile: string;
  fresh: boolean;
}

export function readTerminalBreadcrumb(breadcrumbFile: string): TerminalBreadcrumb | null {
  if (!existsSync(breadcrumbFile)) return null;
  try {
    const lines = readFileSync(breadcrumbFile, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length < 2) return null;
    const cwd = lines[0];
    const sessionFile = lines[1];
    const fresh = lines.slice(2).some((l) => l === "fresh");
    return { cwd, sessionFile, fresh };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Session pins (compatible with omp's <agentDir>/session-pins.json)
// ---------------------------------------------------------------------------

export function getSessionPinsPath(agentDir: string = getAgentDir()): string {
  return join(agentDir, "session-pins.json");
}

export function loadPinnedSessionIds(agentDir: string = getAgentDir()): Set<string> {
  const file = getSessionPinsPath(agentDir);
  if (!existsSync(file)) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((x): x is string => typeof x === "string" && x.length > 0));
  } catch {
    return new Set();
  }
}

export function setSessionPinned(
  sessionId: string,
  pinned: boolean,
  agentDir: string = getAgentDir(),
): { pinned: boolean; changed: boolean } {
  const id = sessionId.trim();
  if (!id) return { pinned: false, changed: false };
  mkdirSync(agentDir, { recursive: true });
  const target = getSessionPinsPath(agentDir);
  const ids = loadPinnedSessionIds(agentDir);
  const had = ids.has(id);
  if (pinned) {
    ids.add(id);
  } else {
    ids.delete(id);
  }
  const changed = had !== pinned;
  if (changed) {
    const tmpFile = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmpFile, JSON.stringify([...ids], null, "\t"), {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(tmpFile, target);
    } catch (err) {
      try {
        rmSync(tmpFile, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
  }
  return { pinned, changed };
}

// ---------------------------------------------------------------------------
// In-place context reset (/clear -> reset_boundary JSONL entry)
// ---------------------------------------------------------------------------

export function appendResetBoundary(sessionFile: string): { id: string; parentId: string | null } {
  if (!existsSync(sessionFile)) {
    throw new Error(`Session file not found: ${sessionFile}`);
  }
  const content = readFileSync(sessionFile, "utf8");
  let lastId: string | null = null;
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj.type !== "session" && typeof obj.id === "string" && obj.id) {
        lastId = obj.id;
      }
    } catch {
      // ignore malformed line
    }
  }

  const entryId = randomBytes(4).toString("hex");
  const entry = {
    type: "reset_boundary",
    id: entryId,
    parentId: lastId,
    timestamp: new Date().toISOString(),
  };
  const prefix = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
  appendFileSync(sessionFile, `${prefix}${JSON.stringify(entry)}\n`, "utf8");
  return { id: entryId, parentId: lastId };
}

// ---------------------------------------------------------------------------
// Copy extraction & transcript dump (:copy / :dump)
// ---------------------------------------------------------------------------

export type CopyKind = "text" | "code" | "cmd" | "link" | "local";

export interface CopyItem {
  label: string;
  value: string;
}

function parseSessionEntries(sessionFile: string, includeBeforeReset: boolean): Array<Record<string, unknown>> {
  if (!existsSync(sessionFile)) return [];
  const raw = readFileSync(sessionFile, "utf8");
  const entries: Array<Record<string, unknown>> = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object") entries.push(obj as Record<string, unknown>);
    } catch {
      // skip malformed line
    }
  }
  if (includeBeforeReset) return entries;
  let lastReset = -1;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].type === "reset_boundary") lastReset = i;
  }
  return lastReset >= 0 ? entries.slice(lastReset + 1) : entries;
}

function extractRichText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string") {
        parts.push(rec.text);
      }
    }
  }
  return parts.join("\n").trim();
}

function oneLinePreview(text: string, max = 96): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function extractCopyItems(sessionFile: string, kind: CopyKind = "text"): CopyItem[] {
  const entries = parseSessionEntries(sessionFile, false);
  const items: CopyItem[] = [];
  const seen = new Set<string>();
  const pushUnique = (label: string, value: string) => {
    const clean = value.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    items.push({ label, value: clean });
  };

  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type !== "message" || !e.message || typeof e.message !== "object") continue;
    const msg = e.message as Record<string, unknown>;
    if (msg.role !== "assistant") continue;

    const text = extractRichText(msg.content);

    if (kind === "text") {
      if (text) pushUnique(oneLinePreview(text), text);
    } else if (kind === "code") {
      const blocks: Array<{ lang: string; body: string }> = [];
      const re = /```([^\n`]*)\n([\s\S]*?)```/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        blocks.push({ lang: m[1].trim() || "code", body: m[2].trim() });
      }
      for (let b = blocks.length - 1; b >= 0; b--) {
        pushUnique(`[${blocks[b].lang}] ${oneLinePreview(blocks[b].body)}`, blocks[b].body);
      }
    } else if (kind === "cmd") {
      if (Array.isArray(msg.content)) {
        for (let c = msg.content.length - 1; c >= 0; c--) {
          const block = msg.content[c] as Record<string, unknown> | undefined;
          if (
            block &&
            (block.type === "toolCall" || block.type === "tool_use") &&
            typeof block.name === "string" &&
            block.name.endsWith("bash")
          ) {
            const args = (block.arguments ?? block.input) as Record<string, unknown> | undefined;
            if (args && typeof args.command === "string") {
              pushUnique(`[bash] ${oneLinePreview(args.command)}`, args.command);
            }
          }
        }
      }
      const re = /```(?:sh|bash|zsh|shell)\n([\s\S]*?)```/gi;
      const blocks: string[] = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        blocks.push(m[1].trim());
      }
      for (let b = blocks.length - 1; b >= 0; b--) {
        pushUnique(`[sh] ${oneLinePreview(blocks[b])}`, blocks[b]);
      }
    } else if (kind === "link") {
      const re = /https?:\/\/[^\s<>()[\]"'`]+/g;
      const matches = text.match(re) ?? [];
      for (let m = matches.length - 1; m >= 0; m--) {
        const cleaned = matches[m].replace(/[.,;:!?]+$/, "");
        pushUnique(cleaned, cleaned);
      }
    } else if (kind === "local") {
      const re = /local:\/\/[^\s<>()[\]"'`]+/g;
      const matches = text.match(re) ?? [];
      for (let m = matches.length - 1; m >= 0; m--) {
        const cleaned = matches[m].replace(/[.,;:!?]+$/, "");
        pushUnique(cleaned, cleaned);
      }
    }
  }

  if (kind === "local" && sessionFile.endsWith(".jsonl")) {
    const artDir = sessionFile.slice(0, -".jsonl".length);
    if (existsSync(artDir)) {
      try {
        for (const entry of readdirSync(artDir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          const full = join(artDir, entry.name);
          pushUnique(`local://${entry.name} (${full})`, full);
        }
      } catch {
        // ignore unreadable artifact dir
      }
    }
  }

  return items;
}

export function copyToClipboard(text: string): { ok: boolean; tool?: string; error?: string } {
  const isWsl =
    Boolean(process.env.WSL_DISTRO_NAME) ||
    (existsSync("/proc/version") &&
      readFileSync("/proc/version", "utf8").toLowerCase().includes("microsoft"));

  const candidates: Array<{ cmd: string; args: string[] }> = [];
  if (process.platform === "darwin") {
    candidates.push({ cmd: "pbcopy", args: [] });
  }
  if (isWsl) {
    candidates.push({ cmd: "clip.exe", args: [] });
  }
  candidates.push(
    { cmd: "wl-copy", args: [] },
    { cmd: "xclip", args: ["-selection", "clipboard"] },
    { cmd: "xsel", args: ["--clipboard", "--input"] },
  );

  for (const cand of candidates) {
    if (!Bun.which(cand.cmd)) continue;
    const res = spawnSync(cand.cmd, cand.args, {
      input: text,
      encoding: "utf8",
    });
    if (res.status === 0) {
      return { ok: true, tool: cand.cmd };
    }
  }
  return {
    ok: false,
    error: "No clipboard utility found (tried pbcopy, clip.exe, wl-copy, xclip, xsel).",
  };
}

export function dumpSessionTranscript(sessionFile: string, includeAll = false): string {
  const summary = readSessionSummary(sessionFile);
  const entries = parseSessionEntries(sessionFile, includeAll);
  const lines: string[] = [];

  if (summary) {
    lines.push(`# ${summary.title}`);
    lines.push(`- Session: \`${summary.id}\``);
    if (summary.model) lines.push(`- Model: \`${summary.model}\``);
    if (summary.cwd) lines.push(`- Directory: \`${summary.cwd}\``);
    lines.push("");
  }

  for (const e of entries) {
    if (e.type === "reset_boundary") {
      lines.push("---", "_Context cleared (`/clear`)_", "---", "");
      continue;
    }
    if (e.type === "compaction") {
      lines.push("---", "_Context compacted (`/compact`)_", "---", "");
      continue;
    }
    if (e.type !== "message" || !e.message || typeof e.message !== "object") continue;
    const msg = e.message as Record<string, unknown>;
    const role = typeof msg.role === "string" ? msg.role : "";
    if (role !== "user" && role !== "assistant") continue;
    const text = extractRichText(msg.content);
    if (!text) continue;
    lines.push(role === "user" ? "## User" : "## Assistant", "", text, "");
  }

  return lines.join("\n").trimEnd() + "\n";
}

// ---------------------------------------------------------------------------
// TUI exit reconciliation (shell -> TUI -> model/session change -> shell)
// ---------------------------------------------------------------------------

export interface ReconcileTuiExitOptions {
  exitState: TuiExitState | null;
  activeSessionId: string;
  activeSessionFile: string;
  beforeOverride: string;
  changedBreadcrumbFile?: string;
  changedBreadcrumbFresh?: boolean;
  wasTui: boolean;
  cwd?: string;
  agentDir?: string;
}

export interface ReconcileTuiExitResult {
  action: "inherit" | "inherit_same" | "fresh" | "model_only" | "noop";
  sessionId?: string;
  sessionFile?: string;
  model?: string;
  title?: string;
  setOverride: boolean;
  nextOverride?: string;
}

export function reconcileTuiExitState(opts: ReconcileTuiExitOptions): ReconcileTuiExitResult {
  const {
    exitState,
    activeSessionId,
    activeSessionFile,
    beforeOverride,
    changedBreadcrumbFile,
    changedBreadcrumbFresh,
    wasTui,
    cwd,
    agentDir,
  } = opts;

  // Determine whether a persisted session JSONL exists on disk for the TUI exit
  let persistedFile: string | null = null;
  if (exitState?.sessionFile && existsSync(exitState.sessionFile)) {
    persistedFile = exitState.sessionFile;
  } else if (changedBreadcrumbFile && !changedBreadcrumbFresh && existsSync(changedBreadcrumbFile)) {
    persistedFile = changedBreadcrumbFile;
  } else if (!exitState && !changedBreadcrumbFresh && activeSessionFile && existsSync(activeSessionFile)) {
    persistedFile = activeSessionFile;
  }

  if (persistedFile) {
    const summary = readSessionSummary(persistedFile);
    const id = summary?.id || exitState?.sessionId || extractSessionIdFromFile(persistedFile) || "";
    if (!id) {
      return { action: "noop", setOverride: false };
    }
    const fileModel = summary?.model || readSessionModel(persistedFile) || "";
    const fileParts = splitModelSpec(fileModel);

    const exitModel = exitState?.model || "";
    const exitThinking = exitState?.thinking || "";
    const exitSpec = exitState?.modelSpec || exitModel;

    const baseDiffers = Boolean(exitModel && exitModel !== fileParts.model);
    const thinkingDiffers = Boolean(
      exitState?.modelChanged && exitThinking && exitThinking !== (fileParts.thinking || ""),
    );
    const needsOverride = baseDiffers || thinkingDiffers;

    const action = id === activeSessionId ? "inherit_same" : "inherit";
    const shouldTouchOverride = Boolean(exitState || changedBreadcrumbFile || wasTui || beforeOverride);
    return {
      action,
      sessionId: id,
      sessionFile: persistedFile,
      model: needsOverride ? exitSpec : fileModel || exitSpec,
      title: summary?.title || "",
      setOverride: needsOverride || shouldTouchOverride,
      nextOverride: needsOverride ? exitSpec : "",
    };
  }

  // No persisted session file on disk (fresh lazy TUI session or /new without a turn)
  const hadActive = Boolean(activeSessionId || activeSessionFile);
  const sessionCleared =
    hadActive &&
    Boolean(
      changedBreadcrumbFresh ||
        (exitState?.sessionId && exitState.sessionId !== activeSessionId) ||
        (activeSessionFile && !existsSync(activeSessionFile)),
    );

  const cfgDefault = readConfigDefaultModel(cwd, agentDir) || "";
  const cfgParts = splitModelSpec(cfgDefault);
  const beforeBase = splitModelSpec(beforeOverride || cfgDefault).model;

  const modelChanged = Boolean(
    exitState?.model &&
      (exitState.startCaptured
        ? exitState.modelChanged
        : beforeBase
          ? exitState.model !== beforeBase
          : false),
  );

  if (modelChanged && exitState) {
    const matchesConfigDefault = Boolean(
      cfgParts.model &&
        cfgParts.model === exitState.model &&
        (!cfgParts.thinking || cfgParts.thinking === exitState.thinking) &&
        (!exitState.startCaptured || exitState.thinking === exitState.startThinking),
    );
    const nextOverride = matchesConfigDefault ? "" : exitState.modelSpec || exitState.model;
    if (sessionCleared) {
      return {
        action: "fresh",
        setOverride: true,
        nextOverride,
      };
    }
    return {
      action: "model_only",
      setOverride: true,
      nextOverride,
    };
  }

  if (sessionCleared) {
    return {
      action: "fresh",
      setOverride: true,
      nextOverride: "",
    };
  }

  return { action: "noop", setOverride: false };
}
