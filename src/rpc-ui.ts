import {
  closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { extname, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { ReadStream as TtyReadStream, WriteStream as TtyWriteStream } from "node:tty";
import type { Readable, Writable } from "node:stream";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2;38;5;245m";
const CYAN = "\x1b[36m";
const YELLOW = "\x1b[33m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";

const DEFAULT_MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024; // 64 MiB
const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const FIRE_AND_FORGET_UI_METHODS: Record<string, true> = {
  notify: true,
  setStatus: true,
  setWidget: true,
  setTitle: true,
  set_editor_text: true,
  open_url: true,
};

export interface RpcImageContent {
  type: "image";
  mimeType: string;
  data: string;
}

/**
 * Decodes protocol v1/v2 JSONL frames from `omp --mode rpc`, transparently
 * reassembling `rpc_chunk` sequences with sequence/size validation.
 */
export class RpcFrameDecoder {
  private readonly maxBytes: number;
  private activeChunkId: string | null = null;
  private expectedCount = 0;
  private expectedByteLength = 0;
  private nextIndex = 0;
  private parts: Buffer[] = [];
  private accumulatedBytes = 0;

  constructor(maxBytes = DEFAULT_MAX_REASSEMBLED_BYTES) {
    this.maxBytes = maxBytes;
  }

  private reset(): void {
    this.activeChunkId = null;
    this.expectedCount = 0;
    this.expectedByteLength = 0;
    this.nextIndex = 0;
    this.parts = [];
    this.accumulatedBytes = 0;
  }

  /**
   * Feeds one parsed JSON object from stdout. Returns the complete logical
   * frame when ready, or `null` while waiting for more `rpc_chunk` segments.
   */
  push(obj: Record<string, unknown>): Record<string, unknown> | null {
    if (obj.type !== "rpc_chunk") {
      if (this.activeChunkId !== null) {
        this.reset();
      }
      return obj;
    }

    const chunkId = typeof obj.chunkId === "string" ? obj.chunkId : "";
    const index = typeof obj.index === "number" ? obj.index : -1;
    const count = typeof obj.count === "number" ? obj.count : -1;
    const byteLength = typeof obj.byteLength === "number" ? obj.byteLength : -1;
    const data = typeof obj.data === "string" ? obj.data : "";

    if (!chunkId || !Number.isInteger(index) || !Number.isInteger(count) || count <= 0 || index < 0 || index >= count) {
      this.reset();
      throw new Error("Invalid rpc_chunk metadata");
    }
    if (!Number.isInteger(byteLength) || byteLength < 0 || byteLength > this.maxBytes) {
      this.reset();
      throw new Error(`rpc_chunk byteLength exceeds limit (${byteLength})`);
    }

    if (this.activeChunkId === null) {
      if (index !== 0) {
        this.reset();
        throw new Error(`Unexpected rpc_chunk start index ${index}`);
      }
      this.activeChunkId = chunkId;
      this.expectedCount = count;
      this.expectedByteLength = byteLength;
      this.nextIndex = 0;
      this.parts = [];
      this.accumulatedBytes = 0;
    } else if (
      chunkId !== this.activeChunkId ||
      count !== this.expectedCount ||
      byteLength !== this.expectedByteLength ||
      index !== this.nextIndex
    ) {
      this.reset();
      throw new Error(`Interleaved or out-of-order rpc_chunk (${chunkId} #${index})`);
    }

    const buf = Buffer.from(data, "base64");
    this.accumulatedBytes += buf.length;
    if (this.accumulatedBytes > this.maxBytes) {
      this.reset();
      throw new Error("Reassembled rpc_chunk exceeded maxBytes");
    }
    this.parts.push(buf);
    this.nextIndex++;

    if (this.nextIndex < this.expectedCount) {
      return null;
    }

    const combined = Buffer.concat(this.parts);
    const expectedLen = this.expectedByteLength;
    this.reset();

    if (combined.length !== expectedLen) {
      throw new Error(`rpc_chunk byteLength mismatch (${combined.length} != ${expectedLen})`);
    }

    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(combined);
    const parsed = JSON.parse(decoded);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Reassembled rpc_chunk did not decode to an object");
    }
    return parsed as Record<string, unknown>;
  }
}

/**
 * Extracts local `@image.{png,jpg,jpeg,webp,gif}` file tokens from a prompt so
 * they can be attached as `images` in an RPC `prompt` command (RPC mode does
 * not accept CLI `@file` arguments). Non-image `@file` tokens remain untouched
 * in the prompt text for the agent's `read` tool.
 */
export function extractPromptImages(
  prompt: string,
  cwd: string = process.cwd(),
): { message: string; images: RpcImageContent[] } {
  const images: RpcImageContent[] = [];
  const seen = new Set<string>();

  const regex = /(^|\s)@(?:"([^"]+)"|'([^']+)'|([^\s]+))/g;
  const message = prompt.replace(regex, (match, prefix: string, dqPath: string, sqPath: string, barePath: string) => {
    const rawPath = dqPath || sqPath || barePath || "";
    const ext = extname(rawPath).toLowerCase();
    const mimeType = IMAGE_MIME_BY_EXT[ext];
    if (!mimeType) return match;

    const abs = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
    if (!existsSync(abs)) return match;
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_IMAGE_BYTES) return match;
      if (!seen.has(abs)) {
        seen.add(abs);
        const data = readFileSync(abs).toString("base64");
        images.push({ type: "image", mimeType, data });
      }
      return `${prefix}[image: ${rawPath}]`;
    } catch {
      return match;
    }
  });

  return { message, images };
}

export interface RpcExtensionUIRequest {
  type: "extension_ui_request";
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  approval?: boolean;
  planFilePath?: string;
  optionDetails?: Array<{ description?: string }>;
  initialIndex?: number;
  selectionMarker?: "radio" | "checkbox";
  checkedIndices?: number[];
  markableCount?: number;
  placeholder?: string;
  prefill?: string;
  secret?: boolean;
  timeout?: number;
  targetId?: string;
  level?: string;
  notifyType?: "info" | "warning" | "error";
  url?: string;
  launchUrl?: string;
  instructions?: string;
}

export type RpcExtensionUIResponse =
  | { type: "extension_ui_response"; id: string; value: string }
  | { type: "extension_ui_response"; id: string; confirmed: boolean }
  | { type: "extension_ui_response"; id: string; cancelled: true; timedOut?: boolean };

export function isFireAndForgetUiMethod(method: string): boolean {
  return FIRE_AND_FORGET_UI_METHODS[method] === true;
}

/**
 * Extracts a displayable error message from a `prompt_result` frame's `error`
 * field, which is an `RpcPromptError` object (`{ message, ... }`) in omp v19+
 * or a plain string in older/custom emitters.
 */
export function extractPromptResultError(err: unknown): string | undefined {
  if (typeof err === "string") {
    const trimmed = err.trim();
    return trimmed || undefined;
  }
  if (err && typeof err === "object") {
    const msg = (err as Record<string, unknown>).message;
    if (typeof msg === "string" && msg.trim()) {
      return msg.trim();
    }
  }
  return undefined;
}

export interface TtyChannel {
  input: Readable & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
    pause?: () => void;
    resume?: () => void;
  };
  output: Writable & { isTTY?: boolean; columns?: number };
  close: () => void;
}

/**
 * Opens `/dev/tty` directly so interactive approval prompts work even when
 * `runner.ts` stdout/stdin are piped or redirected.
 */
export function openDevTty(): TtyChannel | null {
  try {
    const fdIn = openSync("/dev/tty", "r");
    let fdOut: number;
    try {
      fdOut = openSync("/dev/tty", "w");
    } catch {
      closeSync(fdIn);
      return null;
    }
    const input = new TtyReadStream(fdIn);
    const output = new TtyWriteStream(fdOut);
    input.pause();
    return {
      input,
      output,
      close: () => {
        try {
          if (typeof input.setRawMode === "function") input.setRawMode(false);
        } catch {
          // ignore
        }
        try {
          input.destroy();
        } catch {
          // ignore
        }
        try {
          output.destroy();
        } catch {
          // ignore
        }
        try {
          closeSync(fdIn);
        } catch {
          // ignore
        }
        try {
          closeSync(fdOut);
        } catch {
          // ignore
        }
      },
    };
  } catch {
    if (process.stdin.isTTY && process.stderr.isTTY) {
      return {
        input: process.stdin,
        output: process.stderr,
        close: () => {
          try {
            if (typeof process.stdin.setRawMode === "function") process.stdin.setRawMode(false);
          } catch {
            // ignore
          }
          process.stdin.pause();
        },
      };
    }
    return null;
  }
}

export interface HandleUiOptions {
  tty?: TtyChannel | null;
  openTty?: () => TtyChannel | null;
  signal?: AbortSignal;
  stderr?: Writable;
}

function formatBlockLines(text: string | undefined, maxLines = 18): string[] {
  if (!text) return [];
  const raw = text.replace(/\r\n/g, "\n").split("\n");
  if (raw.length <= maxLines) return raw;
  return [...raw.slice(0, maxLines), `… (${raw.length - maxLines} more lines)`];
}

function countRenderedRows(lines: string[], cols: number): number {
  const width = Math.max(20, cols || 80);
  let total = 0;
  for (const line of lines) {
    const plain = line.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
    total += Math.max(1, Math.ceil(plain.length / width));
  }
  return total;
}

const PLAN_APPROVE = "Approve and execute";
const PLAN_REFINE = "Refine plan";
const MAX_PLAN_BYTES = 1024 * 1024;

// Never follow a substituted symlink, block on a FIFO, or approve a truncated preview.
function readReviewPlan(path: string): string | undefined {
  if (!isAbsolute(path)) return;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_PLAN_BYTES) return;
      const bytes = Buffer.allocUnsafe(stat.size + 1);
      if (readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) return;
      // Keep even the BOM for exact comparison when OMP is about to re-read this file.
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, stat.size));
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

// Escape controls visibly: treating the document as terminal history could erase plan text.
function reviewText(text: string, multiline = false): string {
  return text.replace(/\r\n|[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (ch) => {
    if (multiline && ch.endsWith("\n")) return "\n  │ ";
    if (multiline && ch === "\t") return "    ";
    return ch === "\r\n" ? "\\r\\n" : `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

function promptPlanReview(
  req: RpcExtensionUIRequest,
  tty: TtyChannel,
  signal?: AbortSignal,
): Promise<RpcExtensionUIResponse> | RpcExtensionUIResponse {
  const cancelled = { type: "extension_ui_response", id: req.id, cancelled: true } as const;
  if (signal?.aborted) return cancelled;
  const path = typeof req.planFilePath === "string" ? req.planFilePath : "";
  tty.output.write(`${YELLOW}${BOLD}◆ Plan review${RESET}  ${reviewText(path)}\n`);
  if (req.options?.length !== 2 || req.options[0] !== PLAN_APPROVE || req.options[1] !== PLAN_REFINE) {
    tty.output.write(`${RED}  Unrecognized plan choices. Cancelled.${RESET}\n`);
    return cancelled;
  }
  const content = readReviewPlan(path);
  if (!content || !/\S/.test(content)) {
    tty.output.write(`${RED}  Cannot review plan. Expected a non-empty, regular UTF-8 file up to 1 MiB. Cancelled.${RESET}\n`);
    return cancelled;
  }

  // OMP's title contains only a preview. Leave the full document in scrollback
  // and redraw just the question and choices as the selection moves.
  tty.output.write(`  │ ${reviewText(content, true)}\n`);
  const question = req.title?.split("\n", 1)[0] || "Approve this plan and start implementation?";
  return promptSelect({
    type: req.type, id: req.id, method: req.method, timeout: req.timeout,
    title: reviewText(question), options: req.options, initialIndex: 1,
  }, tty, signal, { path, content });
}

async function promptSelect(
  req: RpcExtensionUIRequest,
  tty: TtyChannel,
  signal?: AbortSignal,
  plan?: { path: string; content: string },
): Promise<RpcExtensionUIResponse> {
  const options = Array.isArray(req.options) ? req.options : [];
  if (options.length === 0) {
    return { type: "extension_ui_response", id: req.id, cancelled: true };
  }

  const details = Array.isArray(req.optionDetails) ? req.optionDetails : [];
  let selected =
    typeof req.initialIndex === "number" && req.initialIndex >= 0 && req.initialIndex < options.length
      ? req.initialIndex
      : 0;
  const checkedSet = new Set<number>(Array.isArray(req.checkedIndices) ? req.checkedIndices : []);
  const marker = req.selectionMarker;
  const markableCount =
    typeof req.markableCount === "number" ? req.markableCount : options.length;

  const titleLines = formatBlockLines(req.title || "Select an option", 16);
  const msgLines = formatBlockLines(req.message, 16);

  const out = tty.output;
  const input = tty.input;
  const useRaw = Boolean(input.isTTY && typeof input.setRawMode === "function");

  let renderedRows = 0;
  const buildLines = (): string[] => {
    const lines: string[] = [];
    lines.push(`${YELLOW}${BOLD}◆ ${titleLines[0] || "Action required"}${RESET}`);
    for (let i = 1; i < titleLines.length; i++) {
      lines.push(`  ${DIM}${titleLines[i]}${RESET}`);
    }
    for (const ml of msgLines) {
      lines.push(`  ${ml}`);
    }
    for (let i = 0; i < options.length; i++) {
      const active = i === selected;
      const pointer = active ? `${CYAN}${BOLD}❯${RESET}` : " ";
      const num = `${DIM}${i + 1}.${RESET}`;
      let mark = "";
      if (marker && i < markableCount) {
        if (marker === "checkbox") {
          mark = checkedSet.has(i) ? "[x] " : "[ ] ";
        } else {
          mark = active ? "(●) " : "( ) ";
        }
      }
      const label = active ? `${BOLD}${options[i]}${RESET}` : options[i];
      const desc = details[i]?.description ? ` ${DIM}— ${details[i].description}${RESET}` : "";
      lines.push(`  ${pointer} ${num} ${mark}${label}${desc}`);
    }
    const hint = useRaw
      ? options.length <= 9
        ? `↑/↓ move · 1-${options.length} pick · Enter confirm · Esc deny/cancel`
        : "↑/↓ move · Enter confirm · Esc deny/cancel"
      : `Enter choice [1-${options.length}] (default ${selected + 1}, 'c' to cancel): `;
    lines.push(`  ${DIM}${hint}${RESET}`);
    return lines;
  };

  const render = () => {
    const lines = buildLines();
    if (renderedRows > 0 && useRaw) {
      out.write(`\x1b[${renderedRows}A\x1b[J`);
    }
    out.write(lines.join("\n") + (useRaw ? "\n" : ""));
    renderedRows = countRenderedRows(lines, out.columns || 80);
  };

  const finishRender = (summary: string) => {
    if (renderedRows > 0 && useRaw) {
      out.write(`\x1b[${renderedRows}A\x1b[J`);
    } else if (!useRaw) {
      out.write("\n");
    }
    out.write(`${summary}\n`);
  };

  const { promise, resolve: resolvePromise } = Promise.withResolvers<RpcExtensionUIResponse>();
  let settled = false;
  let escBuf = "";
  let lineBuf = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    clearTimeout(timer);
    timer = undefined;
    input.off("data", onData);
    input.off("end", onEnd);
    signal?.removeEventListener("abort", onAbort);
    if (useRaw) {
      try {
        input.setRawMode?.(false);
      } catch {
        // ignore
      }
    }
    input.pause?.();
  };

  const done = (resp: RpcExtensionUIResponse, summary: string) => {
    if (settled) return;
    settled = true;
    cleanup();
    finishRender(summary);
    resolvePromise(resp);
  };

  const onAbort = () => {
    done({ type: "extension_ui_response", id: req.id, cancelled: true }, `${DIM}  ✗ Cancelled${RESET}`);
  };

  const onEnd = () => {
    done({ type: "extension_ui_response", id: req.id, cancelled: true }, `${DIM}  ✗ Cancelled${RESET}`);
  };

  const confirmChoice = (idx: number) => {
    const value = options[idx];
    if (plan && value === PLAN_APPROVE && readReviewPlan(plan.path) !== plan.content) {
      done(
        { type: "extension_ui_response", id: req.id, cancelled: true },
        `${RED}  Plan changed or unavailable. Cancelled; request a fresh review.${RESET}`,
      );
      return;
    }
    const isDeny = /^deny\b/i.test(value);
    const badge = isDeny ? `${RED}✗${RESET}` : `${GREEN}✓${RESET}`;
    done(
      { type: "extension_ui_response", id: req.id, value },
      `  ${badge} ${DIM}${titleLines[0]}:${RESET} ${value}`,
    );
  };

  const onData = (chunk: Buffer | string) => {
    const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (!useRaw) {
      lineBuf += s;
      const nl = lineBuf.indexOf("\n");
      if (nl === -1) return;
      const ans = lineBuf.slice(0, nl).trim();
      if (!ans) {
        confirmChoice(selected);
        return;
      }
      if (/^(?:c|cancel|q|quit|esc)$/i.test(ans)) {
        done({ type: "extension_ui_response", id: req.id, cancelled: true }, `${DIM}  ✗ Cancelled${RESET}`);
        return;
      }
      const n = plan && !/^[12]$/.test(ans) ? NaN : Number.parseInt(ans, 10);
      if (Number.isInteger(n) && n >= 1 && n <= options.length) {
        confirmChoice(n - 1);
        return;
      }
      const exact = options.findIndex((o) => o.toLowerCase() === ans.toLowerCase());
      if (exact !== -1) {
        confirmChoice(exact);
        return;
      }
      done({ type: "extension_ui_response", id: req.id, cancelled: true }, `${DIM}  ✗ Cancelled${RESET}`);
      return;
    }

    // Don't mistake a pasted command or digits inside an unrelated terminal
    // escape sequence for an explicit plan approval shortcut.
    if (plan && !/^(?:[jkJK]|\x1b(?:\[|O)[AB])*[12]?(?:\r\n?|\n)?$/.test(s)) {
      onAbort();
      return;
    }
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (escBuf) {
        escBuf += ch;
        if (escBuf === "\x1b[" || escBuf === "\x1bO") continue;
        if (escBuf === "\x1b[A" || escBuf === "\x1bOA") {
          selected = (selected - 1 + options.length) % options.length;
          escBuf = "";
          render();
          continue;
        }
        if (escBuf === "\x1b[B" || escBuf === "\x1bOB") {
          selected = (selected + 1) % options.length;
          escBuf = "";
          render();
          continue;
        }
        escBuf = "";
        continue;
      }

      if (ch === "\x1b") {
        if (i + 1 < s.length && (s[i + 1] === "[" || s[i + 1] === "O")) {
          escBuf = "\x1b";
          continue;
        }
        done({ type: "extension_ui_response", id: req.id, cancelled: true }, `${DIM}  ✗ Cancelled${RESET}`);
        return;
      }
      if (ch === "\x03" || ch === "q" || ch === "Q") {
        done({ type: "extension_ui_response", id: req.id, cancelled: true }, `${DIM}  ✗ Cancelled${RESET}`);
        return;
      }
      if (ch === "\r" || ch === "\n") {
        confirmChoice(selected);
        return;
      }
      if (ch === "k" || ch === "K") {
        selected = (selected - 1 + options.length) % options.length;
        render();
        continue;
      }
      if (ch === "j" || ch === "J") {
        selected = (selected + 1) % options.length;
        render();
        continue;
      }
      if (options.length <= 9 && ch >= "1" && ch <= String(options.length)) {
        confirmChoice(Number.parseInt(ch, 10) - 1);
        return;
      }
    }
  };

  if (signal?.aborted) {
    onAbort();
    return promise;
  }

  if (typeof req.timeout === "number" && req.timeout > 0) {
    timer = setTimeout(() => {
      done(
        { type: "extension_ui_response", id: req.id, cancelled: true, timedOut: true },
        `${DIM}  ✗ Timed out${RESET}`,
      );
    }, req.timeout);
  }

  signal?.addEventListener("abort", onAbort, { once: true });
  if (useRaw) {
    try {
      input.setRawMode?.(true);
    } catch {
      // fallback gracefully
    }
  }
  input.resume?.();
  input.on("data", onData);
  input.on("end", onEnd);
  render();
  return promise;
}

async function promptConfirm(
  req: RpcExtensionUIRequest,
  tty: TtyChannel,
  signal?: AbortSignal,
): Promise<RpcExtensionUIResponse> {
  const titleLines = formatBlockLines(req.title || "Confirm", 12);
  const msgLines = formatBlockLines(req.message, 12);
  const out = tty.output;
  const input = tty.input;
  const useRaw = Boolean(input.isTTY && typeof input.setRawMode === "function");

  out.write(`${YELLOW}${BOLD}◆ ${titleLines[0]}${RESET}\n`);
  for (let i = 1; i < titleLines.length; i++) out.write(`  ${DIM}${titleLines[i]}${RESET}\n`);
  for (const ml of msgLines) out.write(`  ${ml}\n`);
  out.write(`  ${DIM}[y/N]: ${RESET}`);

  const { promise, resolve: resolvePromise } = Promise.withResolvers<RpcExtensionUIResponse>();
  let settled = false;
  let lineBuf = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    clearTimeout(timer);
    input.off("data", onData);
    input.off("end", onEnd);
    signal?.removeEventListener("abort", onAbort);
    if (useRaw) {
      try {
        input.setRawMode?.(false);
      } catch {
        // ignore
      }
    }
    input.pause?.();
  };

  const done = (confirmed: boolean, timedOut = false, cancelled = false) => {
    if (settled) return;
    settled = true;
    cleanup();
    out.write(confirmed ? `${GREEN}yes${RESET}\n` : `${DIM}${timedOut ? "timed out" : "no"}${RESET}\n`);
    if (cancelled) {
      resolvePromise({
        type: "extension_ui_response",
        id: req.id,
        cancelled: true,
        ...(timedOut ? { timedOut: true } : {}),
      });
    } else {
      resolvePromise({ type: "extension_ui_response", id: req.id, confirmed });
    }
  };

  const onAbort = () => done(false, false, true);
  const onEnd = () => done(false, false, true);

  const onData = (chunk: Buffer | string) => {
    const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (!useRaw) {
      lineBuf += s;
      const nl = lineBuf.indexOf("\n");
      if (nl === -1) return;
      const ans = lineBuf.slice(0, nl).trim().toLowerCase();
      done(ans === "y" || ans === "yes");
      return;
    }
    const ch = s[0];
    if (ch === "y" || ch === "Y") return done(true);
    if (ch === "n" || ch === "N" || ch === "\r" || ch === "\n") return done(false);
    if (ch === "\x1b" || ch === "\x03") return done(false, false, true);
  };

  if (signal?.aborted) {
    onAbort();
    return promise;
  }
  if (typeof req.timeout === "number" && req.timeout > 0) {
    timer = setTimeout(() => done(false, true, true), req.timeout);
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  if (useRaw) {
    try {
      input.setRawMode?.(true);
    } catch {
      // ignore
    }
  }
  input.resume?.();
  input.on("data", onData);
  input.on("end", onEnd);
  return promise;
}

async function promptInput(
  req: RpcExtensionUIRequest,
  tty: TtyChannel,
  signal?: AbortSignal,
): Promise<RpcExtensionUIResponse> {
  const titleLines = formatBlockLines(req.title || "Input", 8);
  const out = tty.output;
  const input = tty.input;
  const secret = req.secret === true;
  const useRaw = Boolean(input.isTTY && typeof input.setRawMode === "function");

  out.write(`${YELLOW}${BOLD}◆ ${titleLines[0]}${RESET}\n`);
  for (let i = 1; i < titleLines.length; i++) out.write(`  ${DIM}${titleLines[i]}${RESET}\n`);
  if (req.placeholder) out.write(`  ${DIM}(${req.placeholder})${RESET}\n`);
  out.write(`  ${CYAN}>${RESET} `);

  const { promise, resolve: resolvePromise } = Promise.withResolvers<RpcExtensionUIResponse>();
  let settled = false;
  let buf = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    clearTimeout(timer);
    input.off("data", onData);
    input.off("end", onEnd);
    signal?.removeEventListener("abort", onAbort);
    if (useRaw) {
      try {
        input.setRawMode?.(false);
      } catch {
        // ignore
      }
    }
    input.pause?.();
  };

  const finish = (resp: RpcExtensionUIResponse) => {
    if (settled) return;
    settled = true;
    cleanup();
    out.write("\n");
    resolvePromise(resp);
  };

  const onAbort = () => finish({ type: "extension_ui_response", id: req.id, cancelled: true });
  const onEnd = () => finish({ type: "extension_ui_response", id: req.id, cancelled: true });

  const onData = (chunk: Buffer | string) => {
    const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (!useRaw) {
      buf += s;
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const val = buf.slice(0, nl).replace(/\r$/, "");
      finish({ type: "extension_ui_response", id: req.id, value: val });
      return;
    }

    for (const ch of s) {
      if (ch === "\r" || ch === "\n") {
        finish({ type: "extension_ui_response", id: req.id, value: buf });
        return;
      }
      if (ch === "\x03" || ch === "\x1b") {
        finish({ type: "extension_ui_response", id: req.id, cancelled: true });
        return;
      }
      if (ch === "\x7f" || ch === "\b") {
        if (buf.length > 0) {
          buf = buf.slice(0, -1);
          out.write("\b \b");
        }
        continue;
      }
      if (ch >= " ") {
        buf += ch;
        out.write(secret ? "*" : ch);
      }
    }
  };

  if (signal?.aborted) {
    onAbort();
    return promise;
  }
  if (typeof req.timeout === "number" && req.timeout > 0) {
    timer = setTimeout(
      () => finish({ type: "extension_ui_response", id: req.id, cancelled: true, timedOut: true }),
      req.timeout,
    );
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  if (useRaw) {
    try {
      input.setRawMode?.(true);
    } catch {
      // ignore
    }
  }
  input.resume?.();
  input.on("data", onData);
  input.on("end", onEnd);
  return promise;
}

function promptEditor(req: RpcExtensionUIRequest): RpcExtensionUIResponse {
  const editor = process.env.VISUAL || process.env.EDITOR || "";
  if (!editor) {
    return { type: "extension_ui_response", id: req.id, cancelled: true };
  }
  const tmpFile = join(tmpdir(), `omp-zsh-edit-${process.pid}-${Date.now()}.md`);
  try {
    writeFileSync(tmpFile, req.prefill || "", { mode: 0o600 });
    const ttyFd = openSync("/dev/tty", "r+");
    try {
      const res = spawnSync(editor, [tmpFile], {
        stdio: [ttyFd, ttyFd, ttyFd],
        shell: true,
      });
      if (res.status !== 0) {
        return { type: "extension_ui_response", id: req.id, cancelled: true };
      }
      return { type: "extension_ui_response", id: req.id, value: readFileSync(tmpFile, "utf8") };
    } finally {
      closeSync(ttyFd);
    }
  } catch {
    return { type: "extension_ui_response", id: req.id, cancelled: true };
  } finally {
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * Handles an inbound `extension_ui_request` frame from `omp --mode rpc`.
 * Returns `null` for fire-and-forget presentation methods, or the exact
 * `RpcExtensionUIResponse` to send back on stdin.
 */
export async function handleExtensionUiRequest(
  req: RpcExtensionUIRequest,
  opts: HandleUiOptions = {},
): Promise<RpcExtensionUIResponse | null> {
  const stderr = opts.stderr ?? process.stderr;

  if (req.method === "notify") {
    const severity = req.notifyType || req.level;
    if ((severity === "error" || severity === "warning") && req.message) {
      stderr.write(`${DIM}${req.message}${RESET}\n`);
    }
    return null;
  }
  if (req.method === "open_url") {
    const target = req.launchUrl || req.url;
    if (target) {
      stderr.write(`${CYAN}${target}${RESET}\n`);
      if (req.instructions) stderr.write(`${DIM}${req.instructions}${RESET}\n`);
    }
    return null;
  }
  if (isFireAndForgetUiMethod(req.method)) {
    return null;
  }

  if (req.method === "form" || req.method === "ask") {
    stderr.write(
      `${DIM}  Interactive ${req.method} dialog cancelled in inline mode (use :tui for interactive forms).${RESET}\n`,
    );
    return { type: "extension_ui_response", id: req.id, cancelled: true };
  }

  if (req.method === "editor") {
    return promptEditor(req);
  }

  const ownedTty = opts.tty === undefined ? (opts.openTty ?? openDevTty)() : opts.tty;
  const shouldClose = opts.tty === undefined && ownedTty !== null;
  if (!ownedTty) {
    return { type: "extension_ui_response", id: req.id, cancelled: true };
  }

  try {
    if (req.method === "select") {
      if (req.approval === true && (req.planFilePath !== undefined ||
          (req.options?.[0] === PLAN_APPROVE && req.options[1] === PLAN_REFINE))) {
        return await promptPlanReview(req, ownedTty, opts.signal);
      }
      return await promptSelect(req, ownedTty, opts.signal);
    }
    if (req.method === "confirm") {
      return await promptConfirm(req, ownedTty, opts.signal);
    }
    if (req.method === "input") {
      return await promptInput(req, ownedTty, opts.signal);
    }
    return { type: "extension_ui_response", id: req.id, cancelled: true };
  } finally {
    if (shouldClose) {
      ownedTty.close();
    }
  }
}
