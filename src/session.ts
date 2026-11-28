import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

export interface SessionState {
  sessionId?: string;
  sessionFile?: string;
  model?: string;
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

export function readConfigDefaultModel(
  cwd: string = process.cwd(),
  agentDir: string = getAgentDir(),
): string | null {
  const candidates = [join(cwd, ".omp", "config.yml"), join(agentDir, "config.yml")];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    let content: string;
    try {
      content = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    let inModelRoles = false;
    for (const rawLine of content.split("\n")) {
      if (/^modelRoles:\s*$/.test(rawLine)) {
        inModelRoles = true;
        continue;
      }
      if (inModelRoles && /^\S/.test(rawLine)) {
        inModelRoles = false;
      }
      if (inModelRoles) {
        const m = rawLine.match(/^\s+default:\s*(.+?)\s*$/);
        if (m) {
          const cleaned = m[1]
            .replace(/\s+#.*$/, "")
            .replace(/^["']|["']$/g, "")
            .trim();
          if (cleaned) return cleaned;
        }
      }
    }
  }
  return null;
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
  writeFileSync(stateFile, lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
}

export interface SessionSummary {
  id: string;
  shortId: string;
  file: string;
  cwd: string;
  title: string;
  model: string | null;
  mtimeMs: number;
  turnCount: number;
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
  const results: SessionSummary[] = [];

  for (const cand of candidates) {
    const summary = readSessionSummary(cand.file, cand.mtimeMs);
    if (!summary) continue;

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
    if (opts.limit && results.length >= opts.limit) break;
  }

  return results;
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

function truncateText(s: string, max: number): string {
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

  const isActive = Boolean(activeSessionId && s.id === activeSessionId);
  const badge = isActive ? (useColor ? `${GREEN}●${RESET}` : "*") : " ";
  const age = formatRelativeTime(s.mtimeMs).padStart(4);
  const cwdShort = truncateText(shortenPath(s.cwd), 24).padEnd(24);
  const title = truncateText(s.title, 44).padEnd(44);
  const modelShort = s.model ? truncateText(s.model, 32) : "default";

  if (!useColor) {
    return `${badge} ${age}  ${s.shortId}  ${cwdShort}  ${title}  ${modelShort}`;
  }
  return `${badge} ${DIM}${age}${RESET}  ${isActive ? BOLD + GREEN : CYAN}${s.shortId}${RESET}  ${DIM}${cwdShort}${RESET}  ${isActive ? BOLD : ""}${title}${RESET}  ${MAGENTA}${modelShort}${RESET}`;
}

export function renderSessionPreview(sessionFile: string, maxMessages = 8): string {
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
  lines.push(`${DIM}${"─".repeat(72)}${RESET}`);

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
            const text = extractMessageText(obj.message.content);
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
    for (const m of recent) {
      const tag =
        m.role === "user" ? `${BOLD}${GREEN}You:${RESET}` : `${BOLD}${CYAN}omp:${RESET}`;
      lines.push(`${tag} ${truncateText(m.text, 220)}`);
    }
  }

  return lines.join("\n") + "\n";
}

export type LeaseStatus = "free" | "held" | "unknown";
export type LeaseChecker = (sessionId: string) => LeaseStatus;

export function checkSessionLease(sessionId: string): LeaseStatus {
  const id = sessionId.trim();
  if (!id) return "free";
  try {
    const res = spawnSync("omp", ["session", "lease", "--json", "--", id], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (res.status !== 0 || typeof res.stdout !== "string" || !res.stdout.trim()) {
      return "unknown";
    }
    const parsed = JSON.parse(res.stdout) as { held?: unknown; unknown?: unknown };
    const held = Array.isArray(parsed.held) ? parsed.held : [];
    const unknown = Array.isArray(parsed.unknown) ? parsed.unknown : [];
    if (held.includes(id)) return "held";
    if (unknown.includes(id)) return "unknown";
    return "free";
  } catch {
    return "unknown";
  }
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
      const cacheFile = join(cacheDir, `${cacheKey}.cache`);
      if (existsSync(cacheFile)) {
        rmSync(cacheFile, { force: true });
        removedPaths.push(cacheFile);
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
