#!/usr/bin/env bun
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ReadStream as TtyReadStream, WriteStream as TtyWriteStream } from "node:tty";
import { StreamingMarkdownRenderer } from "../markdown.ts";
import {
  extractPromptImages,
  extractPromptResultError,
  handleExtensionUiRequest,
  isFireAndForgetUiMethod,
  type RpcExtensionUIRequest,
} from "../rpc-ui.ts";
import { extractSessionIdFromFile, findSessionFile, readSessionModel, writeStateFile } from "../session.ts";
import {
  ENV_TERM_ACK_FILE,
  ENV_TERM_COMMANDS,
  ENV_TERM_CURRENT_CWD,
  ENV_TERM_CURRENT_ROOT,
  ENV_TERM_CWDS,
  ENV_TERM_EXIT_CODES,
  ENV_TERM_ROOTS,
  ENV_TERM_SEQS,
  ENV_TERM_TIMESTAMPS,
} from "../term-context.ts";
import {
  closeHudPane,
  ensureHudPane,
  findExistingHudPane,
  focusHudPane,
  isInsideTmux,
  normalizeHudAutoOpen,
  normalizeHudAutoclose,
  normalizeHudPosition,
  shouldAutoOpenHud,
  type HudAutoOpenPolicy,
  type HudAutoclosePolicy,
} from "../tmux/layout.ts";
import {
  encodeFrame,
  ensureDaemonDir,
  SCROLLBACK_ENV_KEYS,
  getDaemonLogPath,
  getDaemonSocketPath,
  getDaemonStatusPath,
  isNativePlanPrompt,
  targetFromSnapshot,
  type DaemonClientRequest,
  type DaemonServerFrame,
  type DaemonSnapshot,
  type OmpSpawnOptions,
} from "./protocol.ts";
import { summarizeToolArgs } from "./state.ts";
import { stopAllOrchestration } from "../next/orch-state.ts";
import { parseWorkflowOptions } from "../next/workflow-options.ts";
import { wantsLocalHandoff } from "../next/local-handoff.ts";
import { formatGoalHelp, formatGoalStatus, normalizeGoalRecord } from "../goal.ts";
import { isLiveWorkLabel, paintWorkingLabel, statusShimmerEnabled, STATUS_SWEEP_STEPS } from "../next/status-shimmer.ts";

const RESET = "\x1b[0m";
const DIM_GREY = "\x1b[2;38;5;245m";
const DIM_ITALIC = "\x1b[2;3;38;5;245m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const DIM_RED = "\x1b[2;31m";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const TERM_ENV_KEYS = [
  ENV_TERM_SEQS,
  ENV_TERM_COMMANDS,
  ENV_TERM_EXIT_CODES,
  ENV_TERM_CWDS,
  ENV_TERM_ROOTS,
  ENV_TERM_TIMESTAMPS,
  ENV_TERM_CURRENT_CWD,
  ENV_TERM_CURRENT_ROOT,
  ENV_TERM_ACK_FILE,
];

export type ExecMode = "hybrid" | "split" | "inline";

export function resolveExecMode(
  requested?: string,
  env: Record<string, string | undefined> = process.env,
): ExecMode {
  const raw = (requested || env.OMP_ZSH_EXEC_MODE || "").trim().toLowerCase();
  const inTmux = isInsideTmux(env);
  if (raw === "inline") return "inline";
  if (raw === "split") return inTmux ? "split" : "inline";
  if (raw === "hybrid") return inTmux ? "hybrid" : "inline";
  return inTmux ? "hybrid" : "inline";
}

export class DaemonConnection {
  private readonly socket: Socket;
  private reqSeq = 0;
  private buffer = "";
  private readonly pending = new Map<
    string,
    {
      resolve: (frame: Extract<DaemonServerFrame, { type: "response" }>) => void;
      reject: (err: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly listeners = new Set<(frame: DaemonServerFrame) => void>();
  private closed = false;

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (chunk) => this.onData(chunk.toString("utf8")));
    const handleClose = () => {
      if (this.closed) return;
      this.closed = true;
      for (const [id, p] of this.pending) {
        if (p.timer !== undefined) clearTimeout(p.timer);
        p.reject(new Error("Daemon connection closed"));
        this.pending.delete(id);
      }
      for (const fn of this.listeners) {
        fn({ type: "daemon_shutdown", reason: "socket_closed" });
      }
    };
    socket.on("close", handleClose);
    socket.on("error", handleClose);
  }

  static connect(socketPath: string, timeoutMs = 2000): Promise<DaemonConnection> {
    return new Promise((resolve, reject) => {
      const sock = createConnection(socketPath);
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`Timed out connecting to omp-zshd at ${socketPath}`));
      }, timeoutMs);
      sock.once("connect", () => {
        clearTimeout(timer);
        resolve(new DaemonConnection(sock));
      });
      sock.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  onFrame(fn: (frame: DaemonServerFrame) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    while (true) {
      const nl = this.buffer.indexOf("\n");
      if (nl === -1) break;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let frame: DaemonServerFrame;
      try {
        frame = JSON.parse(line) as DaemonServerFrame;
      } catch {
        continue;
      }
      if (frame.type === "response") {
        const p = this.pending.get(frame.reqId);
        if (p) {
          if (p.timer !== undefined) clearTimeout(p.timer);
          this.pending.delete(frame.reqId);
          p.resolve(frame);
          continue;
        }
      }
      for (const fn of this.listeners) {
        fn(frame);
      }
    }
  }

  request(
    payload: Omit<DaemonClientRequest, "reqId"> & Record<string, unknown>,
    timeoutMs = 15000,
  ): Promise<Extract<DaemonServerFrame, { type: "response" }>> {
    if (this.closed) {
      return Promise.reject(new Error("Daemon connection closed"));
    }
    const reqId = `req-${++this.reqSeq}`;
    const full = { ...payload, reqId } as DaemonClientRequest;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(reqId);
              reject(new Error(`Daemon request timeout: ${full.type}`));
            }, timeoutMs)
          : undefined;
      this.pending.set(reqId, { resolve, reject, timer });
      try {
        this.socket.write(encodeFrame(full));
      } catch (err) {
        if (timer !== undefined) clearTimeout(timer);
        this.pending.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.end();
    } catch {
      // ignore
    }
  }
}

export { targetFromSnapshot };

export async function pingDaemon(socketPath: string): Promise<boolean> {
  if (!existsSync(socketPath)) return false;
  let conn: DaemonConnection | null = null;
  try {
    conn = await DaemonConnection.connect(socketPath, 500);
    const res = await conn.request({ type: "ping" }, 1000);
    return res.ok;
  } catch {
    return false;
  } finally {
    conn?.close();
  }
}

export async function ensureDaemonRunning(
  shellPid: number,
  opts: {
    cwd?: string;
    socketPath?: string;
    statusPath?: string;
    ompBin?: string;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<string> {
  const env = opts.env || process.env;
  ensureDaemonDir(env);
  const socketPath = opts.socketPath || getDaemonSocketPath(shellPid, env);
  const statusPath = opts.statusPath || getDaemonStatusPath(shellPid, env);

  if (await pingDaemon(socketPath)) {
    return socketPath;
  }

  const serverScript = fileURLToPath(new URL("./server.ts", import.meta.url));
  const args = [
    serverScript,
    "--shell-pid",
    String(shellPid),
    "--cwd",
    opts.cwd || process.cwd(),
    "--socket",
    socketPath,
    "--status",
    statusPath,
  ];
  if (opts.ompBin) args.push("--omp-bin", opts.ompBin);

  let logFd: number | "ignore" = "ignore";
  try {
    const logPath = getDaemonLogPath(shellPid, env);
    logFd = openSync(logPath, "a", 0o600);
  } catch {
    logFd = "ignore";
  }

  const child = spawn(process.execPath || "bun", args, {
    cwd: opts.cwd || process.cwd(),
    env: env as NodeJS.ProcessEnv,
    detached: true,
    stdio: ["ignore", "ignore", logFd],
  });
  child.unref();
  if (typeof logFd === "number") {
    try {
      closeSync(logFd);
    } catch {
      // ignore
    }
  }

  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (await pingDaemon(socketPath)) {
      return socketPath;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`omp-zshd failed to start on ${socketPath}`);
}

export type MidTurnKeyAction = "interrupt" | "detach" | "focus_hud";

/**
 * Parses raw `/dev/tty` input during a running turn, supporting legacy Meta/ESC
 * sequences, CSI-u (Kitty keyboard protocol), and xterm `modifyOtherKeys`.
 * Intentionally ignores `Ctrl-B` (tmux prefix), `Ctrl-S` (PTY XOFF), and CSI-u
 * key release events (`:3u`).
 */
export function parseMidTurnKey(chunk: string): MidTurnKeyAction | null {
  if (!chunk) return null;

  // Scan sequence-by-sequence in case multiple events coalesced into one read
  let i = 0;
  while (i < chunk.length) {
    const ch = chunk[i];
    if (ch === "\x03") return "interrupt";

    if (ch === "\x1b") {
      const rest = chunk.slice(i);

      // Kitty can omit the shifted codepoint (::base) or include associated text.
      const csiU = rest.match(/^\x1b\[(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+)(?::(\d+))?)?(?:;[\d:]*)?u/);
      if (csiU) {
        const code = Number.parseInt(csiU[1], 10);
        const baseCode = csiU[3] ? Number.parseInt(csiU[3], 10) : code;
        const mod = csiU[4] ? Number.parseInt(csiU[4], 10) : 1;
        const eventType = csiU[5] ? Number.parseInt(csiU[5], 10) : 1;
        i += csiU[0].length;
        if (eventType === 3) continue; // ignore key release
        const modMask = Math.max(0, mod - 1);
        const hasAlt = (modMask & 2) !== 0;
        const hasCtrl = (modMask & 4) !== 0;
        const isB = code === 98 || code === 66 || baseCode === 98 || baseCode === 66;
        const isI = code === 105 || code === 73 || baseCode === 105 || baseCode === 73;
        const isC = code === 99 || code === 67 || baseCode === 99 || baseCode === 67;
        if (hasCtrl && !hasAlt && isC) return "interrupt";
        if (hasAlt && !hasCtrl && isB) return "detach";
        if (hasAlt && !hasCtrl && isI) return "focus_hud";
        continue;
      }

      // xterm modifyOtherKeys: ESC [ 27 ; <modifier> ; <codepoint> ~
      const mok = rest.match(/^\x1b\[27;(\d+);(\d+)~/);
      if (mok) {
        const mod = Number.parseInt(mok[1], 10);
        const code = Number.parseInt(mok[2], 10);
        i += mok[0].length;
        const modMask = Math.max(0, mod - 1);
        const hasAlt = (modMask & 2) !== 0;
        const hasCtrl = (modMask & 4) !== 0;
        if (hasCtrl && !hasAlt && (code === 99 || code === 67)) return "interrupt";
        if (hasAlt && !hasCtrl && (code === 98 || code === 66)) return "detach";
        if (hasAlt && !hasCtrl && (code === 105 || code === 73)) return "focus_hud";
        continue;
      }

      // Other CSI sequence: skip cleanly so we don't misread trailing letters
      const otherCsi = rest.match(/^\x1b\[[0-9;?]*[ -/]*[@-~]/);
      if (otherCsi) {
        i += otherCsi[0].length;
        continue;
      }

      // Legacy ESC + key (Alt-B / Alt-I)
      if (rest.length >= 2) {
        const next = rest[1];
        // A second escape or interrupt starts a new event, not a Meta chord.
        i += next === "\x1b" || next === "\x03" ? 1 : 2;
        if (next === "b" || next === "B") return "detach";
        if (next === "i" || next === "I") return "focus_hud";
        continue;
      }
    }

    i++;
  }
  return null;
}

// TTY data events are byte chunks, not key events. Retain only an unfinished
// Meta or CSI prefix, briefly, so an old Escape cannot modify a later key.
export class MidTurnKeyReader {
  private prefix = "";
  private expires = 0;

  reset(): void {
    this.prefix = "";
  }

  read(chunk: string, now = performance.now()): MidTurnKeyAction | null {
    if (this.prefix && now < this.expires) chunk = this.prefix + chunk;
    this.reset();
    const esc = chunk.lastIndexOf("\x1b");
    if (esc >= 0 && chunk.length - esc <= 64 && /^\x1b(?:\[[\d:;]*)?$/.test(chunk.slice(esc))) {
      this.prefix = chunk.slice(esc);
      this.expires = now + 250;
      chunk = chunk.slice(0, esc);
    }
    return parseMidTurnKey(chunk);
  }
}

function displayWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) continue;
    // Common wide CJK & emoji ranges
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0x1f300 && cp <= 0x1fbff)
    ) {
      w += 2;
    } else {
      w += 1;
    }
  }
  return w;
}

function sliceToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (displayWidth(text) <= maxWidth) return text;
  if (maxWidth === 1) return "…";
  let out = "";
  let w = 0;
  for (const ch of text) {
    const cw = displayWidth(ch);
    if (w + cw > maxWidth - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

export interface StatusBarFormatOptions {
  cols: number;
  frameChar: string;
  label: string;
  todoBadge?: string;
  hint?: string;
  italic?: boolean;
  shimmerFrame?: number;
}

/**
 * Formats a single-line status bar with the running activity flush-left and the
 * todo + shortcut reminder flush at the right edge of the terminal, never wrapping.
 */
export function formatStatusBarLine(opts: StatusBarFormatOptions): string {
  const usableCols = Math.max(20, opts.cols - 1);
  const cleanLabel = opts.label.replace(/[\r\n\t]+/g, " ").trim();
  const cleanTodo = (opts.todoBadge || "").replace(/[\r\n\t]+/g, " ").trim();
  const cleanHint = (opts.hint || "").replace(/[\r\n\t]+/g, " ").trim();
  const prefix = `${opts.frameChar} `;
  const leftStyle = opts.italic ? DIM_ITALIC : DIM_GREY;

  // Fit right-aligned reminder (todo + shortcut hint) while leaving room for left status
  const minLeftSpace = 12;
  const maxRightBudget = Math.max(0, usableCols - minLeftSpace - 2);
  let right = "";
  const fullRight = [cleanTodo, cleanHint].filter(Boolean).join(" · ");
  if (fullRight && displayWidth(fullRight) <= maxRightBudget) {
    right = fullRight;
  } else if (cleanHint) {
    const shortHint = cleanHint.includes("HUD") ? "Alt-B · Alt-I" : "Alt-B · Alt-I";
    const compactRight = [cleanTodo, shortHint].filter(Boolean).join(" · ");
    if (displayWidth(compactRight) <= maxRightBudget) {
      right = compactRight;
    } else if (cleanTodo && displayWidth(cleanTodo) <= maxRightBudget) {
      right = cleanTodo;
    } else if (displayWidth(shortHint) <= maxRightBudget) {
      right = shortHint;
    } else if (cleanTodo && maxRightBudget >= 6) {
      right = sliceToWidth(cleanTodo, maxRightBudget);
    }
  } else if (cleanTodo && maxRightBudget >= 6) {
    right = sliceToWidth(cleanTodo, maxRightBudget);
  }

  const rightW = displayWidth(right);
  const maxLeftBody = Math.max(
    2,
    usableCols - displayWidth(prefix) - (rightW > 0 ? rightW + 2 : 0),
  );
  const shownLeft = sliceToWidth(cleanLabel, maxLeftBody);
  const shownLabel = opts.shimmerFrame === undefined
    ? shownLeft
    : paintWorkingLabel(shownLeft, opts.shimmerFrame, opts.italic);
  const leftText = `${prefix}${shownLabel}`;
  const leftW = displayWidth(prefix) + displayWidth(shownLeft);

  if (rightW > 0) {
    const pad = Math.max(2, usableCols - leftW - rightW);
    return `\r\x1b[2K${leftStyle}${leftText}${RESET}${" ".repeat(pad)}${DIM_GREY}${right}${RESET}`;
  }
  return `\r\x1b[2K${leftStyle}${leftText}${RESET}`;
}

class AttachSpinner {
  private readonly enabled: boolean;
  private timer: ReturnType<typeof setInterval> | undefined;
  private frame = 0;
  private shimmerFrame = 0;
  private readonly shimmerEnabled: boolean;
  private label = "Working...";
  private todoBadge = "";
  private hint = "";
  private italic = false;
  private active = false;
  private visible = false;
  private suspended = false;
  private muted = false;

  constructor(enabled: boolean, hint = "") {
    this.enabled = enabled;
    this.hint = hint;
    this.shimmerEnabled = statusShimmerEnabled();
  }

  isActive(): boolean {
    return this.active;
  }

  /**
   * Hard-mutes the spinner while an interactive prompt or UI modal owns the
   * active terminal line. State updates (`start`, `update`, `setTodoBadge`) are
   * still recorded so unmuting resumes seamlessly with the latest status.
   */
  setMuted(flag: boolean): void {
    if (this.muted === flag) return;
    this.muted = flag;
    if (flag) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.clearLine();
    } else if (this.enabled && this.active && !this.suspended) {
      this.render();
      this.ensureTimer();
    }
  }

  private ensureTimer(): void {
    if (!this.enabled || this.muted || this.timer) return;
    this.timer = setInterval(() => {
      this.frame = (this.frame + 1) % SPINNER_FRAMES.length;
      this.shimmerFrame = (this.shimmerFrame + 1) % STATUS_SWEEP_STEPS;
      if (!this.suspended && !this.muted) this.render();
    }, 80);
  }

  setSuspended(flag: boolean): void {
    this.suspended = flag;
    if (flag) {
      this.clearLine();
    } else if (this.active && !this.muted) {
      this.render();
    }
  }

  setTodoBadge(badge: string): void {
    this.todoBadge = badge;
    if (this.active && !this.suspended && !this.muted) this.render();
  }

  start(label: string, italic = false): void {
    this.label = label;
    this.italic = italic;
    if (!this.enabled) return;
    this.active = true;
    if (this.muted) return;
    if (!this.suspended) this.render();
    this.ensureTimer();
  }

  update(label: string, italic = false): void {
    this.label = label;
    this.italic = italic;
    if (!this.enabled) return;
    if (!this.active) {
      this.start(label, italic);
      return;
    }
    if (!this.suspended && !this.muted) this.render();
  }

  /** Temporarily clears the footer line without stopping the active spinner timer. */
  clearLine(): void {
    if (this.enabled && this.visible) {
      process.stderr.write("\r\x1b[2K");
      this.visible = false;
    }
  }

  /** Redraws the active footer line immediately (e.g. right after a complete stdout line). */
  redraw(): void {
    if (this.enabled && this.active && !this.muted && !this.suspended) {
      this.render();
    }
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.enabled && (this.active || this.visible)) {
      process.stderr.write("\r\x1b[2K");
    }
    this.active = false;
    this.visible = false;
    this.suspended = false;
  }

  private render(): void {
    if (this.suspended || this.muted) return;
    const cols = process.stderr.columns || 80;
    const line = formatStatusBarLine({
      cols,
      frameChar: SPINNER_FRAMES[this.frame],
      label: this.label,
      todoBadge: this.todoBadge,
      hint: this.hint,
      italic: this.italic,
      shimmerFrame: this.shimmerEnabled && isLiveWorkLabel(this.label) ? this.shimmerFrame : undefined,
    });
    process.stderr.write(line);
    this.visible = true;
  }
}

export interface InlinePromptResult {
  mode: "steer" | "queue" | "btw";
  text: string;
}

export interface InlinePromptInputStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  pause?: () => void;
  resume?: () => void;
  setRawMode?: (mode: boolean) => void;
  destroy?: () => void;
}

export interface InlinePromptOutputStream {
  write(chunk: string): unknown;
  columns?: number;
  destroy?: () => void;
}

const INLINE_PROMPT_PREFIX = "steer (+queue, ;btw, Esc cancel)> ";

/**
 * Manages an interactive mid-turn inline steering prompt on `/dev/tty` that
 * stays pinned below incoming turn output: `withOutput(fn)` cleanly clears the
 * prompt (including wrapped lines), emits the new turn line(s), and immediately
 * repaints the prompt with the user's in-progress text intact.
 */
export class InlinePromptSession {
  private readonly ttyIn: InlinePromptInputStream;
  private readonly ttyOut: InlinePromptOutputStream;
  private readonly owned: boolean;
  private readonly onDataBound: (chunk: Buffer | string) => void;
  private text = "";
  private renderedExtraRows = 0;
  private visible = false;
  private closed = false;
  private resolvePromise!: (val: InlinePromptResult | null) => void;
  readonly promise: Promise<InlinePromptResult | null>;

  constructor(opts: { ttyIn: InlinePromptInputStream; ttyOut: InlinePromptOutputStream; owned?: boolean }) {
    this.ttyIn = opts.ttyIn;
    this.ttyOut = opts.ttyOut;
    this.owned = Boolean(opts.owned);
    this.promise = new Promise<InlinePromptResult | null>((resolve) => {
      this.resolvePromise = resolve;
    });
    this.onDataBound = (chunk: Buffer | string) => this.handleData(chunk);

    try {
      this.ttyIn.setRawMode?.(true);
    } catch {
      // ignore
    }
    this.ttyIn.resume?.();
    this.ttyIn.on("data", this.onDataBound);
    this.render();
  }

  static openDevTty(): InlinePromptSession | null {
    let fdIn: number | null = null;
    let fdOut: number | null = null;
    let ttyIn: TtyReadStream | null = null;
    let ttyOut: TtyWriteStream | null = null;
    try {
      fdIn = openSync("/dev/tty", "r");
      fdOut = openSync("/dev/tty", "w");
      ttyIn = new TtyReadStream(fdIn);
      ttyOut = new TtyWriteStream(fdOut);
      return new InlinePromptSession({ ttyIn, ttyOut, owned: true });
    } catch {
      if (fdIn !== null) closeSync(fdIn);
      if (fdOut !== null) closeSync(fdOut);
    }
    if (process.stdin.isTTY && process.stderr.isTTY) {
      return new InlinePromptSession({
        ttyIn: process.stdin,
        ttyOut: process.stderr,
        owned: false,
      });
    }
    return null;
  }
  isOpen(): boolean {
    return !this.closed;
  }

  getText(): string {
    return this.text;
  }

  clearLine(): void {
    if (!this.visible) return;
    if (this.renderedExtraRows > 0) {
      this.ttyOut.write(`\x1b[${this.renderedExtraRows}A`);
    }
    this.ttyOut.write("\r\x1b[J");
    this.renderedExtraRows = 0;
    this.visible = false;
  }

  render(): void {
    if (this.closed) return;
    if (this.visible && this.renderedExtraRows > 0) {
      this.ttyOut.write(`\x1b[${this.renderedExtraRows}A`);
    }
    this.ttyOut.write(`\r\x1b[J${CYAN}${INLINE_PROMPT_PREFIX}${RESET}${this.text}`);
    const cols = Math.max(20, this.ttyOut.columns || process.stderr.columns || 80);
    const totalCols = INLINE_PROMPT_PREFIX.length + this.text.length;
    this.renderedExtraRows = totalCols > 0 ? Math.floor((totalCols - 1) / cols) : 0;
    this.visible = true;
  }

  /**
   * Runs `emitFn` (writing complete newline-terminated output to stdout/stderr)
   * safely above the inline prompt, then repaints the prompt right underneath.
   */
  withOutput(emitFn: () => void): void {
    if (this.closed) {
      emitFn();
      return;
    }
    this.clearLine();
    emitFn();
    this.render();
  }

  cancel(): void {
    this.finish(null);
  }

  private finish(val: InlinePromptResult | null): void {
    if (this.closed) return;
    this.closed = true;
    this.ttyIn.off("data", this.onDataBound);
    try {
      this.ttyIn.setRawMode?.(false);
    } catch {
      // ignore
    }
    this.ttyIn.pause?.();
    this.clearLine();
    if (this.owned) {
      this.ttyIn.destroy?.();
      this.ttyOut.destroy?.();
    }
    this.resolvePromise(val);
  }

  private handleData(chunk: Buffer | string): void {
    if (this.closed) return;
    const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (str === "\x1b" || str === "\x03") {
      this.finish(null);
      return;
    }
    // Ignore escape sequences (arrow keys, Alt-key chords, mouse reports, etc.)
    if (str.startsWith("\x1b")) {
      return;
    }
    for (const ch of str) {
      const code = ch.charCodeAt(0);
      if (code === 13 || code === 10) {
        const trimmed = this.text.trim();
        if (!trimmed) {
          this.finish(null);
          return;
        }
        if (trimmed.startsWith("+ ")) {
          this.finish({ mode: "queue", text: trimmed.slice(2).trim() });
        } else if (trimmed.startsWith("; ")) {
          this.finish({ mode: "btw", text: trimmed.slice(2).trim() });
        } else {
          this.finish({ mode: "steer", text: trimmed });
        }
        return;
      }
      if (code === 127 || code === 8) {
        this.text = this.text.slice(0, -1);
        continue;
      }
      if (code === 21) {
        this.text = "";
        continue;
      }
      if (code === 23) {
        this.text = this.text.replace(/\S+\s*$/, "");
        continue;
      }
      if (code < 32) continue;
      this.text += ch;
    }
    this.render();
  }
}

interface AttachOptions {
  conn: DaemonConnection;
  shellPid: number;
  socketPath: string;
  execMode: ExecMode;
  tmuxTodoPolicy: HudAutoOpenPolicy;
  autoclose: HudAutoclosePolicy;
  stateFile?: string;
  replay?: boolean;
  initialPromptId?: string;
  onReadyToSubmit?: () => Promise<{ promptId?: string; agentInvoked?: boolean; error?: string }>;
}

async function runAttachLoop(opts: AttachOptions): Promise<number> {
  const { conn, shellPid, socketPath, execMode, tmuxTodoPolicy, autoclose } = opts;
  const isStdoutTTY = Boolean(process.stdout.isTTY);
  const isStderrTTY = Boolean(process.stderr.isTTY);
  const showFullThinking = process.env.OMP_ZSH_SHOW_THINKING === "1";
  const inTmux = isInsideTmux();
  const autoDelayMs = Number.parseInt(process.env.OMP_ZSH_TMUX_AUTO_DELAY_MS || "1500", 10) || 1500;

  const hint = isStderrTTY
    ? inTmux && execMode === "hybrid"
      ? "Alt-B detach · Alt-I HUD"
      : "Alt-B detach · Alt-I steer"
    : "";
  const spinner = new AttachSpinner(isStderrTTY, hint);
  const renderer = new StreamingMarkdownRenderer({ isTTY: isStdoutTTY });

  let emittedText = false;
  let lastStdoutEndedWithNewline = true;
  let printedError = false;
  let thinkingLineBuf = "";
  let inThinkingStream = false;
  let detached = false;
  let interrupted = false;
  let sigintCount = 0;
  let exitCode = 0;
  let hudOpened = false;
  let hudPaneId: string | undefined;
  let latestSnapshot: DaemonSnapshot | undefined;
  let turnStartMs = Date.now();
  let lastPrintedTodoDone = -1;
  let lastPrintedTodoTotal = -1;
  let autoOpenTimer: ReturnType<typeof setTimeout> | undefined;
  let inlinePromptActive = false;
  let activeInlinePrompt: InlinePromptSession | null = null;
  let deferredStdoutBuf = "";
  let deferredThinkingBuf = "";
  let deferredBtwBuf = "";
  let turnEnded = false;
  let finalStateWritten = false;

  const activeUiAborts = new Map<string, AbortController>();
  let uiChain: Promise<void> = Promise.resolve();
  let inUiModal = false;

  const ensureCleanStderrLine = () => {
    spinner.clearLine();
    if (emittedText && !lastStdoutEndedWithNewline) {
      process.stdout.write("\n");
      lastStdoutEndedWithNewline = true;
    }
    spinner.setSuspended(false);
  };

  const writeStderrLineSafe = (line: string) => {
    if (!line) return;
    if (activeInlinePrompt && activeInlinePrompt.isOpen()) {
      activeInlinePrompt.withOutput(() => {
        process.stderr.write(line);
      });
      return;
    }
    ensureCleanStderrLine();
    process.stderr.write(line);
  };

  const writeStdoutDirect = (text: string) => {
    if (!text) return;
    const wasActive = spinner.isActive();
    if (wasActive) spinner.clearLine();
    process.stdout.write(text);
    emittedText = true;
    lastStdoutEndedWithNewline = text.endsWith("\n");
    spinner.setSuspended(!lastStdoutEndedWithNewline);
    if (wasActive && lastStdoutEndedWithNewline && !detached && !interrupted && !inUiModal && !inlinePromptActive) {
      spinner.redraw();
    }
  };

  const writeStdout = (text: string) => {
    if (!text) return;
    if (activeInlinePrompt && activeInlinePrompt.isOpen()) {
      deferredStdoutBuf += text;
      const lastNl = deferredStdoutBuf.lastIndexOf("\n");
      if (lastNl !== -1) {
        const complete = deferredStdoutBuf.slice(0, lastNl + 1);
        deferredStdoutBuf = deferredStdoutBuf.slice(lastNl + 1);
        activeInlinePrompt.withOutput(() => {
          process.stdout.write(complete);
        });
        emittedText = true;
        lastStdoutEndedWithNewline = true;
      }
      return;
    }
    writeStdoutDirect(text);
  };

  const flushDeferredOutput = () => {
    if (deferredThinkingBuf && isStderrTTY) {
      const t = deferredThinkingBuf;
      deferredThinkingBuf = "";
      process.stderr.write(`${DIM_ITALIC}${t}${RESET}`);
    }
    if (deferredBtwBuf) {
      const b = deferredBtwBuf;
      deferredBtwBuf = "";
      process.stderr.write(`${CYAN}${b}${RESET}`);
    }
    if (deferredStdoutBuf) {
      const s = deferredStdoutBuf;
      deferredStdoutBuf = "";
      writeStdoutDirect(s);
    }
  };
  const maybeOpenHud = (force = false): string | undefined => {
    if (!inTmux || execMode !== "hybrid") return undefined;
    if (!force && tmuxTodoPolicy === "off") return undefined;
    if (hudOpened && hudPaneId) return hudPaneId;
    const pane = ensureHudPane({
      shellPid,
      socketPath,
      streamMode: false,
      autoclose,
    });
    if (pane) {
      hudOpened = true;
      hudPaneId = pane;
      void conn.request({ type: "set_hud_pane", paneId: pane }).catch(() => {});
    }
    return pane || undefined;
  };

  const updateTodoVisuals = (snap: DaemonSnapshot) => {
    latestSnapshot = snap;
    if (snap.hudPaneId) {
      hudPaneId = snap.hudPaneId;
      hudOpened = true;
    }
    if (snap.todoTotal > 0) {
      const icon = snap.todoDone >= snap.todoTotal ? "✓" : "☐";
      const activeText = snap.todoActive ? ` ${snap.todoActive.slice(0, 32)}` : "";
      spinner.setTodoBadge(`${icon} ${snap.todoDone}/${snap.todoTotal}${activeText}`);
      // In inline (non-tmux) mode, emit subtle progress transitions on stderr
      if (
        (execMode === "inline" || !hudOpened) &&
        isStderrTTY &&
        (snap.todoDone !== lastPrintedTodoDone || snap.todoTotal !== lastPrintedTodoTotal)
      ) {
        lastPrintedTodoDone = snap.todoDone;
        lastPrintedTodoTotal = snap.todoTotal;
        const label = snap.todoActive ? ` · ${snap.todoActive}` : "";
        writeStderrLineSafe(`${DIM_GREY}  ${icon} todos ${snap.todoDone}/${snap.todoTotal}${label}${RESET}\n`);
        if (snap.status === "running") spinner.start(snap.activityLabel || "Working...", snap.activityItalic);
      }
    } else {
      spinner.setTodoBadge("");
    }

    if (
      inTmux &&
      execMode === "hybrid" &&
      !hudOpened &&
      shouldAutoOpenHud(tmuxTodoPolicy, snap, Date.now() - turnStartMs, autoDelayMs)
    ) {
      maybeOpenHud();
    }
  };

  // Raw-mode TTY key listener for Alt-B (detach), Alt-I (HUD/inline steer), Ctrl-C (abort)
  let ttyFd: number | null = null;
  let ttyIn: (TtyReadStream | typeof process.stdin) | null = null;
  let ttyOwned = false;
  const keys = new MidTurnKeyReader();
  const pauseTtyKeys = () => {
    keys.reset();
    if (!ttyIn) return;
    ttyIn.off("data", onTtyKey);
    try {
      ttyIn.setRawMode?.(false);
    } catch {
      // ignore
    }
    ttyIn.pause();
  };
  const resumeTtyKeys = () => {
    if (!ttyIn || detached || inUiModal || inlinePromptActive) return;
    try {
      ttyIn.setRawMode?.(true);
    } catch {
      // ignore
    }
    ttyIn.resume();
    ttyIn.on("data", onTtyKey);
  };
  const closeTtyKeys = () => {
    if (ttyIn) {
      pauseTtyKeys();
      if (ttyOwned) {
        (ttyIn as TtyReadStream).destroy();
      }
      ttyIn = null;
      ttyOwned = false;
    }
    if (ttyFd !== null) {
      try {
        closeSync(ttyFd);
      } catch {
        // ignore
      }
      ttyFd = null;
    }
  };

  let finishLoop!: (code: number) => void;
  const donePromise = new Promise<number>((resolve) => {
    finishLoop = resolve;
  });

  const handleDetach = () => {
    if (detached) return;
    detached = true;
    if (activeInlinePrompt) {
      activeInlinePrompt.cancel();
      activeInlinePrompt = null;
      inlinePromptActive = false;
    }
    spinner.setMuted(false);
    spinner.stop();
    flushDeferredOutput();
    const flushed = renderer.flush();
    if (flushed) writeStdoutDirect(flushed);
    if (emittedText && !lastStdoutEndedWithNewline) process.stdout.write("\n");
    for (const ctrl of activeUiAborts.values()) ctrl.abort();
    activeUiAborts.clear();
    if (isStderrTTY) {
      process.stderr.write(
        `${DIM_GREY}⏻ Detached (turn still running · ': <msg>' steers · ':q <msg>' queues · ':watch' re-attaches · ':abort' stops)${RESET}\n`,
      );
    }
    finishLoop(0);
  };

  const handleInterrupt = () => {
    sigintCount++;
    interrupted = true;
    if (activeInlinePrompt) {
      activeInlinePrompt.cancel();
      activeInlinePrompt = null;
      inlinePromptActive = false;
    }
    spinner.setMuted(false);
    spinner.stop();
    flushDeferredOutput();
    for (const ctrl of activeUiAborts.values()) ctrl.abort();
    activeUiAborts.clear();
    if (sigintCount === 1) {
      void conn.request({ type: "abort", target: targetFromSnapshot(latestSnapshot) }).catch(() => {});
      if (isStderrTTY) {
        process.stderr.write(`${DIM_GREY}Aborting turn… (Ctrl-C again to detach)${RESET}\n`);
      }
    } else {
      finishLoop(130);
    }
  };

  const handleAltI = async () => {
    if (inTmux && execMode === "hybrid") {
      const pane = maybeOpenHud(true);
      if (pane) {
        focusHudPane(shellPid, pane);
        return;
      }
    }
    if (inlinePromptActive || inUiModal || detached || turnEnded) return;
    inlinePromptActive = true;
    pauseTtyKeys();
    spinner.setMuted(true);
    const flushed = renderer.flush();
    if (flushed) writeStdoutDirect(flushed);
    if (emittedText && !lastStdoutEndedWithNewline) {
      process.stdout.write("\n");
      lastStdoutEndedWithNewline = true;
      spinner.setSuspended(false);
    }
    const promptSession = InlinePromptSession.openDevTty();
    if (!promptSession) {
      inlinePromptActive = false;
      spinner.setMuted(false);
      if (!detached && !turnEnded) resumeTtyKeys();
      return;
    }
    activeInlinePrompt = promptSession;
    try {
      const entry = await promptSession.promise;
      activeInlinePrompt = null;
      inlinePromptActive = false;
      if (entry && entry.text) {
        if (entry.mode === "queue") {
          await conn.request({ type: "follow_up", message: entry.text, target: targetFromSnapshot(latestSnapshot) });
          process.stderr.write(`${DIM_GREY}  + Queued follow-up: ${entry.text}${RESET}\n`);
        } else if (entry.mode === "btw") {
          await conn.request({ type: "btw", question: entry.text, target: targetFromSnapshot(latestSnapshot) });
          process.stderr.write(`${DIM_GREY}  ; Sent /btw: ${entry.text}${RESET}\n`);
        } else {
          await conn.request({ type: "steer", message: entry.text, target: targetFromSnapshot(latestSnapshot) });
          process.stderr.write(`${DIM_GREY}  ↪ Steered: ${entry.text}${RESET}\n`);
        }
      }
    } catch (err) {
      activeInlinePrompt = null;
      inlinePromptActive = false;
      process.stderr.write(`${RED}${err instanceof Error ? err.message : String(err)}${RESET}\n`);
    } finally {
      activeInlinePrompt = null;
      inlinePromptActive = false;
      flushDeferredOutput();
      spinner.setMuted(false);
      if (!detached && !turnEnded) {
        resumeTtyKeys();
        if (!spinner.isActive()) {
          spinner.start(latestSnapshot?.activityLabel || "Working...", latestSnapshot?.activityItalic);
        } else {
          spinner.redraw();
        }
      }
    }
  };
  const onTtyKey = (chunk: Buffer) => {
    if (inUiModal || inlinePromptActive || detached) return;
    const action = keys.read(chunk.toString("utf8"));
    if (action === "interrupt") {
      handleInterrupt();
      return;
    }
    if (action === "detach") {
      handleDetach();
      return;
    }
    if (action === "focus_hud") {
      void handleAltI();
    }
  };

  if (isStderrTTY) {
    if (process.stdin.isTTY) {
      ttyIn = process.stdin;
      ttyOwned = false;
      resumeTtyKeys();
    } else {
      try {
        ttyFd = openSync("/dev/tty", "r");
        ttyIn = new TtyReadStream(ttyFd);
        ttyOwned = true;
        resumeTtyKeys();
      } catch {
        closeTtyKeys();
      }
    }
  }

  const onSigint = () => handleInterrupt();
  process.on("SIGINT", onSigint);

  const handleUiParked = (req: RpcExtensionUIRequest) => {
    if (detached) return;
    uiChain = uiChain.then(async () => {
      if (detached) return;
      const claimResp = await conn
        .request({ type: "ui_claim", requestId: req.id }, 5000)
        .catch(() => null);
      if (!claimResp || !claimResp.ok || !claimResp.data?.granted) {
        return;
      }
      const ctrl = new AbortController();
      activeUiAborts.set(req.id, ctrl);
      inUiModal = true;
      pauseTtyKeys();
      spinner.setMuted(true);
      const flushed = renderer.flush();
      if (flushed) writeStdoutDirect(flushed);

      try {
        const resp = await handleExtensionUiRequest(req, { signal: ctrl.signal });
        if (resp && !ctrl.signal.aborted && !detached) {
          await conn.request({ type: "ui_response", requestId: req.id, response: resp }, 10000);
        } else {
          await conn.request({ type: "ui_release", requestId: req.id }, 3000).catch(() => {});
        }
      } catch {
        await conn.request({ type: "ui_release", requestId: req.id }, 3000).catch(() => {});
      } finally {
        activeUiAborts.delete(req.id);
        inUiModal = false;
        spinner.setMuted(false);
        if (!detached && !interrupted && !turnEnded) {
          resumeTtyKeys();
          if (!spinner.isActive()) {
            spinner.start(latestSnapshot?.activityLabel || "Working...", latestSnapshot?.activityItalic);
          } else {
            spinner.redraw();
          }
        }
      }
    });
  };

  const handleRpcEvent = (obj: Record<string, unknown>) => {
    const type = obj.type;

    if (type === "command_output") {
      const text =
        typeof obj.output === "string"
          ? obj.output
          : typeof obj.text === "string"
            ? obj.text
            : typeof obj.content === "string"
              ? obj.content
              : "";
      if (text) {
        spinner.stop();
        const flushed = renderer.flush();
        if (flushed) writeStdout(flushed);
        writeStdout(text.endsWith("\n") ? text : `${text}\n`);
      }
      return;
    }

    if (type === "extension_ui_request" && isFireAndForgetUiMethod(String(obj.method || ""))) {
      if (obj.source === "kibitzer" && obj.method === "notify") {
        writeStderrLineSafe(`${DIM_GREY}${obj.message}${RESET}\n`);
        return;
      }
      void handleExtensionUiRequest(obj as unknown as RpcExtensionUIRequest);
      return;
    }

    if (type === "message_end") {
      const msg = obj.message as Record<string, unknown> | undefined;
      if (msg && msg.role === "assistant" && msg.stopReason === "error" && typeof msg.errorMessage === "string") {
        const flushed = renderer.flush();
        if (flushed) writeStdout(flushed);
        spinner.stop();
        writeStderrLineSafe(`${RED}${msg.errorMessage}${RESET}\n`);
        printedError = true;
      }
      return;
    }

    if (type === "message_update") {
      const ev = obj.assistantMessageEvent as Record<string, unknown> | undefined;
      if (!ev) return;
      const et = ev.type;
      if (et === "thinking_start") {
        thinkingLineBuf = "";
        if (showFullThinking && isStderrTTY) {
          spinner.stop();
          inThinkingStream = true;
          writeStderrLineSafe(`${DIM_ITALIC}Thinking…\n${RESET}`);
        } else {
          spinner.update("Thinking...", true);
        }
      } else if (et === "thinking_delta" && typeof ev.delta === "string") {
        if (showFullThinking && isStderrTTY) {
          if (activeInlinePrompt && activeInlinePrompt.isOpen()) {
            deferredThinkingBuf += ev.delta;
            const lastNl = deferredThinkingBuf.lastIndexOf("\n");
            if (lastNl !== -1) {
              const complete = deferredThinkingBuf.slice(0, lastNl + 1);
              deferredThinkingBuf = deferredThinkingBuf.slice(lastNl + 1);
              writeStderrLineSafe(`${DIM_ITALIC}${complete}${RESET}`);
            }
          } else {
            process.stderr.write(`${DIM_ITALIC}${ev.delta}${RESET}`);
          }
        } else {
          thinkingLineBuf += ev.delta;
          const lines = thinkingLineBuf.split("\n");
          for (let i = lines.length - 1; i >= 0; i--) {
            const candidate = lines[i].replace(/\*\*/g, "").trim();
            if (candidate.length >= 4) {
              spinner.update(`Thinking: ${candidate}`, true);
              break;
            }
          }
          if (thinkingLineBuf.length > 2048) thinkingLineBuf = thinkingLineBuf.slice(-512);
        }
      } else if (et === "thinking_end") {
        if (inThinkingStream && isStderrTTY) {
          if (activeInlinePrompt && activeInlinePrompt.isOpen()) {
            const rem = deferredThinkingBuf;
            deferredThinkingBuf = "";
            writeStderrLineSafe(`${DIM_ITALIC}${rem}${RESET}\n`);
          } else {
            process.stderr.write("\n");
          }
          inThinkingStream = false;
        }
        spinner.update("Working...");
      } else if (et === "toolcall_start") {
        if (inThinkingStream && isStderrTTY) {
          if (activeInlinePrompt && activeInlinePrompt.isOpen()) {
            const rem = deferredThinkingBuf;
            deferredThinkingBuf = "";
            writeStderrLineSafe(`${DIM_ITALIC}${rem}${RESET}\n`);
          } else {
            process.stderr.write("\n");
          }
          inThinkingStream = false;
        }
        spinner.update("Preparing tool...");
      } else if (et === "text_start") {
        if (inThinkingStream && isStderrTTY) {
          if (activeInlinePrompt && activeInlinePrompt.isOpen()) {
            const rem = deferredThinkingBuf;
            deferredThinkingBuf = "";
            writeStderrLineSafe(`${DIM_ITALIC}${rem}${RESET}\n`);
          } else {
            process.stderr.write("\n");
          }
          inThinkingStream = false;
        }
        spinner.update("Responding...");
      } else if (et === "text_delta" && typeof ev.delta === "string") {
        const chunk = renderer.push(ev.delta);
        if (chunk) writeStdout(chunk);
      }
      return;
    }

    if (type === "tool_execution_start") {
      const toolName = typeof obj.toolName === "string" ? obj.toolName : "tool";
      const summary = summarizeToolArgs(toolName, obj.args);
      const flushed = renderer.flush();
      if (flushed) writeStdout(flushed);
      spinner.stop();
      if (isStderrTTY) {
        const detail = summary ? `  ${summary}` : "";
        writeStderrLineSafe(`${DIM_GREY}  ↳ ${toolName}${detail}${RESET}\n`);
      }
      spinner.start(`Running ${toolName}...`);
      return;
    }

    if (type === "tool_execution_end") {
      const toolName = typeof obj.toolName === "string" ? obj.toolName : "tool";
      if (obj.isError === true && isStderrTTY) {
        spinner.stop();
        writeStderrLineSafe(`${DIM_RED}  ✗ ${toolName} failed${RESET}\n`);
      }
      spinner.start("Working...");
      return;
    }

    if (type === "btw_delta" && typeof obj.delta === "string") {
      spinner.stop();
      if (activeInlinePrompt && activeInlinePrompt.isOpen()) {
        deferredBtwBuf += obj.delta;
        const lastNl = deferredBtwBuf.lastIndexOf("\n");
        if (lastNl !== -1) {
          const complete = deferredBtwBuf.slice(0, lastNl + 1);
          deferredBtwBuf = deferredBtwBuf.slice(lastNl + 1);
          writeStderrLineSafe(`${CYAN}${complete}${RESET}`);
        }
      } else {
        process.stderr.write(`${CYAN}${obj.delta}${RESET}`);
      }
      return;
    }
    if (type === "btw_record") {
      const rec = obj.record as Record<string, unknown> | undefined;
      if (rec?.status === "complete") {
        if (activeInlinePrompt && activeInlinePrompt.isOpen()) {
          const rem = deferredBtwBuf;
          deferredBtwBuf = "";
          writeStderrLineSafe(`${CYAN}${rem}${RESET}\n`);
        } else {
          process.stderr.write("\n");
        }
        spinner.start(latestSnapshot?.activityLabel || "Working...", latestSnapshot?.activityItalic);
      }
      return;
    }

    if (type === "agent_end") {
      spinner.stop();
    }
  };

  let targetPromptId = opts.initialPromptId;

  const unsub = conn.onFrame((frame) => {
    if (detached) return;

    if (frame.type === "snapshot" || frame.type === "state_update") {
      updateTodoVisuals(frame.snapshot);
      if (frame.snapshot.status === "running" && frame.snapshot.activityLabel.startsWith("Retrying")) {
        spinner.update(frame.snapshot.activityLabel, frame.snapshot.activityItalic);
      }
      return;
    }
    if (frame.type === "rpc_event") {
      handleRpcEvent(frame.event);
      return;
    }
    if (frame.type === "ui_request_parked") {
      handleUiParked(frame.request);
      return;
    }
    if (frame.type === "ui_request_cancelled") {
      const ctrl = activeUiAborts.get(frame.requestId);
      if (ctrl) {
        ctrl.abort();
        activeUiAborts.delete(frame.requestId);
      }
      return;
    }
    if (frame.type === "turn_ended") {
      if (targetPromptId && frame.promptId && frame.promptId !== targetPromptId) {
        return;
      }
      if (!frame.sessionSettled) return;
      turnEnded = true;
      let unsentDraft = "";
      if (activeInlinePrompt) {
        unsentDraft = activeInlinePrompt.getText().trim();
        activeInlinePrompt.cancel();
        activeInlinePrompt = null;
        inlinePromptActive = false;
      }
      spinner.setMuted(false);
      spinner.stop();
      flushDeferredOutput();
      const tail = renderer.flush();
      if (tail) writeStdoutDirect(tail);
      if (unsentDraft && isStderrTTY) {
        ensureCleanStderrLine();
        process.stderr.write(`${DIM_GREY}  (turn ended while composing steer: ${unsentDraft})${RESET}\n`);
      }
      if (frame.status === "error" && frame.error && !printedError) {
        process.stderr.write(`${RED}${frame.error}${RESET}\n`);
        printedError = true;
      }
      if (opts.stateFile && frame.sessionId) {
        writeStateFile(opts.stateFile, {
          sessionId: frame.sessionId,
          sessionFile: frame.sessionFile,
          model: frame.model,
          predictionPending: frame.predictionPending,
        });
        finalStateWritten = true;
      }
      exitCode = frame.status === "aborted" ? 130 : frame.status === "error" ? 1 : 0;
      finishLoop(exitCode);
      return;
    }
    if (frame.type === "daemon_shutdown") {
      turnEnded = true;
      if (activeInlinePrompt) {
        activeInlinePrompt.cancel();
        activeInlinePrompt = null;
        inlinePromptActive = false;
      }
      spinner.setMuted(false);
      spinner.stop();
      flushDeferredOutput();
      finishLoop(interrupted ? 130 : 0);
    }
  });

  try {
    await conn.request({
      type: "subscribe",
      replay: Boolean(opts.replay),
      role: opts.replay ? "watch" : "attach",
    });

    if (opts.onReadyToSubmit) {
      turnStartMs = Date.now();
      spinner.start("Working...");
      if (inTmux && execMode === "hybrid" && tmuxTodoPolicy === "always") {
        maybeOpenHud();
      } else if (inTmux && execMode === "hybrid" && tmuxTodoPolicy === "auto") {
        autoOpenTimer = setTimeout(() => {
          if (!detached && !hudOpened) {
            maybeOpenHud();
          }
        }, autoDelayMs);
      }

      const subRes = await opts.onReadyToSubmit();
      if (subRes.error) {
        spinner.stop();
        process.stderr.write(`${RED}${subRes.error}${RESET}\n`);
        return 1;
      }
      if (subRes.promptId) targetPromptId = subRes.promptId;
      if (subRes.agentInvoked === false) {
        spinner.stop();
        return 0;
      }
    } else {
      // `:watch` mode: if daemon is already idle, print status and return immediately
      const snapRes = await conn.request({ type: "get_snapshot" });
      const snap = snapRes.ok ? (snapRes.data?.snapshot as DaemonSnapshot | undefined) : undefined;
      if (snap) updateTodoVisuals(snap);
      if (snap && snap.status !== "running") {
        spinner.stop();
        if (!emittedText) {
          process.stderr.write(`${DIM_GREY}No active turn running (status: ${snap.status}).${RESET}\n`);
        }
        return 0;
      }
      spinner.start(snap?.activityLabel || "Watching active turn...");
    }

    const code = await donePromise;
    // A throttled snapshot can still describe the pre-fallback model at turn_ended.
    if (opts.stateFile && !finalStateWritten) {
      let snapForState = latestSnapshot;
      if (!snapForState?.sessionId || !snapForState?.sessionFile) {
        const fresh = await conn.request({ type: "get_snapshot" }, 2000).catch(() => null);
        if (fresh?.ok && fresh.data?.snapshot) {
          snapForState = fresh.data.snapshot as DaemonSnapshot;
        }
      }
      if (snapForState?.sessionId) {
        writeStateFile(opts.stateFile, {
          sessionId: snapForState.sessionId,
          sessionFile: snapForState.sessionFile,
          model: snapForState.model,
        });
      }
    }
    return code;
  } finally {
    if (autoOpenTimer) clearTimeout(autoOpenTimer);
    unsub();
    if (activeInlinePrompt) {
      activeInlinePrompt.cancel();
      activeInlinePrompt = null;
      inlinePromptActive = false;
    }
    closeTtyKeys();
    for (const ctrl of activeUiAborts.values()) ctrl.abort();
    activeUiAborts.clear();
    await uiChain;
    spinner.setMuted(false);
    spinner.stop();
    flushDeferredOutput();
    process.off("SIGINT", onSigint);
    const tail = renderer.flush();
    if (tail) writeStdoutDirect(tail);
    if (emittedText && !lastStdoutEndedWithNewline) {
      process.stdout.write("\n");
    }
  }
}

function collectTermContextEnv(env: Record<string, string | undefined> = process.env): Record<string, string> | undefined {
  if (!env[ENV_TERM_COMMANDS]) return undefined;
  const out: Record<string, string> = {};
  for (const k of TERM_ENV_KEYS) {
    if (env[k] !== undefined) out[k] = env[k]!;
  }
  return out;
}

function collectScrollbackEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SCROLLBACK_ENV_KEYS) {
    const value = process.env[key];
    if (value) out[key] = value;
  }
  return out;
}

async function cmdSubmit(argv: string[]): Promise<number> {
  let shellPid = Number.parseInt(process.env.OMP_ZSH_OWNER_PID || String(process.ppid), 10);
  let socketPath = "";
  let stateFile: string | undefined;
  let promptFile: string | undefined;
  let execModeArg: string | undefined;
  let tmuxTodoArg: string | undefined;
  let autocloseArg: string | undefined;
  const spawnOpts: OmpSpawnOptions = { cwd: process.cwd(), addDirs: [] };
  const positional: string[] = [];
  let afterDash = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (afterDash) {
      positional.push(a);
      continue;
    }
    if (a === "--") afterDash = true;
    else if (a === "--shell-pid" && i + 1 < argv.length) shellPid = Number.parseInt(argv[++i], 10);
    else if (a === "--socket" && i + 1 < argv.length) socketPath = argv[++i];
    else if (a === "--state-file" && i + 1 < argv.length) stateFile = argv[++i];
    else if (a === "--prompt-file" && i + 1 < argv.length) promptFile = argv[++i];
    else if (a === "--exec-mode" && i + 1 < argv.length) execModeArg = argv[++i];
    else if (a === "--tmux-todo" && i + 1 < argv.length) tmuxTodoArg = argv[++i];
    else if (a === "--autoclose" && i + 1 < argv.length) autocloseArg = argv[++i];
    else if (a === "--cwd" && i + 1 < argv.length) spawnOpts.cwd = argv[++i];
    else if (a === "--session" && i + 1 < argv.length) spawnOpts.sessionId = argv[++i];
    else if (a === "--model" && i + 1 < argv.length) spawnOpts.model = argv[++i];
    else if (a === "--fallback-model" && i + 1 < argv.length) (spawnOpts.fallbackModels ??= []).push(argv[++i]!);
    else if (a === "--thinking" && i + 1 < argv.length) spawnOpts.thinking = argv[++i];
    else if (a === "--approval-mode" && i + 1 < argv.length) spawnOpts.approvalMode = argv[++i];
    else if (a === "--tools" && i + 1 < argv.length) spawnOpts.tools = argv[++i];
    else if (a === "--skills" && i + 1 < argv.length) spawnOpts.skills = argv[++i];
    else if (a === "--service-tier" && i + 1 < argv.length) spawnOpts.serviceTier = argv[++i];
    else if (a === "--add-dir" && i + 1 < argv.length) spawnOpts.addDirs!.push(argv[++i]);
    else if (a === "--system-prompt" && i + 1 < argv.length) spawnOpts.systemPrompt = argv[++i];
    else if (a === "--append-system-prompt" && i + 1 < argv.length) spawnOpts.appendSystemPrompt = argv[++i];
    else if (a === "--allow-home") spawnOpts.allowHome = true;
    else if (a === "--advisor") spawnOpts.advisor = true;
    else if (a === "--prewalk") spawnOpts.prewalk = true;
    else if (a === "--prewalk-into" && i + 1 < argv.length) {
      spawnOpts.prewalk = true;
      spawnOpts.prewalkInto = argv[++i];
    } else if (a === "--plan-yolo") spawnOpts.planYolo = true;
    else if (a === "--plan-yolo-into" && i + 1 < argv.length) {
      spawnOpts.planYolo = true;
      spawnOpts.planYoloInto = argv[++i];
    } else {
      positional.push(a);
    }
  }

  let prompt = positional.join(" ");
  if (promptFile && !prompt) {
    prompt = readFileSync(promptFile, "utf8");
  }
  if (!prompt.trim()) return 0;

  spawnOpts.termContextEnv = collectTermContextEnv();
  spawnOpts.scrollbackEnv = collectScrollbackEnv();
  spawnOpts.teamTools = process.env.OMP_ZSH_TEAM === "1";
  spawnOpts.kibitzer = process.env.OMP_ZSH_KIBITZER === "1";
  spawnOpts.predictNext = process.env.OMP_ZSH_PREDICT_NEXT !== "0";
  const sock = await ensureDaemonRunning(shellPid, {
    cwd: spawnOpts.cwd,
    socketPath: socketPath || undefined,
  });

  const conn = await DaemonConnection.connect(sock);
  try {
    const snapRes = await conn.request({ type: "get_snapshot" });
    const snap = snapRes.ok ? (snapRes.data?.snapshot as DaemonSnapshot | undefined) : undefined;
    if (!snap) {
      process.stderr.write("Could not read the active session. Refresh state before submitting.\n");
      return 1;
    }
    const nativePlan = isNativePlanPrompt(prompt);
    if (nativePlan && typeof snap.planModeEnabled !== "boolean") {
      process.stderr.write("This daemon does not support native plan mode. Restart omp-zshd.\n");
      return 1;
    }
    const { message, images } = nativePlan ? { message: prompt, images: [] } : extractPromptImages(prompt, spawnOpts.cwd);

    // Steer carries only text and images. Never discard launch-time restrictions.
    const target = targetFromSnapshot(snap);
    if (snap.status === "running") {
      if (nativePlan) {
        process.stderr.write("Cannot send /plan while a turn is running. Wait for it to finish or use :abort.\n");
        return 1;
      }
      if (spawnOpts.tools || spawnOpts.skills || spawnOpts.systemPrompt || spawnOpts.appendSystemPrompt ||
          spawnOpts.approvalMode || spawnOpts.prewalk || spawnOpts.planYolo || spawnOpts.advisor ||
          spawnOpts.thinking || (spawnOpts.sessionId && spawnOpts.sessionId !== snap.sessionId)) {
        process.stderr.write("Cannot change the actor or launch options by steering a running turn. Wait for it to finish or use :0 for a separate session.\n");
        return 1;
      }
      const steerRes = await conn.request({
        type: "steer",
        message,
        images: images.length > 0 ? images : undefined,
        target,
      });
      if (!steerRes.ok) {
        process.stderr.write(`${RED}${steerRes.error}${RESET}\n`);
        return 1;
      }
      if (stateFile && snap.sessionId) {
        writeStateFile(stateFile, {
          sessionId: snap.sessionId,
          sessionFile: snap.sessionFile,
          model: snap.model,
        });
      }
      process.stderr.write(`${DIM_GREY}↪ Steered active turn (':q <msg>' queues follow-up · ':watch' attaches)${RESET}\n`);
      return 0;
    }

    // Mode changes only produce command_output + a prompt ACK, not a turn for the HUD.
    const execMode = nativePlan && /^\/plan(?:[\s:]+(?:on|off))?\s*$/i.test(message) ? "inline" : resolveExecMode(execModeArg);
    const tmuxTodoPolicy = normalizeHudAutoOpen(tmuxTodoArg || process.env.OMP_ZSH_TMUX_TODO);
    const autoclose = normalizeHudAutoclose(autocloseArg || process.env.OMP_ZSH_TMUX_TODO_AUTOCLOSE);

    if (execMode === "split" && isInsideTmux()) {
      const hudPane = ensureHudPane({
        shellPid,
        socketPath: sock,
        streamMode: true,
        autoclose,
      });
      if (hudPane) {
        await conn.request({ type: "set_hud_pane", paneId: hudPane }).catch(() => {});
      }
      const subRes = await conn.request({
        type: "submit",
        prompt: message,
        images: images.length > 0 ? images : undefined,
        spawn: spawnOpts,
        target,
      });
      if (!subRes.ok) {
        process.stderr.write(`${RED}${subRes.error}${RESET}\n`);
        return 1;
      }
      const postSnapRes = await conn.request({ type: "get_snapshot" }).catch(() => null);
      const postSnap = postSnapRes?.ok ? (postSnapRes.data?.snapshot as DaemonSnapshot | undefined) : undefined;
      if (stateFile && postSnap?.sessionId) {
        writeStateFile(stateFile, {
          sessionId: postSnap.sessionId,
          sessionFile: postSnap.sessionFile,
          model: postSnap.model,
        });
      }
      const paneNote = hudPane ? ` in HUD pane ${hudPane}` : "";
      process.stderr.write(
        `${DIM_GREY}⟳ Turn started${paneNote} · Alt-I focus HUD · ': <msg>' steers · ':q <msg>' queues · ':watch' attaches${RESET}\n`,
      );
      return 0;
    }

    return await runAttachLoop({
      conn,
      shellPid,
      socketPath: sock,
      execMode,
      tmuxTodoPolicy,
      autoclose,
      stateFile,
      onReadyToSubmit: async () => {
        const subRes = await conn.request({
          type: "submit",
          prompt: message,
          images: images.length > 0 ? images : undefined,
          spawn: spawnOpts,
          target,
        });
        if (!subRes.ok) return { error: subRes.error };
        return {
          promptId: typeof subRes.data?.promptId === "string" ? subRes.data.promptId : undefined,
          agentInvoked: subRes.data?.agentInvoked !== false,
        };
      },
    });
  } finally {
    conn.close();
  }
}

async function cmdPlanStatus(socketPath: string, sessionId?: string): Promise<number> {
  let conn: DaemonConnection;
  try {
    conn = await DaemonConnection.connect(socketPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ECONNREFUSED") throw err;
    process.stdout.write("Native plan mode: off\n");
    return 0;
  }
  try {
    const res = await conn.request({ type: "plan_status", sessionId });
    if (!res.ok || typeof res.data?.planModeEnabled !== "boolean") {
      process.stderr.write(`${res.ok ? "Native plan status unavailable." : res.error}\n`);
      return 1;
    }
    process.stdout.write(`Native plan mode: ${res.data.planModeEnabled ? "on" : "off"}\n`);
    return 0;
  } finally {
    conn.close();
  }
}

async function cmdApprove(socketPath: string): Promise<number> {
  if (!(await pingDaemon(socketPath))) {
    process.stderr.write(`${DIM_GREY}No omp-zshd daemon running for this shell.${RESET}\n`);
    return 0;
  }
  const conn = await DaemonConnection.connect(socketPath);
  try {
    let resolvedCount = 0;
    while (true) {
      const listRes = await conn.request({ type: "ui_list" });
      if (!listRes.ok) {
        process.stderr.write(`${RED}${listRes.error}${RESET}\n`);
        return 1;
      }
      const requests = (listRes.data?.requests as RpcExtensionUIRequest[] | undefined) || [];
      if (requests.length === 0) {
        if (resolvedCount === 0) {
          process.stderr.write(`${DIM_GREY}No pending approvals.${RESET}\n`);
        }
        return 0;
      }

      let handledAny = false;
      for (const req of requests) {
        const claim = await conn.request({ type: "ui_claim", requestId: req.id });
        if (!claim.ok || !claim.data?.granted) continue;
        handledAny = true;
        try {
          const resp = await handleExtensionUiRequest(req);
          if (resp) {
            await conn.request({ type: "ui_response", requestId: req.id, response: resp });
            resolvedCount++;
          } else {
            await conn.request({ type: "ui_release", requestId: req.id }).catch(() => {});
            return 0;
          }
        } catch {
          await conn.request({ type: "ui_release", requestId: req.id }).catch(() => {});
          return 1;
        }
      }
      if (!handledAny) {
        process.stderr.write(`${YELLOW}Pending approval is currently claimed by another pane.${RESET}\n`);
        return 0;
      }
    }
  } finally {
    conn.close();
  }
}

async function cmdBtw(shellPid: number, socketPath: string, question: string): Promise<number> {
  if (!question.trim()) {
    process.stderr.write(`${RED}Usage: :btw <question>${RESET}\n`);
    return 1;
  }
  const sock = await ensureDaemonRunning(shellPid, { socketPath });
  const conn = await DaemonConnection.connect(sock);
  const renderer = new StreamingMarkdownRenderer({ isTTY: Boolean(process.stdout.isTTY) });
  let emitted = false;
  let lastNl = true;
  let targetRecordId: string | undefined;

  const done = new Promise<number>((resolve) => {
    conn.onFrame((frame) => {
      if (frame.type !== "rpc_event") return;
      const ev = frame.event;
      if (ev.type === "btw_delta" && typeof ev.delta === "string") {
        if (targetRecordId && typeof ev.recordId === "string" && ev.recordId !== targetRecordId) return;
        const out = renderer.push(ev.delta);
        if (out) {
          process.stdout.write(out);
          emitted = true;
          lastNl = out.endsWith("\n");
        }
      } else if (ev.type === "btw_record") {
        const rec = ev.record as Record<string, unknown> | undefined;
        if (!rec) return;
        if (targetRecordId && rec.id && rec.id !== targetRecordId) return;
        if (rec.status === "complete" || rec.status === "cancelled" || rec.status === "error") {
          const tail = renderer.flush();
          if (tail) {
            process.stdout.write(tail);
            emitted = true;
            lastNl = tail.endsWith("\n");
          }
          if (emitted && !lastNl) process.stdout.write("\n");
          resolve(rec.status === "error" ? 1 : 0);
        }
      }
    });
  });

  try {
    await conn.request({ type: "subscribe", replay: false, role: "attach" });
    const current = await conn.request({ type: "get_snapshot" });
    if (!current.ok || !current.data?.snapshot) return 1;
    const res = await conn.request({ type: "btw", question, target: targetFromSnapshot(current.data.snapshot as DaemonSnapshot) });
    if (!res.ok) {
      process.stderr.write(`${RED}${res.error}${RESET}\n`);
      return 1;
    }
    const rec = res.data?.record as Record<string, unknown> | undefined;
    if (typeof rec?.id === "string") targetRecordId = rec.id;
    if (rec?.status === "complete") {
      return 0;
    }
    return await done;
  } finally {
    conn.close();
  }
}

function parseCommonFlags(argv: string[]): {
  shellPid: number;
  socketPath: string;
  rest: string[];
  flags: Record<string, string | boolean>;
} {
  let shellPid = Number.parseInt(process.env.OMP_ZSH_OWNER_PID || String(process.ppid), 10);
  let socketPath = "";
  const rest: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let afterDash = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (afterDash) {
      rest.push(a);
      continue;
    }
    if (a === "--") afterDash = true;
    else if (a === "--shell-pid" && i + 1 < argv.length) shellPid = Number.parseInt(argv[++i], 10);
    else if (a === "--socket" && i + 1 < argv.length) socketPath = argv[++i];
    else if (a === "--state-file" && i + 1 < argv.length) flags.stateFile = argv[++i];
    else if (a === "--session" && i + 1 < argv.length) flags.session = argv[++i];
    else if (a === "--session-file" && i + 1 < argv.length) flags.sessionFile = argv[++i];
    else if (a === "--model" && i + 1 < argv.length) flags.model = argv[++i];
    else if (a === "--agent" && i + 1 < argv.length) flags.agent = argv[++i];
    else if (a === "--service-tier" && i + 1 < argv.length) flags.serviceTier = argv[++i];
    else if (a === "--cwd" && i + 1 < argv.length) flags.cwd = argv[++i];
    else if (a === "--position" && i + 1 < argv.length) flags.position = argv[++i];
    else if (a === "--autoclose" && i + 1 < argv.length) flags.autoclose = argv[++i];
    else if (a === "--json") flags.json = true;
    else if (a === "--force") flags.force = true;
    else if (a === "--stream") flags.stream = true;
    else if (a === "--quiet") flags.quiet = true;
    else rest.push(a);
  }

  return {
    shellPid,
    socketPath: socketPath || getDaemonSocketPath(shellPid),
    rest,
    flags,
  };
}

async function main(): Promise<number> {
  const [subcmd, ...restArgv] = process.argv.slice(2);
  if (!subcmd || subcmd === "--help" || subcmd === "-h") {
    process.stdout.write(
      "Usage: client.ts <ensure|start|stop|status|plan-status|submit|watch|steer|queue|abort|stop-all|btw|approve|hud|tan|goal-bg|orch-start|release-lease|acquire-lease|sync-session|subagents> [args]\n",
    );
    return 0;
  }

  if (subcmd === "submit") {
    return await cmdSubmit(restArgv);
  }

  const { shellPid, socketPath, rest, flags } = parseCommonFlags(restArgv);

  if (subcmd === "plan-status") {
    return cmdPlanStatus(socketPath, typeof flags.session === "string" ? flags.session : undefined);
  }

  if (subcmd === "ensure" || subcmd === "start") {
    const sock = await ensureDaemonRunning(shellPid, {
      cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
      socketPath,
    });
    if (!flags.quiet) {
      process.stderr.write(`${DIM_GREY}omp-zshd running (${sock})${RESET}\n`);
    }
    return 0;
  }

  if (subcmd === "stop") {
    if (!(await pingDaemon(socketPath))) {
      if (!flags.quiet) process.stderr.write(`${DIM_GREY}omp-zshd is not running.${RESET}\n`);
      return 0;
    }
    const conn = await DaemonConnection.connect(socketPath);
    try {
      await conn.request({ type: "shutdown" }, 3000).catch(() => {});
      if (!flags.quiet) process.stderr.write(`${DIM_GREY}Stopped omp-zshd.${RESET}\n`);
      return 0;
    } finally {
      conn.close();
    }
  }

  if (subcmd === "status") {
    const alive = await pingDaemon(socketPath);
    if (!alive) {
      if (flags.json) {
        process.stdout.write(JSON.stringify({ running: false, socketPath }) + "\n");
      } else {
        process.stdout.write("daemon:   stopped\n");
      }
      return 0;
    }
    const conn = await DaemonConnection.connect(socketPath);
    try {
      const res = await conn.request({ type: "get_snapshot" });
      if (!res.ok) {
        process.stderr.write(`${RED}${res.error}${RESET}\n`);
        return 1;
      }
      const snap = res.data?.snapshot as DaemonSnapshot;
      if (flags.json) {
        process.stdout.write(JSON.stringify({ running: true, socketPath, snapshot: snap }, null, 2) + "\n");
      } else {
        const runningSubs = snap.subagents.filter((s) => s.status === "running").length;
        process.stdout.write(`daemon:   running (pid ${snap.daemonPid}, shell ${snap.shellPid})\n`);
        process.stdout.write(`status:   ${snap.status} · ${snap.activityLabel}\n`);
        process.stdout.write(`socket:   ${socketPath}\n`);
        process.stdout.write(`session:  ${snap.sessionId || "<none>"}\n`);
        if (snap.model) process.stdout.write(`model:    ${snap.model}${snap.thinking ? `:${snap.thinking}` : ""}\n`);
        if (snap.todoTotal > 0) process.stdout.write(`todos:    ${snap.todoDone}/${snap.todoTotal}${snap.todoActive ? ` (${snap.todoActive})` : ""}\n`);
        if (runningSubs > 0) process.stdout.write(`subagents:${runningSubs} running\n`);
        if (snap.pendingApprovals.length > 0) process.stdout.write(`approvals:${snap.pendingApprovals.length} pending\n`);
        if (snap.orchestration) {
          const o = snap.orchestration;
          process.stdout.write(`orch:     ${o.kind} [${o.status}] ${o.iteration}/${o.maxIterations} — ${o.objective}\n`);
        }
        const runTan = (snap.tanWorkers || []).filter((w) => w.status === "running").length;
        if ((snap.tanWorkers || []).length > 0) {
          process.stdout.write(`tan:      ${runTan} running / ${snap.tanWorkers!.length} total\n`);
        }
        if (snap.hudPaneId) process.stdout.write(`hud pane: ${snap.hudPaneId}\n`);
      }
      return 0;
    } finally {
      conn.close();
    }
  }

  if (subcmd === "watch") {
    if (!(await pingDaemon(socketPath))) {
      process.stderr.write(`${DIM_GREY}No omp-zshd daemon running for this shell.${RESET}\n`);
      return 1;
    }
    const conn = await DaemonConnection.connect(socketPath);
    try {
      return await runAttachLoop({
        conn,
        shellPid,
        socketPath,
        execMode: resolveExecMode(),
        tmuxTodoPolicy: normalizeHudAutoOpen(process.env.OMP_ZSH_TMUX_TODO),
        autoclose: normalizeHudAutoclose(process.env.OMP_ZSH_TMUX_TODO_AUTOCLOSE),
        stateFile: typeof flags.stateFile === "string" ? flags.stateFile : undefined,
        replay: true,
      });
    } finally {
      conn.close();
    }
  }

  if (subcmd === "steer" || subcmd === "queue") {
    const rawMsg = rest.join(" ").trim();
    if (!rawMsg) {
      process.stderr.write(`${RED}Usage: :${subcmd} <message>${RESET}\n`);
      return 1;
    }
    if (!(await pingDaemon(socketPath))) {
      process.stderr.write(`${RED}No active omp-zshd turn to ${subcmd}. Start a turn first or enable OMP_ZSH_DAEMON=1.${RESET}\n`);
      return 1;
    }
    const conn = await DaemonConnection.connect(socketPath);
    try {
      const { message, images } = extractPromptImages(rawMsg);
      const current = await conn.request({ type: "get_snapshot" });
      const target = current.ok ? targetFromSnapshot(current.data?.snapshot as DaemonSnapshot) : undefined;
      const res = await conn.request({
        type: subcmd === "steer" ? "steer" : "follow_up",
        message,
        images: images.length > 0 ? images : undefined,
        target,
      });
      if (!res.ok) {
        process.stderr.write(`${RED}${res.error}${RESET}\n`);
        return 1;
      }
      if (!flags.quiet) {
        const prefix = subcmd === "steer" ? "↪ Steered" : "+ Queued follow-up";
        process.stderr.write(`${DIM_GREY}${prefix}: ${rawMsg}${RESET}\n`);
      }
      return 0;
    } finally {
      conn.close();
    }
  }

  if (subcmd === "abort") {
    if (!(await pingDaemon(socketPath))) {
      if (!flags.quiet) process.stderr.write(`${DIM_GREY}No omp-zshd daemon running.${RESET}\n`);
      return 0;
    }
    const conn = await DaemonConnection.connect(socketPath);
    try {
      const current = await conn.request({ type: "get_snapshot" });
      if (!current.ok || !current.data?.snapshot) {
        process.stderr.write(`${RED}Could not read the active session.\n${RESET}`);
        return 1;
      }
      const target = targetFromSnapshot(current.data.snapshot as DaemonSnapshot);
      const res = await conn.request({ type: "abort", target });
      if (!res.ok) {
        process.stderr.write(`${RED}${res.error}${RESET}\n`);
        return 1;
      }
      if (!flags.quiet) process.stderr.write(`${DIM_GREY}Sent abort to active turn.${RESET}\n`);
      return 0;
    } finally {
      conn.close();
    }
  }

  if (subcmd === "stop-all") {
    const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
    const reason = rest.join(" ").trim() || "stop_command";
    const parts: string[] = [];
    if (await pingDaemon(socketPath)) {
      const conn = await DaemonConnection.connect(socketPath);
      try {
        const current = await conn.request({ type: "get_snapshot" });
        if (!current.ok || !current.data?.snapshot) return 1;
        const target = targetFromSnapshot(current.data.snapshot as DaemonSnapshot);
        const res = await conn.request({ type: "orch_stop", reason, target }, 15000);
        if (!res.ok) {
          process.stderr.write(`${RED}${res.error}${RESET}\n`);
          return 1;
        }
        if (res.data) {
          if (res.data.abortedTurn) parts.push("active turn");
          if (res.data.stoppedLoop) parts.push("daemon loop");
          if (res.data.stoppedTeam) parts.push("team");
          const tanN = Number(res.data.cancelledTan || 0);
          if (tanN > 0) parts.push(`${tanN} tan worker(s)`);
          const fsLoops = Array.isArray(res.data.stoppedLoops) ? res.data.stoppedLoops.length : 0;
          if (fsLoops > 0) parts.push(`${fsLoops} persisted loop(s)`);
          if (typeof res.data.stoppedBoulder === "string" && res.data.stoppedBoulder) {
            parts.push(`boulder '${res.data.stoppedBoulder}'`);
          }
        }
      } finally {
        conn.close();
      }
    } else {
      const fsStopped = stopAllOrchestration(cwd, reason);
      if (fsStopped.stoppedLoops.length > 0) parts.push(`${fsStopped.stoppedLoops.length} loop(s)`);
      if (fsStopped.stoppedBoulder) parts.push(`boulder '${fsStopped.stoppedBoulder}'`);
    }
    if (!flags.quiet) {
      if (parts.length > 0) {
        process.stderr.write(`${YELLOW}Stopped:${RESET} ${parts.join(", ")}\n`);
      } else {
        process.stderr.write(`${DIM_GREY}Nothing active to stop.${RESET}\n`);
      }
    }
    return 0;
  }

  if (subcmd === "tan") {
    const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
    const action = (rest[0] || "list").toLowerCase();
    if (action === "list" || action === "ls") {
      if (!(await pingDaemon(socketPath))) {
        process.stderr.write(`${DIM_GREY}No active :tan workers (omp-zshd stopped). Start one with ':tan <task>'.${RESET}\n`);
        return 0;
      }
      const conn = await DaemonConnection.connect(socketPath);
      try {
        const res = await conn.request({ type: "tan_list" });
        if (!res.ok) {
          process.stderr.write(`${RED}${res.error}${RESET}\n`);
          return 1;
        }
        const workers = (res.data?.workers as Array<Record<string, unknown>> | undefined) || [];
        if (flags.json) {
          process.stdout.write(`${JSON.stringify(workers, null, 2)}\n`);
          return 0;
        }
        if (workers.length === 0) {
          process.stderr.write(`${DIM_GREY}No :tan workers in this shell. Start one with ':tan <task>'.${RESET}\n`);
          return 0;
        }
        for (const w of workers) {
          const st = String(w.status || "running");
          const icon = st === "running" ? `${YELLOW}⚡${RESET}` : st === "completed" ? `${GREEN}✓${RESET}` : `${RED}✗${RESET}`;
          process.stdout.write(`${icon} ${w.id} [${st}] ${w.prompt}\n`);
        }
        return 0;
      } finally {
        conn.close();
      }
    }

    if (action === "show" || action === "cancel" || action === "inject" || action === "steer") {
      const workerId = rest[1];
      if (!workerId) {
        process.stderr.write(`${RED}Usage: :tan ${action} <worker-id>${action === "steer" ? " <message>" : ""}${RESET}\n`);
        return 1;
      }
      if (!(await pingDaemon(socketPath))) {
        process.stderr.write(`${RED}No omp-zshd daemon running.${RESET}\n`);
        return 1;
      }
      const conn = await DaemonConnection.connect(socketPath);
      try {
        if (action === "show") {
          const res = await conn.request({ type: "tan_show", workerId });
          if (!res.ok) {
            process.stderr.write(`${RED}${res.error}${RESET}\n`);
            return 1;
          }
          process.stdout.write(`${String(res.data?.output || "(no output yet)")}\n`);
          return 0;
        }
        if (action === "cancel") {
          const res = await conn.request({ type: "tan_cancel", workerId });
          if (!res.ok) {
            process.stderr.write(`${RED}${res.error}${RESET}\n`);
            return 1;
          }
          process.stderr.write(`${YELLOW}Cancelled ${workerId}.${RESET}\n`);
          return 0;
        }
        if (action === "inject") {
          const current = await conn.request({ type: "get_snapshot" });
          if (!current.ok || !current.data?.snapshot) {
            process.stderr.write(`${RED}Could not read the active session.\n${RESET}`);
            return 1;
          }
          const target = targetFromSnapshot(current.data.snapshot as DaemonSnapshot);
          const res = await conn.request({ type: "tan_inject", workerId, target });
          if (!res.ok) {
            process.stderr.write(`${RED}${res.error}${RESET}\n`);
            return 1;
          }
          if (res.data?.injected) {
            process.stderr.write(`${GREEN}Injected ${workerId} result into main session (${res.data.mode}).${RESET}\n`);
          } else {
            process.stdout.write(`${String(res.data?.text || "")}\n`);
          }
          return 0;
        }
        const msg = rest.slice(2).join(" ").trim();
        if (!msg) {
          process.stderr.write(`${RED}Usage: :tan steer <worker-id> <message>${RESET}\n`);
          return 1;
        }
        const res = await conn.request({ type: "tan_steer", workerId, message: msg });
        if (!res.ok) {
          process.stderr.write(`${RED}${res.error}${RESET}\n`);
          return 1;
        }
        process.stderr.write(`${DIM_GREY}↪ Steered ${workerId}: ${msg}${RESET}\n`);
        return 0;
      } finally {
        conn.close();
      }
    }

    // Spawn a new background :tan worker (auto-ensures daemon)
    const prompt = (action === "spawn" ? rest.slice(1) : rest).join(" ").trim();
    if (!prompt) {
      process.stderr.write(`${RED}Usage: :tan <task> | :tan list|show|steer|inject|cancel <id>${RESET}\n`);
      return 1;
    }
    const sock = await ensureDaemonRunning(shellPid, { cwd, socketPath });
    const conn = await DaemonConnection.connect(sock);
    try {
      const res = await conn.request({
        type: "tan_spawn",
        prompt,
        cwd,
        model: typeof flags.model === "string" ? flags.model : undefined,
        agent: typeof flags.agent === "string" ? flags.agent : undefined,
      });
      if (!res.ok) {
        process.stderr.write(`${RED}${res.error}${RESET}\n`);
        return 1;
      }
      const worker = res.data?.worker as Record<string, unknown> | undefined;
      process.stderr.write(
        `${CYAN}⚡ Spawned ${worker?.id || "tan"} in background${RESET} — check with ':tan list', ':tan show ${worker?.id || ""}', or ':ops'\n`,
      );
      return 0;
    } finally {
      conn.close();
    }
  }

  if (subcmd === "goal-bg" || subcmd === "orch-start") {
    const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
    const parsed = subcmd === "goal-bg"
      ? parseWorkflowOptions("goal", rest)
      : parseWorkflowOptions(rest[0] || "", rest.slice(1));
    const { kind, objective, goalOp: op, tokenBudget, planSlug } = parsed;
    const model = parsed.model ?? (typeof flags.model === "string" ? flags.model : undefined);
    if (op === "help") {
      process.stdout.write(formatGoalHelp(Boolean(process.stdout.isTTY)));
      return 0;
    }
    if (kind !== "ralph" && kind !== "ulw-execute" && !(subcmd === "goal-bg" && op)) {
      throw new Error("Usage: orch-start -- <ralph|ulw-execute> [options]");
    }
    const sock = await ensureDaemonRunning(shellPid, { cwd, socketPath });
    const conn = await DaemonConnection.connect(sock);
    try {
      const current = await conn.request({ type: "get_snapshot" });
      if (!current.ok || !current.data?.snapshot) {
        process.stderr.write(`${RED}Could not read the active session.\n${RESET}`);
        return 1;
      }
      const target = targetFromSnapshot(current.data.snapshot as DaemonSnapshot);
      if (op) {
        const res = await conn.request({
          type: "goal",
          op,
          objective,
          tokenBudget,
          spawn: {
            cwd,
            sessionId: typeof flags.session === "string" ? flags.session : undefined,
            serviceTier: typeof flags.serviceTier === "string" ? flags.serviceTier : undefined,
            model,
            scrollbackEnv: collectScrollbackEnv(),
          },
          target,
        });
        if (!res.ok) {
          process.stderr.write(`${RED}${res.error}${RESET}\n`);
          return 1;
        }
        // A detached goal has no attach loop to hand the session back to Zsh.
        // Use the post-launch identity, not the pre-launch target or the goal ID.
        if ((op === "create" || op === "resume") && typeof flags.stateFile === "string") {
          const current = await conn.request({ type: "get_snapshot" });
          const snap = current.data?.snapshot as DaemonSnapshot | undefined;
          if (snap?.sessionId) {
            writeStateFile(flags.stateFile, {
              sessionId: snap.sessionId,
              sessionFile: snap.sessionFile || findSessionFile(snap.sessionId) || undefined,
              model: snap.model,
            });
          }
        }
        if (flags.json || parsed.jsonOut) {
          process.stdout.write(`${JSON.stringify(res.data || {}, null, 2)}\n`);
        } else if (op === "get" || op === "pause") {
          process.stdout.write(formatGoalStatus(normalizeGoalRecord(res.data?.goal), null, Boolean(process.stdout.isTTY), ":goal --bg"));
        } else if (op === "drop") {
          process.stdout.write("Goal dropped.\n");
        } else {
          process.stderr.write(
            `${CYAN}◎ Goal '${op}' dispatched in background${RESET}${objective ? `: ${objective}` : ""} (':watch' to stream, ':goal --bg pause' to pause)\n`,
          );
        }
        return 0;
      }
      const res = await conn.request({
        type: "orch_start",
        kind: kind === "ralph" ? "ralph" : "ulw-execute",
        objective,
        planSlug,
        completionPromise: parsed.completionPromise,
        maxIterations: parsed.maxIterations,
        verifyGate: parsed.verifyGate,
        includeQa: parsed.includeQa,
        checkCommands: parsed.checkCommands.length ? parsed.checkCommands : undefined,
        worktreePath: parsed.worktreePath,
        makePr: parsed.makePr,
        ship: parsed.ship,
        model,
        cwd,
        target,
      });
      if (!res.ok) {
        process.stderr.write(`${RED}${res.error}${RESET}\n`);
        return 1;
      }
      if (flags.json || parsed.jsonOut) {
        process.stdout.write(`${JSON.stringify(res.data || {}, null, 2)}\n`);
      } else {
        const label = kind === "ulw-execute" ? `🪨 boulder '${planSlug || "active"}'` : `♾ ralph`;
        process.stderr.write(
          `${CYAN}${label} started in background${RESET} — inspect with ':boulder status', ':ops', or halt with ':stop'\n`,
        );
      }
      return 0;
    } finally {
      conn.close();
    }
  }

  if (subcmd === "btw") {
    return await cmdBtw(shellPid, socketPath, rest.join(" "));
  }

  if (subcmd === "approve") {
    return await cmdApprove(socketPath);
  }

  if (subcmd === "hud") {
    const action = (rest[0] || "toggle").toLowerCase();
    if (!isInsideTmux()) {
      process.stderr.write(`${YELLOW}HUD pane requires tmux. Outside tmux, inline todo progress & Alt-I steering run automatically.${RESET}\n`);
      return 1;
    }
    if (action === "status") {
      const pane = findExistingHudPane(shellPid);
      process.stdout.write(pane ? `open (${pane})\n` : "closed\n");
      return 0;
    }
    if (action === "close") {
      const closed = closeHudPane(shellPid);
      if (await pingDaemon(socketPath)) {
        const conn = await DaemonConnection.connect(socketPath);
        await conn.request({ type: "set_hud_pane" }).catch(() => {});
        conn.close();
      }
      if (!flags.quiet) {
        process.stderr.write(`${DIM_GREY}${closed ? "Closed HUD pane." : "No HUD pane open."}${RESET}\n`);
      }
      return 0;
    }
    const sock = await ensureDaemonRunning(shellPid, { socketPath });
    const existing = findExistingHudPane(shellPid);
    if (action === "toggle" && existing) {
      closeHudPane(shellPid, existing);
      const conn = await DaemonConnection.connect(sock);
      await conn.request({ type: "set_hud_pane" }).catch(() => {});
      conn.close();
      return 0;
    }
    const pane =
      existing ||
      ensureHudPane({
        shellPid,
        socketPath: sock,
        streamMode: Boolean(flags.stream) || resolveExecMode() === "split",
        position: typeof flags.position === "string" ? normalizeHudPosition(flags.position) : undefined,
        autoclose:
          typeof flags.autoclose === "string"
            ? normalizeHudAutoclose(flags.autoclose)
            : normalizeHudAutoclose(process.env.OMP_ZSH_TMUX_TODO_AUTOCLOSE),
      });
    if (!pane) {
      process.stderr.write(`${RED}Failed to open tmux HUD pane.${RESET}\n`);
      return 1;
    }
    const conn = await DaemonConnection.connect(sock);
    await conn.request({ type: "set_hud_pane", paneId: pane }).catch(() => {});
    conn.close();
    if (action === "focus") {
      focusHudPane(shellPid, pane);
    }
    return 0;
  }

  if (subcmd === "release-lease") {
    if (!(await pingDaemon(socketPath))) return 0;
    const conn = await DaemonConnection.connect(socketPath);
    try {
      const current = await conn.request({ type: "get_snapshot" });
      if (!current.ok || !current.data?.snapshot) return 1;
      const target = targetFromSnapshot(current.data.snapshot as DaemonSnapshot);
      if (target && typeof flags.session === "string") {
        // Relocation is scoped to this shell session and must not end live planning.
        if (target.sessionId) target.sessionId = flags.session;
        target.planModeEnabled = false;
      }
      const res = await conn.request({ type: "release_lease", force: Boolean(flags.force), target }, 10000);
      if (!res.ok) {
        process.stderr.write(`${RED}${res.error}${RESET}\n`);
        return 1;
      }
      return 0;
    } finally {
      conn.close();
    }
  }

  if (subcmd === "acquire-lease") {
    if (!(await pingDaemon(socketPath))) return 0;
    const conn = await DaemonConnection.connect(socketPath);
    try {
      const current = await conn.request({ type: "get_snapshot" });
      if (!current.ok || !current.data?.snapshot) return 1;
      const target = targetFromSnapshot(current.data.snapshot as DaemonSnapshot);
      const res = await conn.request({
        type: "acquire_lease",
        sessionId: typeof flags.session === "string" ? flags.session : undefined,
        sessionFile: typeof flags.sessionFile === "string" ? flags.sessionFile : undefined,
        model: typeof flags.model === "string" ? flags.model : undefined,
        cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
        target,
      });
      if (!res.ok) process.stderr.write(`${RED}${res.error}${RESET}\n`);
      return res.ok ? 0 : 1;
    } finally {
      conn.close();
    }
  }

  if (subcmd === "sync-session") {
    const conn = await DaemonConnection.connect(socketPath);
    try {
      const current = await conn.request({ type: "get_snapshot" });
      if (!current.ok || !current.data?.snapshot) return 1;
      const target = targetFromSnapshot(current.data.snapshot as DaemonSnapshot);
      const res = await conn.request({
        type: "sync_session",
        sessionId: typeof flags.session === "string" ? flags.session : undefined,
        sessionFile: typeof flags.sessionFile === "string" ? flags.sessionFile : undefined,
        model: typeof flags.model === "string" ? flags.model : undefined,
        cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
        target,
      });
      if (!res.ok) process.stderr.write(`${RED}${res.error}${RESET}\n`);
      return res.ok ? 0 : 1;
    } finally {
      conn.close();
    }
  }

  if (subcmd === "handoff") {
    const local = wantsLocalHandoff(rest);
    if (!(await pingDaemon(socketPath))) return 75;
    const conn = await DaemonConnection.connect(socketPath);
    const isTTY = Boolean(process.stderr.isTTY);
    let timer: ReturnType<typeof setInterval> | undefined;
    let unsub: (() => void) | undefined;
    let aborted = false;
    const onSigint = () => {
      if (aborted) return;
      aborted = true;
      void conn.request({ type: "get_snapshot" }, 1000).then((current) => {
        const target = current.ok ? targetFromSnapshot(current.data?.snapshot as DaemonSnapshot) : undefined;
        return conn.request({ type: "abort_compaction", target }, 2000);
      }).catch(() => {}).finally(() => conn.close());
    };
    try {
      const pingRes = await conn.request({ type: "ping" }, 2000);
      const caps = Array.isArray(pingRes.ok ? pingRes.data?.capabilities : undefined)
        ? (pingRes.data!.capabilities as unknown[])
        : [];
      if (local) {
        if (!caps.includes("local_handoff")) throw new Error("Restart omp-zshd to enable local handoff.");
        const current = await conn.request({ type: "get_snapshot" });
        if (!current.ok || !current.data?.snapshot) throw new Error("Could not read the active session.");
        const res = await conn.request({
          type: "handoff", local: true,
          spawn: { sessionId: flags.session, cwd: flags.cwd },
          target: targetFromSnapshot(current.data.snapshot as DaemonSnapshot),
        });
        if (!res.ok) throw new Error(res.error);
        const data = res.data?.data as { savedPath?: string } | undefined;
        if (!data?.savedPath) throw new Error("No local handoff path returned.");
        process.stdout.write(`${data.savedPath}\n`);
        return 0;
      }
      if (!caps.includes("handoff")) {
        return 75;
      }

      await conn.request({ type: "subscribe", replay: false, role: "attach" }, 5000).catch(() => {});

      const startedAt = Date.now();
      let frameIdx = 0;
      let statusDetail = "";
      const renderSpin = () => {
        if (!isTTY) return;
        const elapsed = Math.floor((Date.now() - startedAt) / 1000);
        const suffix = statusDetail ? ` · ${statusDetail}` : "";
        const timePart = elapsed > 0 ? ` (${elapsed}s · Ctrl-C to cancel)` : " (Ctrl-C to cancel)";
        process.stderr.write(`\r\x1b[2K${DIM_GREY}${SPINNER_FRAMES[frameIdx]} Generating handoff summary…${suffix}${timePart}${RESET}`);
      };
      if (isTTY) {
        renderSpin();
        timer = setInterval(() => {
          frameIdx = (frameIdx + 1) % SPINNER_FRAMES.length;
          renderSpin();
        }, 100);
      } else {
        process.stderr.write(`${DIM_GREY}Generating handoff summary…${RESET}\n`);
      }

      unsub = conn.onFrame((frame) => {
        if (frame.type !== "rpc_event") return;
        const ev = frame.event;
        if (ev.type === "extension_ui_request" && ev.method === "notify" && typeof ev.message === "string") {
          const msg = ev.message.trim();
          if (msg) {
            statusDetail = msg.slice(0, 80);
            if (!isTTY) process.stderr.write(`${DIM_GREY}${msg}${RESET}\n`);
            else renderSpin();
          }
        } else if (ev.type === "auto_retry_start") {
          const attempt = typeof ev.attempt === "number" ? ev.attempt : "";
          const delay = typeof ev.delayMs === "number" ? `${Math.ceil(ev.delayMs / 1000)}s` : "";
          statusDetail = `retrying${attempt ? ` #${attempt}` : ""}${delay ? ` in ${delay}` : ""}`;
          if (!isTTY) process.stderr.write(`${DIM_GREY}Generating handoff summary… (${statusDetail})${RESET}\n`);
          else renderSpin();
        }
      });

      process.on("SIGINT", onSigint);
      const rawTimeout = process.env.OMP_ZSH_HANDOFF_TIMEOUT?.trim();
      const timeoutSec = rawTimeout && /^\d+$/.test(rawTimeout) ? Number(rawTimeout) : 0;
      const timeoutMs = Number.isSafeInteger(timeoutSec) && timeoutSec > 0 ? timeoutSec * 1000 : 0;
      const focus = rest.join(" ").trim();
      const reqSession = typeof flags.session === "string" ? flags.session : undefined;
      const spawnOpts: OmpSpawnOptions = {
        cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
        sessionId: reqSession,
        model: typeof flags.model === "string" && flags.model ? flags.model : undefined,
        serviceTier: typeof flags.serviceTier === "string" && flags.serviceTier ? flags.serviceTier : undefined,
      };

      const current = await conn.request({ type: "get_snapshot" });
      if (!current.ok || !current.data?.snapshot) {
        process.stderr.write(`${RED}Could not read the active session.${RESET}\n`);
        return 1;
      }
      const res = await conn.request(
        {
          type: "handoff",
          customInstructions: focus || undefined,
          spawn: spawnOpts,
          target: targetFromSnapshot(current.data.snapshot as DaemonSnapshot),
        },
        timeoutMs,
      );
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      if (isTTY) process.stderr.write("\r\x1b[2K");

      if (!res.ok) {
        process.stderr.write(`${RED}${res.error || "Handoff failed"}${RESET}\n`);
        return 1;
      }

      const data = (res.data?.data && typeof res.data.data === "object"
        ? res.data.data
        : {}) as Record<string, unknown>;
      const snap = (res.data?.snapshot && typeof res.data.snapshot === "object"
        ? res.data.snapshot
        : undefined) as DaemonSnapshot | undefined;
      const saved = typeof data.savedPath === "string" ? data.savedPath : "";
      const savedId = saved && saved.endsWith(".jsonl") ? extractSessionIdFromFile(saved) || "" : "";
      const newId =
        (typeof data.sessionId === "string" && data.sessionId) ||
        (snap?.sessionId && snap.sessionId !== reqSession ? snap.sessionId : "") ||
        savedId ||
        snap?.sessionId ||
        "";
      const newFile =
        (typeof data.sessionFile === "string" && data.sessionFile) ||
        (snap?.sessionFile && snap.sessionFile !== flags.sessionFile ? snap.sessionFile : "") ||
        (saved && saved.endsWith(".jsonl") ? saved : "") ||
        (newId ? findSessionFile(newId) || "" : "");
      if (newId && reqSession && newId !== reqSession && typeof flags.stateFile === "string" && flags.stateFile) {
        const model = (newFile && readSessionModel(newFile)) || snap?.model || "";
        const esc = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
        writeFileSync(
          flags.stateFile,
          [
            `OMP_ZSH_ACTION=${esc("handoff")}`,
            `OMP_ZSH_SESSION_ID=${esc(newId)}`,
            `OMP_ZSH_SESSION_FILE=${esc(newFile)}`,
            `OMP_ZSH_MODEL=${esc(model)}`,
          ].join("\n") + "\n",
          "utf8",
        );
      }
      process.stdout.write(saved ? `${GREEN}✓${RESET} Handoff saved: ${saved}\n` : `${GREEN}✓${RESET} Handoff completed.\n`);
      return 0;
    } catch (err) {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      if (isTTY) process.stderr.write("\r\x1b[2K");
      if (aborted) {
        process.stderr.write(`${DIM_GREY}Handoff cancelled.${RESET}\n`);
        return 130;
      }
      process.stderr.write(`${RED}${err instanceof Error ? err.message : String(err)}${RESET}\n`);
      return 1;
    } finally {
      process.off("SIGINT", onSigint);
      unsub?.();
      if (timer !== undefined) clearInterval(timer);
      conn.close();
    }
  }

  if (subcmd === "subagents") {
    if (!(await pingDaemon(socketPath))) {
      process.stderr.write(`${DIM_GREY}No omp-zshd daemon running for live subagents.${RESET}\n`);
      return 0;
    }
    const action = (rest[0] || "list").toLowerCase();
    const conn = await DaemonConnection.connect(socketPath);
    try {
      const current = await conn.request({ type: "get_snapshot" });
      const target = current.ok ? targetFromSnapshot(current.data?.snapshot as DaemonSnapshot) : undefined;
      if (action === "steer") {
        const subId = rest[1];
        const msg = rest.slice(2).join(" ").trim();
        if (!subId || !msg) {
          process.stderr.write(`${RED}Usage: subagents steer <id> <message>${RESET}\n`);
          return 1;
        }
        const res = await conn.request({ type: "steer_subagent", subagentId: subId, message: msg, target });
        if (!res.ok) {
          process.stderr.write(`${RED}${res.error}${RESET}\n`);
          return 1;
        }
        process.stderr.write(`${DIM_GREY}↪ Steered subagent ${subId}${RESET}\n`);
        return 0;
      }
      if (action === "cancel") {
        const subId = rest[1];
        if (!subId) {
          process.stderr.write(`${RED}Usage: subagents cancel <id>${RESET}\n`);
          return 1;
        }
        const res = await conn.request({ type: "cancel_subagent", subagentId: subId, target });
        if (!res.ok) {
          process.stderr.write(`${RED}${res.error}${RESET}\n`);
          return 1;
        }
        process.stderr.write(`${DIM_GREY}Cancelled subagent ${subId}${RESET}\n`);
        return 0;
      }
      const res = await conn.request({ type: "get_subagents" });
      if (!res.ok) {
        process.stderr.write(`${RED}${res.error}${RESET}\n`);
        return 1;
      }
      const subs = (res.data?.subagents as Array<Record<string, unknown>> | undefined) || [];
      if (flags.json) {
        process.stdout.write(JSON.stringify(subs, null, 2) + "\n");
      } else if (subs.length === 0) {
        process.stderr.write(`${DIM_GREY}No active subagents.${RESET}\n`);
      } else {
        for (const s of subs) {
          const st = String(s.status || "running");
          const icon = st === "running" ? `${CYAN}⟳${RESET}` : st === "completed" ? `${GREEN}✓${RESET}` : `${RED}✗${RESET}`;
          const desc = s.description || s.task || "";
          process.stdout.write(`${icon} ${s.id} [${s.agent}] ${st}${desc ? ` — ${desc}` : ""}\n`);
        }
      }
      return 0;
    } finally {
      conn.close();
    }
  }

  process.stderr.write(`${RED}Unknown daemon subcommand: ${subcmd}${RESET}\n`);
  return 1;
}

if (import.meta.main) {
  const code = await main().catch((err) => {
    process.stderr.write(`${RED}${err instanceof Error ? err.message : String(err)}${RESET}\n`);
    return 1;
  });
  process.exit(code);
}
