#!/usr/bin/env bun
import { spawnSync } from "node:child_process";

export type ScrollbackBackendName = "tmux" | "zellij" | "kitty" | "wezterm" | "iterm2";
export type ScrollbackScope = "scrollback" | "last_command";

export interface DetectedScrollbackBackend {
  name: ScrollbackBackendName;
  target: string;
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

export const SCROLLBACK_BACKENDS = ["tmux", "zellij", "kitty", "wezterm", "iterm2"] as const;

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
  // Unset limits supply defaults. An explicit user cap is never widened by a tool call.
  const maxLines = typeof requestedLines === "number" && Number.isFinite(requestedLines)
    ? Math.max(1, Math.min(env.OMP_ZSH_SCROLLBACK_MAX_LINES ? envLines : MAX_SCROLLBACK_LINES, Math.floor(requestedLines)))
    : envLines;
  const maxBytes = typeof requestedBytes === "number" && Number.isFinite(requestedBytes)
    ? Math.max(512, Math.min(env.OMP_ZSH_SCROLLBACK_MAX_BYTES ? envBytes : MAX_SCROLLBACK_BYTES, Math.floor(requestedBytes)))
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
  if (/^(?:0|false|off)$/i.test(env.OMP_ZSH_SCROLLBACK?.trim() || "")) return null;
  const forced = env.OMP_ZSH_SCROLLBACK_BACKEND?.trim().toLowerCase();
  // A forced backend is a preference, not permission to read the focused
  // window. In particular, focus can move while a daemon turn is detached.
  for (const name of SCROLLBACK_BACKENDS) {
    if (forced && forced !== "auto" && forced !== name) continue;
    let target: string | undefined;
    switch (name) {
      case "tmux":
        if (!env.TMUX) continue;
        target = env.TMUX_PANE;
        if (!target || !/^%\d+$/.test(target)) return null;
        break;
      case "zellij":
        if (!env.ZELLIJ && !env.ZELLIJ_SESSION_NAME) continue;
        target = env.ZELLIJ_PANE_ID;
        if (!target || !/^(?:terminal_)?\d+$/.test(target) || !env.ZELLIJ_SESSION_NAME) return null;
        break;
      case "kitty":
        target = env.KITTY_WINDOW_ID;
        if (!target || !/^\d+$/.test(target)) continue;
        break;
      case "wezterm":
        target = env.WEZTERM_PANE;
        if (!target || !/^\d+$/.test(target)) continue;
        break;
      case "iterm2":
        target = env.ITERM_SESSION_ID;
        if (platform !== "darwin" || !target || !/^(?:[\w.-]+:)?[\w-]+$/.test(target)) continue;
        break;
    }
    return { name, target };
  }
  return null;
}

/**
 * Strips terminal alternate-screen buffer frames (`\e[?1049h`..`\e[?1049l`,
 * `\e[?1047h`..`\e[?1047l`, `\e[?47h`..`\e[?47l`) so full-screen TUIs (vim,
 * less, htop, fzf, omp TUI) do not leak redraw noise into captured scrollback.
 */
export function stripAlternateScreen(raw: string): string {
  if (!raw || !raw.includes("\x1b[?")) return raw;
  return raw.replace(/\x1b\[\?(?:1049|1047|47)h[\s\S]*?(?:\x1b\[\?(?:1049|1047|47)l|$)/g, "")
    .replace(/\x1b\[\?(?:1049|1047|47)l/g, "");
}

/**
 * Strips ANSI escape sequences (OSC, CSI, DCS/PM/APC, 2-byte ESC), resolves
 * carriage-return progress-bar overwrites, and removes remaining control bytes.
 */
export function stripAnsiAndControls(raw: string): string {
  if (!raw) return "";
  let s = stripAlternateScreen(raw);
  // OSC sequences: ESC ] ... (BEL | ST)
  s = s.replace(/(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, "");
  // DCS / SOS / PM / APC strings: ESC (P|X|^|_) ... ST
  s = s.replace(/(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)/g, "");
  // CSI sequences: ESC [ params intermediates final
  s = s.replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "");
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
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replace: "[REDACTED PRIVATE KEY]",
  },
  // HTTP Authorization / Proxy-Authorization headers
  {
    pattern: /\b((?:Proxy-)?Authorization[ \t]*:[ \t]*(?:(?:Bearer|Basic|Token|ApiKey)[ \t]+)?)([^\s'"`,;]+)/gi,
    replace: "$1[REDACTED]",
  },
  // Cookie / Set-Cookie headers
  {
    pattern: /\b((?:Set-)?Cookie\s*:\s*)([^\r\n]+)/gi,
    replace: "$1[REDACTED]",
  },
  // URL embedded credentials: scheme://user:pass@host
  {
    pattern: /(\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)(@)/g,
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
      /((?<![\w.-])["']?[\w.-]*(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|private[_-]?key|credentials|authorization(?=["']))["']?[ \t]*:[ \t]*)(?:"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|[^\s,;}]+)/gi,
    replace: '$1"[REDACTED]"',
  },
  {
    pattern: /(--(?:password|passwd|token|api[-_]key|client-secret|access-token|auth-token)(?:=|[ \t]+))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
    replace: "$1[REDACTED]",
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

  // Count rows, but materialize only the tail. Long runs of blank padding
  // or a megabyte of single-character lines should not grow a huge array.
  const rows = scrubbed.trimEnd().replace(/^[ \t\n]*\n/, "");
  let totalLines = rows ? 1 : 0;
  let startRow = 0;
  for (let pos = rows.lastIndexOf("\n"); pos >= 0; pos = rows.lastIndexOf("\n", pos - 1)) {
    if (totalLines === maxLines) startRow = pos + 1;
    totalLines++;
    if (!pos) break;
  }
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

  const kept = rows.slice(startRow).split("\n").map(line => line.trimEnd());
  const truncatedLines = totalLines - kept.length;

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

function defaultExec(env: Record<string, string | undefined>, cmd: string, args: string[], timeoutMs = 4000): CommandExecResult {
  const res = spawnSync(cmd, args, {
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: res.error ? 1 : (res.status ?? 1),
    stdout: res.stdout || "",
    stderr: res.error?.message || res.stderr || "",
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

  if (scope === "last_command" && backend.name !== "kitty") {
    return { ok: false, raw: "", error: `last_command requires kitty shell integration; ${backend.name} supports scope=scrollback.` };
  }
  switch (backend.name) {
    case "tmux": {
      const args = ["capture-pane", "-p", "-J", "-S", `-${fetchLines}`, "-t", backend.target];
      const res = exec("tmux", args);
      if (res.status !== 0) {
        return { ok: false, raw: "", error: res.stderr.trim() || `tmux capture-pane failed (exit ${res.status})` };
      }
      return { ok: true, raw: res.stdout };
    }

    case "zellij": {
      // Zellij 0.44+ supports stdout and explicit pane selection. A legacy
      // positional dump path would target whichever pane currently has focus.
      const res = exec("zellij", ["--session", env.ZELLIJ_SESSION_NAME!, "action", "dump-screen", "--pane-id", backend.target, "--full"]);
      if (res.status !== 0) return { ok: false, raw: "", error: `Zellij pane capture requires 0.44+ with --pane-id: ${res.stderr.trim()}` };
      return { ok: true, raw: res.stdout };
    }

    case "kitty": {
      const baseArgs = ["@"];
      if (env.KITTY_LISTEN_ON) baseArgs.push("--to", env.KITTY_LISTEN_ON);
      baseArgs.push("get-text", "--match", `id:${backend.target}`);
      const extent = scope === "last_command" ? "last_cmd_output" : "all";
      const res = exec("kitten", [...baseArgs, `--extent=${extent}`]);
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
      const res = exec("wezterm", ["cli", "get-text", "--pane-id", backend.target, "--start-line", `-${fetchLines}`]);
      if (res.status !== 0) {
        return { ok: false, raw: "", error: res.stderr.trim() || `wezterm cli get-text failed (exit ${res.status})` };
      }
      return { ok: true, raw: res.stdout };
    }

    case "iterm2": {
      const script = `on run argv
  set sid to item 1 of argv
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (unique id of s) is sid then return contents of s
        end repeat
      end repeat
    end repeat
  end tell
  error "The original iTerm2 session is no longer available."
end run`;
      const res = exec("osascript", ["-e", script, backend.target.split(":").at(-1)!]);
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
  const exec = opts.exec ?? defaultExec.bind(null, env);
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
      error: rawRes.error ? sanitizeScrollback(rawRes.error, { maxLines: 3, maxBytes: 512 }).text : `Failed to capture scrollback from ${backend.name}`,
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
    // A log line is data, not a request for OMP to attach a local file or switch model.
    block: `<piped_output ${meta.join(" ")}>\n${prefix}${sanitized.text.replace(/(^|[\s([{<,"'`])([@^])(?=\S)/g, "$1\\$2")}\n</piped_output>`,
    sanitized,
  };
}

async function readBoundedStdin(): Promise<string> {
  const capacity = DEFAULT_PIPE_MAX_INPUT_BYTES;
  // Drain the producer but retain at most the most recent MiB, including
  // when a single chunk exceeds the budget. Don't re-copy the tail per read.
  const ring = Buffer.allocUnsafe(capacity);
  let cursor = 0;
  let wrapped = false;
  for await (const data of process.stdin) {
    const chunk = data.length > capacity ? data.subarray(-capacity) : data;
    const first = Math.min(capacity - cursor, chunk.length);
    ring.set(chunk.subarray(0, first), cursor);
    cursor += first;
    if (cursor === capacity) {
      wrapped = true;
      cursor = chunk.length - first;
      if (cursor) ring.set(chunk.subarray(first));
    }
  }
  if (!wrapped) return ring.toString("utf8", 0, cursor);
  const tail = cursor ? Buffer.concat([ring.subarray(cursor), ring.subarray(0, cursor)]) : ring;
  let start = 0;
  while ((tail[start] & 0xc0) === 0x80) start++;
  return tail.toString("utf8", start);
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
    const lines = /^\d+$/.test(rest[0] || "") ? Number(rest.shift()) : undefined;
    const scope = rest.shift() ?? "scrollback";
    if (rest.length || (lines !== undefined && (lines < 1 || lines > MAX_SCROLLBACK_LINES)) ||
        (scope !== "scrollback" && scope !== "last_command")) {
      console.error(`Usage: :ctx scrollback [1-${MAX_SCROLLBACK_LINES}] [scrollback|last_command]`);
      process.exit(1);
    }
    const res = captureTerminalScrollback({ lines, scope });
    if (!res.ok) {
      process.stderr.write(`${res.error || "scrollback capture failed"}\n`);
      process.exit(1);
    }
    process.stdout.write(`${formatScrollbackToolText(res)}\n`);
    process.exit(0);
  }
  if (sub === "sanitize-pipe") {
    const raw = await readBoundedStdin();
    const { block } = formatPipedOutputBlock(raw, process.env);
    if (block) {
      process.stdout.write(block);
    }
    process.exit(0);
  }
  process.stderr.write("Usage: scrollback.ts <detect|capture [lines] [scope]|sanitize-pipe>\n");
  process.exit(1);
}
