import { spawnSync } from "node:child_process";
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";

export const FZF_BASE_ARGS = ["--ansi", "--layout=reverse", "--border=rounded"] as const;
export function shQuote(val: string): string {
  return `'${val.replace(/'/g, "'\\''")}'`;
}

export function hasFzf(): boolean {
  return Boolean(Bun.which("fzf"));
}

/**
 * Checks whether an interactive `fzf` session should open.
 * By default requires `stdout` to be a TTY (so `$(cmd)` pipelines get clean non-TTY fallback).
 * Pass `allowPipedStdout: true` only when the caller intentionally captures stdout from the picker
 * (e.g. `:local` returning a chosen file path to Zsh).
 */
export function canUseInteractiveFzf(opts?: { allowPipedStdout?: boolean }): boolean {
  if (!hasFzf()) return false;
  if (opts?.allowPipedStdout) {
    return Boolean(process.stderr.isTTY);
  }
  return Boolean(process.stdout.isTTY);
}

export interface RunFzfResult {
  code: number;
  stdout: string;
}

export function runFzf(
  lines: string[],
  extraArgs: string[],
  opts?: { cwd?: string },
): RunFzfResult {
  const fzfPath = Bun.which("fzf");
  if (!fzfPath) {
    return { code: 127, stdout: "" };
  }
  const res = spawnSync(fzfPath, extraArgs, {
    cwd: opts?.cwd,
    input: lines.join("\n") + (lines.length ? "\n" : ""),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"],
  });
  if (res.error) {
    return { code: 127, stdout: "" };
  }
  return {
    code: res.status ?? (res.signal === "SIGINT" ? 130 : 1),
    stdout: res.stdout ?? "",
  };
}

export function getTerminalColumns(): number {
  const cols = process.stdout.columns || process.stderr.columns || Number(process.env.COLUMNS) || 100;
  return Number.isFinite(cols) && cols > 20 ? cols : 100;
}

export function getPreviewWidth(fallback = 80): number {
  const candidates = [
    Number(process.env.FZF_PREVIEW_COLUMNS),
    process.stdout.columns,
    process.stderr.columns,
    Number(process.env.COLUMNS),
  ];
  for (const cols of candidates) {
    if (typeof cols === "number" && Number.isFinite(cols) && cols >= 24) {
      return Math.floor(cols);
    }
  }
  return Math.max(24, fallback);
}

/**
 * Chooses a responsive `--preview-window` spec: side-by-side `right:<pct>%:wrap` on
 * terminals >= 100 columns, or stacked `down:45%:wrap` on narrow terminals so the
 * list pane and header never get crushed into <45 columns.
 */
export function getFzfPreviewWindow(rightPercent = 52, cols = getTerminalColumns()): string {
  if (cols < 100) {
    return "down:45%:wrap";
  }
  return `right:${rightPercent}%:wrap`;
}

/**
 * Computes the effective printable width of the `fzf` header/list pane, accounting
 * for side-by-side preview split (when `rightPercent > 0` and terminal >= 100 cols)
 * and rounded border chrome.
 */
export function getFzfPaneWidth(rightPercent = 0, cols = getTerminalColumns()): number {
  const effectiveCols =
    rightPercent > 0 && cols >= 100
      ? Math.floor(cols * (1 - rightPercent / 100))
      : cols;
  return Math.max(36, effectiveCols - 6);
}

/**
 * Formats a compact, auto-wrapping multi-line `fzf` `--header` string so keybinding
 * hints never clip off the right edge of narrow panes (including side-by-side preview
 * splits). Each hint is `[key, label]`, e.g. `["^G", "mode"]`.
 */
export function formatFzfHeader(
  statusLine: string | null,
  hints: ReadonlyArray<readonly [string, string]>,
  opts: { maxWidth?: number; useColor?: boolean } = {},
): string {
  const maxWidth = Math.max(30, opts.maxWidth ?? getFzfPaneWidth());
  const useColor = opts.useColor ?? true;
  const lines: string[] = [];
  if (statusLine && statusLine.trim()) {
    lines.push(statusLine.trim());
  }

  let curPlain = "";
  let curRendered = "";
  const sepPlain = " · ";
  const sepRendered = useColor ? `${DIM} · ${RESET}` : sepPlain;

  for (const [key, label] of hints) {
    const itemPlain = label ? `${key} ${label}` : key;
    const itemRendered = useColor
      ? label
        ? `${BOLD}${CYAN}${key}${RESET} ${DIM}${label}${RESET}`
        : `${BOLD}${CYAN}${key}${RESET}`
      : itemPlain;
    if (!curPlain) {
      curPlain = itemPlain;
      curRendered = itemRendered;
    } else if (curPlain.length + sepPlain.length + itemPlain.length <= maxWidth) {
      curPlain += sepPlain + itemPlain;
      curRendered += sepRendered + itemRendered;
    } else {
      lines.push(curRendered);
      curPlain = itemPlain;
      curRendered = itemRendered;
    }
  }
  if (curRendered) {
    lines.push(curRendered);
  }
  return lines.join("\n");
}
