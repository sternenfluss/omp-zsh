#!/usr/bin/env bun
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type ScrollbackBackendName = "tmux" | "zellij" | "kitty" | "wezterm" | "iterm2";
export type ScrollbackScope = "scrollback" | "last_command";

export interface DetectedScrollbackBackend {
  name: ScrollbackBackendName;
  target?: string;
}

export interface CommandExecResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type CommandExecutor = (cmd: string, args: string[], timeoutMs?: number) => CommandExecResult;

export interface SanitizeScrollbackOptions {
  maxLines?: number;
  maxBytes?: number;
}

export interface SanitizedScrollback {
  text: string;
  lines: number;
  totalLines: number;
  bytes: number;
  truncated: boolean;
  truncatedLines: number;
  truncatedBytes: number;
  redactedCount: number;
}

export interface CaptureScrollbackOptions {
  lines?: number;
  maxBytes?: number;
  scope?: ScrollbackScope;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  exec?: CommandExecutor;
}

export interface CaptureScrollbackResult {
  ok: boolean;
  backend?: ScrollbackBackendName;
  scope: ScrollbackScope;
  target?: string;
  text: string;
  lines: number;
  totalLines: number;
  bytes: number;
  truncated: boolean;
  redactedCount: number;
  error?: string;
}

export const DEFAULT_SCROLLBACK_LINES = 120;
export const MAX_SCROLLBACK_LINES = 500;
export const DEFAULT_SCROLLBACK_BYTES = 16 * 1024; // 16 KiB
export const MAX_SCROLLBACK_BYTES = 128 * 1024; // 128 KiB
export const DEFAULT_PIPE_MAX_INPUT_BYTES = 1024 * 1024; // 1 MiB read guard

const VALID_BACKENDS: Record<string, ScrollbackBackendName> = {
  tmux: "tmux",
  zellij: "zellij",
  kitty: "kitty",
  wezterm: "wezterm",
  iterm2: "iterm2",
};

function parseClampedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function resolveScrollbackLimits(
  env: Record<string, string | undefined> = process.env,
  requestedLines?: number,
  requestedBytes?: number,
): { maxLines: number; maxBytes: number } {
  const envLines = parseClampedInt(env.OMP_ZSH_SCROLLBACK_MAX_LINES, DEFAULT_SCROLLBACK_LINES, 1, MAX_SCROLLBACK_LINES);
  const envBytes = parseClampedInt(env.OMP_ZSH_SCROLLBACK_MAX_BYTES, DEFAULT_SCROLLBACK_BYTES, 512, MAX_SCROLLBACK_BYTES);
  const maxLines =
    typeof requestedLines === "number" && Number.isFinite(requestedLines)
      ? Math.max(1, Math.min(MAX_SCROLLBACK_LINES, Math.floor(requestedLines)))
      : envLines;
  const maxBytes =
    typeof requestedBytes === "number" && Number.isFinite(requestedBytes)
      ? Math.max(512, Math.min(MAX_SCROLLBACK_BYTES, Math.floor(requestedBytes)))
      : envBytes;
  return { maxLines, maxBytes };
}

/**
 * Detects an available terminal scrollback capture backend from environment variables.
 * Returns `null` when explicitly disabled (`OMP_ZSH_SCROLLBACK=0` or
 * `OMP_ZSH_SCROLLBACK_BACKEND=off`) or when no supported terminal API is present.
 */
export function detectScrollbackBackend(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): DetectedScrollbackBackend | null {
  if (env.OMP_ZSH_SCROLLBACK === "0" || env.OMP_ZSH_SCROLLBACK === "false" || env.OMP_ZSH_SCROLLBACK === "off") {
    return null;
  }
  const forced = (env.OMP_ZSH_SCROLLBACK_BACKEND || "").trim().toLowerCase();
  if (forced === "off" || forced === "none" || forced === "0") {
    return null;
  }

  const checkTmux = (): DetectedScrollbackBackend | null => {
    const pane = (env.TMUX_PANE || "").trim();
    if (env.TMUX && pane) return { name: "tmux", target: pane };
    return null;
  };
  const checkZellij = (): DetectedScrollbackBackend | null => {
    const session = (env.ZELLIJ_SESSION_NAME || env.ZELLIJ || "").trim();
    if (session) return { name: "zellij", target: session };
    return null;
  };
  const checkKitty = (): DetectedScrollbackBackend | null => {
    const wid = (env.KITTY_WINDOW_ID || "").trim();
    const listen = (env.KITTY_LISTEN_ON || "").trim();
    if (wid || listen) return { name: "kitty", target: wid || listen };
    return null;
  };
  const checkWezterm = (): DetectedScrollbackBackend | null => {
    const pane = (env.WEZTERM_PANE || "").trim();
    if (pane) return { name: "wezterm", target: pane };
    return null;
  };
  const checkIterm2 = (): DetectedScrollbackBackend | null => {
    if (platform !== "darwin") return null;
    const sid = (env.ITERM_SESSION_ID || "").trim();
    if (sid || env.TERM_PROGRAM === "iTerm.app") {
      return { name: "iterm2", target: sid || "current" };
    }
    return null;
  };

  if (forced && forced !== "auto") {
    const backend = VALID_BACKENDS[forced];
    if (!backend) return null;
    if (backend === "tmux") return checkTmux() ?? { name: "tmux" };
    if (backend === "zellij") return checkZellij() ?? { name: "zellij" };
    if (backend === "kitty") return checkKitty() ?? { name: "kitty" };
    if (backend === "wezterm") return checkWezterm() ?? { name: "wezterm" };
    if (backend === "iterm2") return platform === "darwin" ? (checkIterm2() ?? { name: "iterm2" }) : null;
  }

  // Priority order: multiplexers first (innermost pane), then terminal emulators
  return checkTmux() || checkZellij() || checkKitty() || checkWezterm() || checkIterm2();
}

/**
 * Strips terminal alternate-screen buffer frames (`\e[?1049h`..`\e[?1049l`,
 * `\e[?1047h`..`\e[?1047l`, `\e[?47h`..`\e[?47l`) so full-screen TUIs (vim,
 * less, htop, fzf, omp TUI) do not leak redraw noise into captured scrollback.
 */
export function stripAlternateScreen(raw: string): string {
  if (!raw || !raw.includes("\x1b[?")) return raw;
  // Remove paired alternate-screen frames
  let out = raw.replace(/\x1b\[\?(?:1049|1047|47)h[\s\S]*?\x1b\[\?(?:1049|1047|47)l/g, "");
  // If an unclosed alternate-screen frame remains at the end, drop it
  out = out.replace(/\x1b\[\?(?:1049|1047|47)h[\s\S]*$/g, "");
  // Strip any orphan alt-screen exit sequences
  out = out.replace(/\x1b\[\?(?:1049|1047|47)l/g, "");
  return out;
}

/**
 * Strips ANSI escape sequences (OSC, CSI, DCS/PM/APC, 2-byte ESC), resolves
 * carriage-return progress-bar overwrites, and removes remaining control bytes.
 */
export function stripAnsiAndControls(raw: string): string {
  if (!raw) return "";
  let s = stripAlternateScreen(raw);
  // OSC sequences: ESC ] ... (BEL | ST)
  s = s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  // DCS / SOS / PM / APC strings: ESC (P|X|^|_) ... ST
  s = s.replace(/\x1b[PX^_][\s\S]*?\x1b\\/g, "");
  // CSI sequences: ESC [ params intermediates final
  s = s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  // Remaining 2-byte ESC sequences and charset designations
  s = s.replace(/\x1b[()][A-Za-z0-9]/g, "");
  s = s.replace(/\x1b[@-Z\\-_]/g, "");
  // Normalize CRLF -> LF
  s = s.replace(/\r\n/g, "\n");
  // Collapse single-line carriage-return overwrites (e.g. progress bars/spinners)
  if (s.includes("\r")) {
    s = s
      .split("\n")
      .map((line) => {
        if (!line.includes("\r")) return line;
        const parts = line.split("\r");
        // Keep the last non-empty overwrite segment, or empty if cleared
        for (let i = parts.length - 1; i >= 0; i--) {
          if (parts[i].length > 0) return parts[i];
        }
        return "";
      })
      .join("\n");
  }
  // Strip remaining non-printable C0/C1 control chars except \n and \t
  s = s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x80-\x9f]/g, "");
  return s;
}

interface SecretRule {
  pattern: RegExp;
  replace: string | ((match: string, ...groups: string[]) => string);
}

const SCROLLBACK_SECRET_RULES: SecretRule[] = [
  // PEM private key blocks
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: "[REDACTED PRIVATE KEY]",
  },
  // HTTP Authorization / Proxy-Authorization headers
  {
    pattern: /\b((?:Proxy-)?Authorization\s*:\s*(?:Bearer|Basic|Token|ApiKey)\s+)([^\s'"`,;]+)/gi,
    replace: "$1[REDACTED]",
  },
  // Cookie / Set-Cookie headers
  {
    pattern: /\b((?:Set-)?Cookie\s*:\s*)([^\r\n]+)/gi,
    replace: "$1[REDACTED]",
  },
  // URL embedded credentials: scheme://user:pass@host
  {
    pattern: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)(@)/g,
    replace: "$1$2:[REDACTED]$4",
  },
  // Environment / key=value assignments for secret-looking identifiers
  {
    pattern:
      /(\b[A-Za-z0-9_]*(?:API_KEY|ACCESS_KEY|SECRET_KEY|SECRET|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIALS|CLIENT_SECRET|SESSION_SECRET|SIGNING_KEY)\s*=\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'"`,;)]+)/gi,
    replace: "$1[REDACTED]",
  },
  // JSON / YAML style secret fields: "api_key": "..." or api_key: "..."
  {
    pattern:
      /(["']?[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|private[_-]?key|credentials|authorization)["']?\s*:\s*)(?:"[^"\r\n]+"|'[^'\r\n]+')/gi,
    replace: '$1"[REDACTED]"',
  },
  // Known provider / cloud / VCS token prefixes
  {
    pattern:
      /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,})\b/g,
    replace: "[REDACTED]",
  },
  // JWTs (header.payload.signature)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: "[REDACTED_JWT]",
  },
];

/**
 * Scrubs secret values in-place (preserving surrounding stack traces and logs)
 * and returns the redacted text plus count of replacements.
 */
export function scrubScrollbackSecrets(text: string): { text: string; redactedCount: number } {
  if (!text) return { text: "", redactedCount: 0 };
  let out = text;
  let redactedCount = 0;
  for (const rule of SCROLLBACK_SECRET_RULES) {
    out = out.replace(rule.pattern, (...args: unknown[]) => {
      const full = args[0] as string;
      if (full.includes("[REDACTED")) return full;
      redactedCount++;
      if (typeof rule.replace === "function") {
        return rule.replace(full, ...(args.slice(1) as string[]));
      }
      return rule.replace.replace(/\$(\d+)/g, (_m, idx) => {
        const g = args[Number(idx)];
        return typeof g === "string" ? g : "";
      });
    });
  }
  return { text: out, redactedCount };
}

/**
 * Full hygiene pipeline: strips alt-screen + ANSI escapes, scrubs secrets,
 * trims trailing empty rows, and enforces line and UTF-8 byte caps keeping
 * the most recent (tail) output.
 */
export function sanitizeScrollback(
  raw: string,
  opts: SanitizeScrollbackOptions = {},
): SanitizedScrollback {
  const maxLines = Math.max(1, Math.min(MAX_SCROLLBACK_LINES, opts.maxLines ?? DEFAULT_SCROLLBACK_LINES));
  const maxBytes = Math.max(512, Math.min(MAX_SCROLLBACK_BYTES, opts.maxBytes ?? DEFAULT_SCROLLBACK_BYTES));

  const cleaned = stripAnsiAndControls(raw);
  const { text: scrubbed, redactedCount } = scrubScrollbackSecrets(cleaned);

  // Split lines, trim trailing whitespace on each line, and drop trailing blank pane rows
  const allLines = scrubbed.split("\n").map((l) => l.replace(/[ \t]+$/g, ""));
  while (allLines.length > 0 && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }
  // Drop leading blank rows only if whole capture is empty or starts with blank padding
  while (allLines.length > 0 && allLines[0] === "") {
    allLines.shift();
  }

  const totalLines = allLines.length;
  if (totalLines === 0) {
    return {
      text: "",
      lines: 0,
      totalLines: 0,
      bytes: 0,
      truncated: false,
      truncatedLines: 0,
      truncatedBytes: 0,
      redactedCount,
    };
  }

  let kept = allLines;
  let truncatedLines = 0;
  if (kept.length > maxLines) {
    truncatedLines = kept.length - maxLines;
    kept = kept.slice(-maxLines);
  }

  // Enforce UTF-8 byte cap from the tail upward so the newest output is preserved
  const keptTail: string[] = [];
  let usedBytes = 0;
  let droppedForBytes = 0;
  let truncatedBytes = 0;

  for (let i = kept.length - 1; i >= 0; i--) {
    const line = kept[i];
    const lineBytes = Buffer.byteLength(line, "utf8");
    const sepBytes = keptTail.length > 0 ? 1 : 0;
    if (usedBytes + sepBytes + lineBytes <= maxBytes) {
      keptTail.push(line);
      usedBytes += sepBytes + lineBytes;
    } else if (keptTail.length === 0) {
      // Single tail line exceeds maxBytes: keep the UTF-8 safe tail slice of that line
      const buf = Buffer.from(line, "utf8");
      let start = Math.max(0, buf.length - maxBytes);
      // Advance past UTF-8 continuation bytes (10xxxxxx)
      while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
        start++;
      }
      const sliced = buf.subarray(start).toString("utf8");
      keptTail.push(sliced);
      usedBytes = Buffer.byteLength(sliced, "utf8");
      truncatedBytes += start;
      droppedForBytes += i;
      break;
    } else {
      droppedForBytes += i + 1;
      for (let j = 0; j <= i; j++) {
        truncatedBytes += Buffer.byteLength(kept[j], "utf8") + 1;
      }
      break;
    }
  }

  keptTail.reverse();
  const totalTruncatedLines = truncatedLines + droppedForBytes;
  const truncated = totalTruncatedLines > 0 || truncatedBytes > 0;
  const text = keptTail.join("\n");

  return {
    text,
    lines: keptTail.length,
    totalLines,
    bytes: Buffer.byteLength(text, "utf8"),
    truncated,
    truncatedLines: totalTruncatedLines,
    truncatedBytes,
    redactedCount,
  };
}

function defaultExec(cmd: string, args: string[], timeoutMs = 4000): CommandExecResult {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: typeof res.status === "number" ? res.status : 1,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
  };
}

function captureFromBackend(
  backend: DetectedScrollbackBackend,
  maxLines: number,
  scope: ScrollbackScope,
  exec: CommandExecutor,
  env: Record<string, string | undefined>,
): { ok: boolean; raw: string; error?: string } {
  // Ask the terminal for slightly more lines than maxLines to allow for trailing blank rows
  const fetchLines = Math.min(MAX_SCROLLBACK_LINES * 2, maxLines + 40);

  switch (backend.name) {
    case "tmux": {
      const args = ["capture-pane", "-p", "-J", "-S", `-${fetchLines}`];
      if (backend.target) args.push("-t", backend.target);
      const res = exec("tmux", args);
      if (res.status !== 0) {
        return { ok: false, raw: "", error: res.stderr.trim() || `tmux capture-pane failed (exit ${res.status})` };
      }
      return { ok: true, raw: res.stdout };
    }

    case "zellij": {
      const tmpDir = mkdtempSync(join(tmpdir(), "omp-zsh-zellij-"));
      const dumpPath = join(tmpDir, "screen.txt");
      try {
        const args = ["action", "dump-screen", dumpPath];
        if (fetchLines > 50) args.push("--full");
        let res = exec("zellij", args);
        if (res.status !== 0 && args.includes("--full")) {
          res = exec("zellij", ["action", "dump-screen", dumpPath]);
        }
        if (res.status !== 0) {
          return { ok: false, raw: "", error: res.stderr.trim() || `zellij dump-screen failed (exit ${res.status})` };
        }
        try {
          const content = readFileSync(dumpPath, "utf8");
          return { ok: true, raw: content };
        } catch (err) {
          return {
            ok: false,
            raw: "",
            error: `Failed to read zellij screen dump: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      } finally {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    }

    case "kitty": {
      const baseArgs = ["@"];
      if (env.KITTY_LISTEN_ON) baseArgs.push("--to", env.KITTY_LISTEN_ON);
      baseArgs.push("get-text");
      if (env.KITTY_WINDOW_ID) baseArgs.push("--match", `id:${env.KITTY_WINDOW_ID}`);

      const primaryExtent = scope === "last_command" ? "last_cmd_output" : "all";
      let res = exec("kitten", [...baseArgs, `--extent=${primaryExtent}`]);
      if ((res.status !== 0 || !res.stdout.trim()) && scope === "last_command") {
        // Fallback when shell integration / OSC 133 command output extent is empty
        res = exec("kitten", [...baseArgs, "--extent=screen"]);
      }
      if (res.status !== 0) {
        return {
          ok: false,
          raw: "",
          error:
            res.stderr.trim() ||
            `kitten @ get-text failed (exit ${res.status}; ensure allow_remote_control is enabled in kitty.conf)`,
        };
      }
      return { ok: true, raw: res.stdout };
    }

    case "wezterm": {
      const baseArgs = ["cli", "get-text"];
      if (backend.target) baseArgs.push("--pane-id", backend.target);
      let res = exec("wezterm", [...baseArgs, "--start-line", `-${fetchLines}`]);
      if (res.status !== 0) {
        res = exec("wezterm", baseArgs);
      }
      if (res.status !== 0) {
        return { ok: false, raw: "", error: res.stderr.trim() || `wezterm cli get-text failed (exit ${res.status})` };
      }
      return { ok: true, raw: res.stdout };
    }

    case "iterm2": {
      const script = [
        'tell application "iTerm2"',
        "  tell current session of current window",
        "    return contents",
        "  end tell",
        "end tell",
      ].join("\n");
      const res = exec("osascript", ["-e", script]);
      if (res.status !== 0) {
        return { ok: false, raw: "", error: res.stderr.trim() || `iTerm2 osascript failed (exit ${res.status})` };
      }
      return { ok: true, raw: res.stdout };
    }
  }
}

/**
 * Captures and sanitizes on-demand terminal scrollback from the active terminal backend.
 */
export function captureTerminalScrollback(opts: CaptureScrollbackOptions = {}): CaptureScrollbackResult {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? defaultExec;
  const scope: ScrollbackScope = opts.scope === "last_command" ? "last_command" : "scrollback";
  const { maxLines, maxBytes } = resolveScrollbackLimits(env, opts.lines, opts.maxBytes);

  const backend = detectScrollbackBackend(env, platform);
  if (!backend) {
    return {
      ok: false,
      scope,
      text: "",
      lines: 0,
      totalLines: 0,
      bytes: 0,
      truncated: false,
      redactedCount: 0,
      error:
        "No supported terminal scrollback backend detected (supported: tmux, zellij, kitty, wezterm, macOS iTerm2). Use `cmd 2>&1 | : <prompt>` or `:run <cmd>` instead.",
    };
  }

  const rawRes = captureFromBackend(backend, maxLines, scope, exec, env);
  if (!rawRes.ok) {
    return {
      ok: false,
      backend: backend.name,
      target: backend.target,
      scope,
      text: "",
      lines: 0,
      totalLines: 0,
      bytes: 0,
      truncated: false,
      redactedCount: 0,
      error: rawRes.error || `Failed to capture scrollback from ${backend.name}`,
    };
  }

  const sanitized = sanitizeScrollback(rawRes.raw, { maxLines, maxBytes });
  return {
    ok: true,
    backend: backend.name,
    target: backend.target,
    scope,
    text: sanitized.text,
    lines: sanitized.lines,
    totalLines: sanitized.totalLines,
    bytes: sanitized.bytes,
    truncated: sanitized.truncated,
    redactedCount: sanitized.redactedCount,
  };
}

/**
 * Formats a `CaptureScrollbackResult` into a concise, prunable tool result text block.
 */
export function formatScrollbackToolText(res: CaptureScrollbackResult): string {
  if (!res.ok) {
    return `terminal_scrollback unavailable: ${res.error || "unknown error"}`;
  }
  const meta: string[] = [`backend=${res.backend}`, `scope=${res.scope}`, `lines=${res.lines}`];
  if (res.truncated) meta.push(`truncated_from=${res.totalLines}`);
  if (res.redactedCount > 0) meta.push(`redacted=${res.redactedCount}`);
  if (!res.text) {
    return `<terminal_scrollback ${meta.join(" ")}>(empty)</terminal_scrollback>`;
  }
  const prefix = res.truncated ? `[... truncated earlier output; showing last ${res.lines} lines ...]\n` : "";
  return `<terminal_scrollback ${meta.join(" ")}>\n${prefix}${res.text}\n</terminal_scrollback>`;
}

/**
 * Formats sanitized piped stdin into a compact `<piped_output>` block for
 * `cmd 2>&1 | : <prompt>` fallback on non-API terminals.
 */
export function formatPipedOutputBlock(
  rawStdin: string,
  env: Record<string, string | undefined> = process.env,
): { block: string; sanitized: SanitizedScrollback } {
  const maxLines = parseClampedInt(
    env.OMP_ZSH_PIPE_MAX_LINES || env.OMP_ZSH_SCROLLBACK_MAX_LINES,
    DEFAULT_SCROLLBACK_LINES,
    1,
    MAX_SCROLLBACK_LINES,
  );
  const maxBytes = parseClampedInt(
    env.OMP_ZSH_PIPE_MAX_BYTES || env.OMP_ZSH_SCROLLBACK_MAX_BYTES,
    DEFAULT_SCROLLBACK_BYTES,
    512,
    MAX_SCROLLBACK_BYTES,
  );
  const sanitized = sanitizeScrollback(rawStdin, { maxLines, maxBytes });
  if (!sanitized.text) {
    return { block: "", sanitized };
  }
  const meta: string[] = [`lines=${sanitized.lines}`];
  if (sanitized.truncated) meta.push(`truncated_from=${sanitized.totalLines}`);
  if (sanitized.redactedCount > 0) meta.push(`redacted=${sanitized.redactedCount}`);
  const prefix = sanitized.truncated
    ? `[... truncated earlier piped output; showing last ${sanitized.lines} lines ...]\n`
    : "";
  return {
    block: `<piped_output ${meta.join(" ")}>\n${prefix}${sanitized.text}\n</piped_output>`,
    sanitized,
  };
}

function readBoundedStdin(maxInputBytes = DEFAULT_PIPE_MAX_INPUT_BYTES): string {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    const raw = readFileSync(0);
    if (raw.length <= maxInputBytes) {
      return raw.toString("utf8");
    }
    // Keep the tail of oversized piped output (errors/tracebacks are usually at the end)
    let start = raw.length - maxInputBytes;
    while (start < raw.length && (raw[start] & 0xc0) === 0x80) start++;
    chunks.push(raw.subarray(start));
    total = raw.length - start;
  } catch {
    return "";
  }
  return total > 0 ? Buffer.concat(chunks).toString("utf8") : "";
}

if (import.meta.main) {
  const [sub, ...rest] = process.argv.slice(2);
  if (sub === "detect") {
    const det = detectScrollbackBackend(process.env, process.platform);
    const { maxLines, maxBytes } = resolveScrollbackLimits(process.env);
    if (!det) {
      process.stdout.write(`none\t\t${maxLines}\t${maxBytes}\n`);
    } else {
      process.stdout.write(`${det.name}\t${det.target || ""}\t${maxLines}\t${maxBytes}\n`);
    }
    process.exit(0);
  }
  if (sub === "capture") {
    const linesArg = rest[0] ? Number.parseInt(rest[0], 10) : undefined;
    const scopeArg: ScrollbackScope = rest[1] === "last_command" ? "last_command" : "scrollback";
    const res = captureTerminalScrollback({
      lines: Number.isFinite(linesArg) ? linesArg : undefined,
      scope: scopeArg,
    });
    if (!res.ok) {
      process.stderr.write(`${res.error || "scrollback capture failed"}\n`);
      process.exit(1);
    }
    process.stdout.write(`${formatScrollbackToolText(res)}\n`);
    process.exit(0);
  }
  if (sub === "sanitize-pipe") {
    const raw = readBoundedStdin();
    const { block } = formatPipedOutputBlock(raw, process.env);
    if (block) {
      process.stdout.write(block);
    }
    process.exit(0);
  }
  process.stderr.write("Usage: scrollback.ts <detect|capture [lines] [scope]|sanitize-pipe>\n");
  process.exit(1);
}
