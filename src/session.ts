import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
