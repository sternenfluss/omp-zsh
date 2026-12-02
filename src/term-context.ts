import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { relative, resolve } from "node:path";

export const ENV_TERM_SEQS = "_OMP_ZSH_TERM_SEQS";
export const ENV_TERM_COMMANDS = "_OMP_ZSH_TERM_COMMANDS";
export const ENV_TERM_EXIT_CODES = "_OMP_ZSH_TERM_EXIT_CODES";
export const ENV_TERM_CWDS = "_OMP_ZSH_TERM_CWDS";
export const ENV_TERM_ROOTS = "_OMP_ZSH_TERM_ROOTS";
export const ENV_TERM_TIMESTAMPS = "_OMP_ZSH_TERM_TIMESTAMPS";
export const ENV_TERM_CURRENT_CWD = "_OMP_ZSH_TERM_CURRENT_CWD";
export const ENV_TERM_CURRENT_ROOT = "_OMP_ZSH_TERM_CURRENT_ROOT";
export const ENV_TERM_ACK_FILE = "_OMP_ZSH_TERM_ACK_FILE";
export const ENV_TERM_MAX_COMMANDS = "OMP_ZSH_TERM_MAX_COMMANDS";
export const ENV_TERM_TTL_SECONDS = "OMP_ZSH_TERM_TTL_SECONDS";

export const ENV_LIST_SEPARATOR = "\x1f";
export const TERM_CONTEXT_CUSTOM_TYPE = "omp-zsh:shell-context";

export const DEFAULT_MAX_COMMANDS = 5;
export const DEFAULT_TTL_SECONDS = 900; // 15 minutes
const MAX_COMMAND_CHARS = 300;

export interface ShellCommandEntry {
  seq: number;
  command: string;
  exitCode: number;
  cwd: string;
  repoRoot: string;
  timestamp: number;
}

export interface ParsedTerminalContext {
  entries: ShellCommandEntry[];
  maxSeq: number;
}

const SENSITIVE_PATTERNS: RegExp[] = [
  // Inline env or export assignments with secret-looking names
  /(?:^|[\s;(&|])(?:export\s+|typeset\s+(?:-[a-zA-Z]+\s+)*)?[A-Za-z0-9_]*(?:API_KEY|ACCESS_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|AUTH_TOKEN|CREDENTIALS|CLIENT_SECRET|SESSION_SECRET)\s*=/i,
  // HTTP Authorization headers
  /Authorization\s*:\s*(?:Bearer|Basic|Token)\b/i,
  // Credentials embedded in URLs (user:pass@host)
  /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/,
  // CLI auth / secret-manager invocations
  /^\s*(?:gh\s+auth\b|omp\s+(?:auth|login|token)\b|op\s+|pass(?:\s|$)|aws\s+configure\b|docker\s+login\b|npm\s+login\b|bun\s+login\b|ssh-add\b|gpg\s+.*--passphrase|security\s+add-)/i,
  // Common raw API token prefixes
  /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/,
];

// Always excluded regardless of exit code
const ALWAYS_NOISY_PATTERN =
  /^\s*(?::|(?:command\s+)?omp(?:\s|$)|clear(?:\s|$)|reset(?:\s|$)|cls(?:\s|$)|exit(?:\s|$)|logout(?:\s|$)|history(?:\s|$))/;

// Excluded only when they succeeded (exitCode === 0)
const ZERO_EXIT_NOISY_PATTERN =
  /^\s*(?:pwd|ls|ll|la|l|lsd|cd|z|pushd|popd|fg|bg|jobs)(?:\s|$)/;

/**
 * Returns true if a shell command likely contains credentials/secrets or was
 * intentionally prefixed with whitespace (Zsh HIST_IGNORE_SPACE convention).
 */
export function isSensitiveCommand(rawCommand: string): boolean {
  if (!rawCommand) return false;
  if (/^\s/.test(rawCommand)) return true;
  return SENSITIVE_PATTERNS.some((re) => re.test(rawCommand));
}

/**
 * Returns true if a shell command is low-signal navigation/housekeeping or
 * an omp/omp-zsh invocation itself.
 */
export function isNoisyCommand(rawCommand: string, exitCode = 0): boolean {
  const trimmed = rawCommand.trim();
  if (!trimmed) return true;
  if (ALWAYS_NOISY_PATTERN.test(trimmed)) return true;
  if (exitCode === 0 && ZERO_EXIT_NOISY_PATTERN.test(trimmed)) return true;
  return false;
}

export function splitEnvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split(ENV_LIST_SEPARATOR);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function matchesLocationScope(
  entry: ShellCommandEntry,
  currentCwd: string,
  currentRoot: string,
): boolean {
  if (currentRoot) {
    if (entry.repoRoot) {
      return entry.repoRoot === currentRoot;
    }
    return Boolean(currentCwd && entry.cwd === currentCwd);
  }
  if (currentCwd) {
    if (entry.repoRoot) return false;
    return entry.cwd === currentCwd;
  }
  return true;
}

/**
 * Parses `\x1F`-separated shell command metadata exported by `omp-zsh.plugin.zsh`,
 * applying secret scrubbing, noise filtering, TTL expiry, repo-root / cwd scoping,
 * and max-command capping.
 */
export function parseTerminalContextFromEnv(
  env: Record<string, string | undefined> = process.env,
  nowSec: number = Math.floor(Date.now() / 1000),
): ParsedTerminalContext {
  const commands = splitEnvList(env[ENV_TERM_COMMANDS]);
  if (commands.length === 0 || (commands.length === 1 && commands[0] === "")) {
    return { entries: [], maxSeq: 0 };
  }

  const seqs = splitEnvList(env[ENV_TERM_SEQS]);
  const exitCodes = splitEnvList(env[ENV_TERM_EXIT_CODES]);
  const cwds = splitEnvList(env[ENV_TERM_CWDS]);
  const roots = splitEnvList(env[ENV_TERM_ROOTS]);
  const timestamps = splitEnvList(env[ENV_TERM_TIMESTAMPS]);

  const currentCwd = (env[ENV_TERM_CURRENT_CWD] || "").trim();
  const currentRoot = (env[ENV_TERM_CURRENT_ROOT] || "").trim();
  const maxCommands = parsePositiveInt(env[ENV_TERM_MAX_COMMANDS], DEFAULT_MAX_COMMANDS);
  const ttlSeconds = parseNonNegativeInt(env[ENV_TERM_TTL_SECONDS], DEFAULT_TTL_SECONDS);

  let maxSeq = 0;
  const eligible: ShellCommandEntry[] = [];

  for (let i = 0; i < commands.length; i++) {
    const command = commands[i] ?? "";
    const seq = Number.parseInt(seqs[i] ?? "", 10) || i + 1;
    const exitCode = Number.parseInt(exitCodes[i] ?? "0", 10) || 0;
    const cwd = (cwds[i] ?? "").trim();
    const repoRoot = (roots[i] ?? "").trim();
    const timestamp = Number.parseInt(timestamps[i] ?? "0", 10) || 0;

    if (seq > maxSeq) maxSeq = seq;

    if (!command.trim()) continue;
    if (isSensitiveCommand(command)) continue;
    if (isNoisyCommand(command, exitCode)) continue;

    if (ttlSeconds > 0 && timestamp > 0 && nowSec - timestamp > ttlSeconds) {
      continue;
    }

    const entry: ShellCommandEntry = {
      seq,
      command: command.trim(),
      exitCode,
      cwd,
      repoRoot,
      timestamp,
    };

    if (!matchesLocationScope(entry, currentCwd, currentRoot)) {
      continue;
    }

    eligible.push(entry);
  }

  eligible.sort((a, b) => a.seq - b.seq || a.timestamp - b.timestamp);
  const sliced = eligible.length > maxCommands ? eligible.slice(-maxCommands) : eligible;

  return { entries: sliced, maxSeq };
}

function formatAge(timestamp: number, nowSec: number): string {
  if (timestamp <= 0) return "";
  const delta = Math.max(0, nowSec - timestamp);
  if (delta < 60) return `${delta}s ago`;
  if (delta < 3600) return `${Math.floor(delta / 60)}m ago`;
  return `${Math.floor(delta / 3600)}h ago`;
}

function formatCompactCwd(entryCwd: string, currentCwd: string, repoRoot: string): string {
  if (!entryCwd || entryCwd === currentCwd) return "";
  if (currentCwd) {
    const rel = relative(resolve(currentCwd), resolve(entryCwd));
    if (rel && !rel.startsWith("..") && !rel.startsWith("/")) {
      return rel;
    }
  }
  if (repoRoot) {
    const rel = relative(resolve(repoRoot), resolve(entryCwd));
    if (rel === "") return ".";
    if (rel && !rel.startsWith("..") && !rel.startsWith("/")) {
      return rel;
    }
  }
  const home = homedir();
  if (home && entryCwd === home) return "~";
  if (home && entryCwd.startsWith(`${home}/`)) {
    return `~/${entryCwd.slice(home.length + 1)}`;
  }
  return entryCwd;
}

function sanitizeCommandForDisplay(cmd: string): string {
  const oneLine = cmd.replace(/\r?\n+/g, "; ").replace(/\s+/g, " ").trim();
  const clipped =
    oneLine.length > MAX_COMMAND_CHARS
      ? `${oneLine.slice(0, MAX_COMMAND_CHARS - 1)}…`
      : oneLine;
  return clipped.replace(/`/g, "'");
}

/**
 * Formats filtered shell command entries into a compact `<shell_activity>` block
 * suitable for injection as a per-turn custom message.
 */
export function formatTerminalContextXml(
  entries: ShellCommandEntry[],
  currentCwd = "",
  nowSec: number = Math.floor(Date.now() / 1000),
  scrollbackAvailable = false,
): string {
  if (entries.length === 0) return "";

  const header = scrollbackAvailable
    ? "Recent shell commands run by the user in this terminal before this prompt (metadata only; stdout/stderr not captured — call terminal_scrollback to inspect terminal output if needed):"
    : "Recent shell commands run by the user in this terminal before this prompt (metadata only; stdout/stderr not captured):";
  const lines: string[] = [
    "<shell_activity>",
    header,
  ];
  for (const entry of entries) {
    const meta: string[] = [`exit ${entry.exitCode}`];
    const age = formatAge(entry.timestamp, nowSec);
    if (age) meta.push(age);
    const compactCwd = formatCompactCwd(entry.cwd, currentCwd, entry.repoRoot);
    if (compactCwd) meta.push(`cwd: ${compactCwd}`);
    lines.push(`- [${meta.join(", ")}] \`${sanitizeCommandForDisplay(entry.command)}\``);
  }

  lines.push("</shell_activity>");
  return lines.join("\n");
}

/**
 * Writes the consumed sequence watermark (and optional session ID) to the ack
 * file so Zsh advances its per-session watermark only after a turn consumes it.
 */
export function writeAckFile(ackPath: string, maxSeq: number, sessionId?: string): void {
  if (!ackPath || maxSeq <= 0) return;
  try {
    const payload = sessionId ? `${maxSeq}\n${sessionId}\n` : `${maxSeq}\n`;
    writeFileSync(ackPath, payload, { mode: 0o600 });
  } catch {
    // Non-fatal: failing to write ack simply means next prompt may resend delta
  }
}
