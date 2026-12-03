import { closeSync, openSync, writeSync } from "node:fs";

function sanitizeOscText(text: string): string {
  return text.replace(/[\x00-\x1f\x7f;]/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);
}

/**
 * Builds an OSC 777 (rxvt/WezTerm/Ghostty/iTerm2/Kitty) or OSC 9 notification
 * escape sequence. Never includes raw control bytes that could break terminals.
 */
export function buildOscNotification(
  title: string,
  body: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const safeTitle = sanitizeOscText(title) || "omp-zsh";
  const safeBody = sanitizeOscText(body) || "Done";
  const termProg = (env.TERM_PROGRAM || "").toLowerCase();
  const isOsc9 = termProg.includes("iterm") || Boolean(env.WT_SESSION);
  const raw = isOsc9
    ? `\x1b]9;${safeTitle}: ${safeBody}\x07`
    : `\x1b]777;notify;${safeTitle};${safeBody}\x07`;
  if (env.TMUX) {
    const escaped = raw.replace(/\x1b/g, "\x1b\x1b");
    return `\x1bPtmux;${escaped}\x1b\\`;
  }
  return raw;
}

export function isNotifyEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.OMP_ZSH_NOTIFY === "1";
}

/**
 * Emits a best-effort non-blocking notification when `OMP_ZSH_NOTIFY=1` (or `force: true`).
 * Writes OSC notification to `/dev/tty` when available; optionally triggers `notify-send` /
 * `osascript` if `OMP_ZSH_NOTIFY_OS=1`. Never throws.
 */
export function sendOrchestrationNotification(
  title: string,
  body: string,
  opts: {
    env?: Record<string, string | undefined>;
    force?: boolean;
    platform?: NodeJS.Platform;
  } = {},
): boolean {
  const env = opts.env || process.env;
  if (!opts.force && !isNotifyEnabled(env)) return false;

  let delivered = false;
  try {
    const fd = openSync("/dev/tty", "w");
    try {
      writeSync(fd, buildOscNotification(title, body, env));
      delivered = true;
    } finally {
      closeSync(fd);
    }
  } catch {
    // No controlling TTY (headless/CI/detached daemon)
  }

  if (env.OMP_ZSH_NOTIFY_OS === "1") {
    const platform = opts.platform || process.platform;
    try {
      const safeTitle = sanitizeOscText(title) || "omp-zsh";
      const safeBody = sanitizeOscText(body) || "Done";
      if (platform === "darwin") {
        const script = `display notification ${JSON.stringify(safeBody)} with title ${JSON.stringify(safeTitle)}`;
        Bun.spawn(["osascript", "-e", script], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        delivered = true;
      } else if (platform === "linux") {
        Bun.spawn(["notify-send", safeTitle, safeBody], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        delivered = true;
      }
    } catch {
      // Ignore missing desktop notifier
    }
  }

  return delivered;
}
