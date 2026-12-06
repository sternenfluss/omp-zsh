import { spawnSync } from "node:child_process";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const ITALIC = "\x1b[3m";
const UNDERLINE = "\x1b[4m";
const STRIKE = "\x1b[9m";
const GREEN = "\x1b[32m";
const CYAN = "\x1b[36m";
const MAGENTA = "\x1b[35m";
const BRIGHT_CYAN = "\x1b[1;36m";
const BRIGHT_BLUE = "\x1b[1;34m";
const GREY = "\x1b[38;5;242m";
const MUTED = "\x1b[38;5;248m";
const CODE_FG = "\x1b[38;5;222m";

const ANSI_TOKEN_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~])/g;
const BULLETS = ["•", "◦", "▪"] as const;

export type CodeHighlighter = (code: string, lang: string) => string;

let batAvailable: boolean | null = null;

function hasBat(): boolean {
  if (batAvailable !== null) return batAvailable;
  const res = spawnSync("bat", ["--version"], { stdio: "ignore" });
  batAvailable = res.status === 0;
  return batAvailable;
}

export function highlightWithBat(code: string, lang: string): string {
  if (!code) return "";
  if (hasBat()) {
    const args = [
      "--color=always",
      "--style=plain",
      "--paging=never",
      "--theme=OneHalfDark",
    ];
    if (lang) {
      args.push(`--language=${lang}`);
    } else {
      args.push("--language=txt");
    }
    const res = spawnSync("bat", args, {
      input: code,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    if (res.status === 0 && typeof res.stdout === "string" && res.stdout.length > 0) {
      return res.stdout.replace(/\n$/, "");
    }
    // Retry as plain text if language name is unknown to bat
    if (lang) {
      const fallback = spawnSync(
        "bat",
        ["--color=always", "--style=plain", "--paging=never", "--theme=OneHalfDark", "--language=txt"],
        { input: code, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
      );
      if (fallback.status === 0 && typeof fallback.stdout === "string" && fallback.stdout.length > 0) {
        return fallback.stdout.replace(/\n$/, "");
      }
    }
  }
  return code
    .split("\n")
    .map((line) => `${CODE_FG}${line}${RESET}`)
    .join("\n");
}

function visibleWidth(text: string): number {
  return Bun.stringWidth(text);
}

function liveTermWidth(): number {
  const candidates = [
    process.stdout.columns,
    process.stderr.columns,
    Number(process.env.COLUMNS),
  ];
  for (const cols of candidates) {
    if (typeof cols === "number" && Number.isFinite(cols) && cols >= 24) {
      return Math.floor(cols);
    }
  }
  return 80;
}

export interface FormatInlineOptions {
  osc8?: boolean;
  baseStyle?: string;
}

/**
 * Formats inline Markdown spans (code spans including multi-backtick fences,
 * links with optional OSC-8 hyperlinks, bold, italic, strikethrough) while
 * keeping inline code protected and restoring any enclosing `baseStyle` after
 * inner resets.
 */
export function formatInline(text: string, options: FormatInlineOptions = {}): string {
  const osc8 = options.osc8 ?? true;
  const baseStyle = options.baseStyle ?? "";
  const restore = baseStyle ? `${RESET}${baseStyle}` : RESET;

  // Extract inline code spans (`...`, ``...``) into placeholders so inner
  // punctuation isn't touched and bold/italic can wrap around code spans.
  const codeSpans: string[] = [];
  let masked = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
      const delim = "`".repeat(ticks);
      const close = text.indexOf(delim, i + ticks);
      if (close !== -1 && text[close + ticks] !== "`") {
        let body = text.slice(i + ticks, close);
        if (ticks > 1 && body.length >= 2 && body.startsWith(" ") && body.endsWith(" ") && body.trim().length > 0) {
          body = body.slice(1, -1);
        }
        const idx = codeSpans.length;
        codeSpans.push(body);
        masked += `\uE000${idx}\uE001`;
        i = close + ticks;
        continue;
      }
      masked += delim;
      i += ticks;
      continue;
    }
    masked += text[i++];
  }

  let out = masked;
  // Links: [label](url) -> clickable OSC-8 hyperlink + dim (url)
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const styledLabel = `${UNDERLINE}${CYAN}${label}${RESET}`;
    const linked = osc8 ? `\x1b]8;;${url}\x07${styledLabel}\x1b]8;;\x07` : styledLabel;
    return `${linked} ${GREY}(${url})${restore}`;
  });
  // Bold + italic: ***text***
  out = out.replace(/\*\*\*([^*]+)\*\*\*/g, `${BOLD}${ITALIC}$1${restore}`);
  // Bold: **text** or __text__
  out = out.replace(/\*\*([^*]+)\*\*/g, (_m, inner: string) => {
    const restoredInner = inner.replace(/\uE000(\d+)\uE001/g, (_c, idx: string) => {
      return `${CODE_FG}${codeSpans[Number(idx)]}${RESET}${baseStyle}${BOLD}`;
    });
    return `${BOLD}${restoredInner}${restore}`;
  });
  out = out.replace(/(?<!\w)__([^_]+)__(?!\w)/g, (_m, inner: string) => {
    const restoredInner = inner.replace(/\uE000(\d+)\uE001/g, (_c, idx: string) => {
      return `${CODE_FG}${codeSpans[Number(idx)]}${RESET}${baseStyle}${BOLD}`;
    });
    return `${BOLD}${restoredInner}${restore}`;
  });
  // Strikethrough: ~~text~~
  out = out.replace(/~~([^~]+)~~/g, `${STRIKE}${MUTED}$1${restore}`);
  // Italic: *text* or _text_
  out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, `${ITALIC}$1${restore}`);
  out = out.replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, `${ITALIC}$1${restore}`);

  // Restore remaining top-level inline code spans
  out = out.replace(/\uE000(\d+)\uE001/g, (_m, idx: string) => `${CODE_FG}${codeSpans[Number(idx)]}${restore}`);
  return out;
}

/**
 * Wraps an ANSI-styled single line to `maxWidth` visible columns without
 * breaking inside ANSI CSI or OSC escape sequences.
 */
export function wrapAnsiLine(line: string, maxWidth: number): string[] {
  if (maxWidth <= 0 || visibleWidth(line) <= maxWidth) return [line];

  // Tokenize into alternating ANSI escapes and visible text runs
  const chunks: Array<{ ansi: boolean; text: string }> = [];
  let lastIndex = 0;
  for (const match of line.matchAll(ANSI_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) chunks.push({ ansi: false, text: line.slice(lastIndex, idx) });
    chunks.push({ ansi: true, text: match[0] });
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < line.length) chunks.push({ ansi: false, text: line.slice(lastIndex) });

  // Split visible chunks into word/space atoms while attaching leading ANSI codes
  const atoms: Array<{ text: string; width: number; isSpace: boolean }> = [];
  let pendingAnsi = "";
  for (const chunk of chunks) {
    if (chunk.ansi) {
      pendingAnsi += chunk.text;
      continue;
    }
    const parts = chunk.text.match(/\s+|\S+/g) ?? [];
    for (const part of parts) {
      const isSpace = /^\s+$/.test(part);
      atoms.push({ text: pendingAnsi + part, width: visibleWidth(part), isSpace });
      pendingAnsi = "";
    }
  }
  if (pendingAnsi) {
    if (atoms.length > 0) atoms[atoms.length - 1].text += pendingAnsi;
    else atoms.push({ text: pendingAnsi, width: 0, isSpace: false });
  }

  const lines: string[] = [];
  let cur = "";
  let curW = 0;
  let activeSgr = "";

  const updateSgr = (segment: string): void => {
    for (const m of segment.matchAll(ANSI_TOKEN_RE)) {
      const seq = m[0];
      if (!seq.startsWith("\x1b[")) continue;
      if (seq === RESET) activeSgr = "";
      else activeSgr += seq;
    }
  };

  const splitOversizedAtom = (atomText: string): void => {
    let idx = 0;
    let leadingAnsi = "";
    while (idx < atomText.length) {
      const sub = atomText.slice(idx);
      const m = sub.match(/^\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~])/);
      if (!m) break;
      leadingAnsi += m[0];
      idx += m[0].length;
    }
    if (leadingAnsi) {
      cur += leadingAnsi;
      updateSgr(leadingAnsi);
    }
    let trailingAnsi = "";
    let body = atomText.slice(idx);
    const tailMatch = body.match(/((?:\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]))+)$/);
    if (tailMatch) {
      trailingAnsi = tailMatch[1];
      body = body.slice(0, body.length - trailingAnsi.length);
    }
    for (const ch of body) {
      const cw = visibleWidth(ch);
      if (curW > 0 && curW + cw > maxWidth) {
        lines.push(cur + (activeSgr ? RESET : ""));
        cur = activeSgr;
        curW = 0;
      }
      cur += ch;
      curW += cw;
    }
    if (trailingAnsi) {
      cur += trailingAnsi;
      updateSgr(trailingAnsi);
    }
  };

  for (const atom of atoms) {
    if (curW === 0 && atom.isSpace) {
      // Carry any ANSI codes attached to dropped leading whitespace
      const escapes = atom.text.match(ANSI_TOKEN_RE)?.join("") ?? "";
      if (escapes) {
        cur += escapes;
        updateSgr(escapes);
      }
      continue;
    }
    if (curW > 0 && curW + atom.width > maxWidth) {
      lines.push(cur.replace(/[ \t]+$/, "") + (activeSgr ? RESET : ""));
      if (atom.isSpace) {
        const escapes = atom.text.match(ANSI_TOKEN_RE)?.join("") ?? "";
        updateSgr(escapes);
        cur = activeSgr;
        curW = 0;
        continue;
      }
      cur = activeSgr;
      curW = 0;
    }
    if (!atom.isSpace && atom.width > maxWidth) {
      splitOversizedAtom(atom.text);
      continue;
    }
    cur += atom.text;
    curW += atom.width;
    updateSgr(atom.text);
  }
  if (cur.length > 0 || lines.length === 0) {
    lines.push(cur);
  }
  return lines;
}

type Alignment = "left" | "center" | "right";

function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith("|") && trimmed.endsWith("|")
    ? trimmed.slice(1, -1)
    : trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && inner[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(sepLine: string): Alignment[] | null {
  const trimmed = sepLine.trim();
  if (!/^\|?(?:\s*:?-{1,}:?\s*\|)+\s*:?-{1,}:?\s*\|?$/.test(trimmed) && !/^\|\s*:?-{1,}:?\s*\|$/.test(trimmed)) {
    return null;
  }
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return null;
  const aligns: Alignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : "left");
  }
  return aligns;
}

function padCell(styled: string, width: number, align: Alignment): string {
  const w = visibleWidth(styled);
  const diff = Math.max(0, width - w);
  if (diff === 0) return styled;
  if (align === "right") return " ".repeat(diff) + styled;
  if (align === "center") {
    const left = Math.floor(diff / 2);
    return " ".repeat(left) + styled + " ".repeat(diff - left);
  }
  return styled + " ".repeat(diff);
}

function renderBoxTable(rawLines: string[], maxWidth: number, osc8: boolean): string | null {
  if (rawLines.length < 2) return null;
  const aligns = parseTableAlignments(rawLines[1]);
  if (!aligns) return null;

  const headerCells = splitTableRow(rawLines[0]);
  const bodyRows = rawLines.slice(2).map(splitTableRow);
  const colCount = Math.max(aligns.length, headerCells.length, ...bodyRows.map((r) => r.length));
  if (colCount === 0) return null;

  while (aligns.length < colCount) aligns.push("left");

  const styledHeader = Array.from({ length: colCount }, (_, c) =>
    `${BOLD}${formatInline(headerCells[c] ?? "", { osc8, baseStyle: BOLD })}${RESET}`,
  );
  const styledBody = bodyRows.map((row) =>
    Array.from({ length: colCount }, (_, c) => formatInline(row[c] ?? "", { osc8 })),
  );

  const naturalWidths = Array.from({ length: colCount }, (_, c) => {
    let maxW = visibleWidth(styledHeader[c]);
    for (const row of styledBody) maxW = Math.max(maxW, visibleWidth(row[c]));
    return Math.max(3, maxW);
  });

  // Borders + padding consume `3 * colCount + 1` columns (`│ ` + ` │ ` + ` │`)
  const overhead = colCount * 3 + 1;
  const budget = Math.max(colCount * 4, maxWidth - overhead);
  const colWidths = [...naturalWidths];
  let sum = colWidths.reduce((a, b) => a + b, 0);
  while (sum > budget) {
    let widest = 0;
    for (let c = 1; c < colCount; c++) {
      if (colWidths[c] > colWidths[widest]) widest = c;
    }
    if (colWidths[widest] <= 4) break;
    colWidths[widest]--;
    sum--;
  }

  const rule = (l: string, m: string, r: string) =>
    `${GREY}${l}${colWidths.map((w) => "─".repeat(w + 2)).join(m)}${r}${RESET}\n`;

  const emitRow = (cells: string[]): string => {
    const wrapped = cells.map((cell, c) => wrapAnsiLine(cell, colWidths[c]));
    const height = Math.max(1, ...wrapped.map((lines) => lines.length));
    let out = "";
    for (let lineIdx = 0; lineIdx < height; lineIdx++) {
      const rendered = wrapped.map((lines, c) => padCell(lines[lineIdx] ?? "", colWidths[c], aligns[c]));
      out += `${GREY}│${RESET} ${rendered.join(` ${GREY}│${RESET} `)} ${GREY}│${RESET}\n`;
    }
    return out;
  };

  let out = rule("┌", "┬", "┐");
  out += emitRow(styledHeader);
  out += rule("├", "┼", "┤");
  for (const row of styledBody) {
    out += emitRow(row);
  }
  out += rule("└", "┴", "┘");
  return out;
}

export interface StreamingMarkdownOptions {
  isTTY: boolean;
  highlightCode?: CodeHighlighter;
  width?: number;
  osc8?: boolean;
}

export class StreamingMarkdownRenderer {
  private readonly isTTY: boolean;
  private readonly highlightCode: CodeHighlighter;
  private readonly fixedWidth?: number;
  private readonly osc8: boolean;
  private lineBuffer = "";
  private inFence = false;
  private fenceChar = "";
  private fenceLen = 0;
  private fenceLang = "";
  private fenceLines: string[] = [];
  private tableLines: string[] = [];

  constructor(options: StreamingMarkdownOptions) {
    this.isTTY = options.isTTY;
    this.highlightCode = options.highlightCode ?? highlightWithBat;
    this.fixedWidth = options.width;
    this.osc8 = options.osc8 ?? true;
  }

  private getWidth(): number {
    return this.fixedWidth ?? liveTermWidth();
  }

  push(delta: string): string {
    if (!delta) return "";
    if (!this.isTTY) return delta;

    this.lineBuffer += delta;
    let out = "";
    while (true) {
      const nl = this.lineBuffer.indexOf("\n");
      if (nl === -1) break;
      const line = this.lineBuffer.slice(0, nl);
      this.lineBuffer = this.lineBuffer.slice(nl + 1);
      out += this.renderCompleteLine(line);
    }
    return out;
  }

  flush(): string {
    if (!this.isTTY) return "";
    let out = "";
    if (this.lineBuffer.length > 0) {
      const rem = this.lineBuffer;
      this.lineBuffer = "";
      out += this.renderCompleteLine(rem);
    }
    if (this.tableLines.length > 0) {
      out += this.flushTable();
    }
    if (this.inFence) {
      out += this.emitFenceBody();
      this.resetFence();
    }
    return out;
  }

  private frameWidth(): number {
    return Math.max(24, this.getWidth());
  }

  private resetFence(): void {
    this.inFence = false;
    this.fenceChar = "";
    this.fenceLen = 0;
    this.fenceLang = "";
    this.fenceLines = [];
  }

  private emitFenceBody(): string {
    const rawCode = this.fenceLines.join("\n");
    const highlighted = rawCode.length > 0 ? this.highlightCode(rawCode, this.fenceLang) : "";
    const avail = Math.max(20, this.getWidth() - 2);
    let out = "";
    if (highlighted.length > 0) {
      for (const l of highlighted.split("\n")) {
        const wrapped = visibleWidth(l) > avail ? wrapAnsiLine(l, avail) : [l];
        for (const wl of wrapped) {
          out += `${GREY}│${RESET} ${wl}${RESET}\n`;
        }
      }
    }
    out += `${GREY}╰${"─".repeat(Math.max(20, this.frameWidth() - 1))}${RESET}\n`;
    return out;
  }

  private flushTable(): string {
    const lines = this.tableLines;
    this.tableLines = [];
    const box = renderBoxTable(lines, this.getWidth(), this.osc8);
    if (box !== null) return box;
    return lines.map((l) => this.renderNonTableLine(l)).join("");
  }

  private isTableCandidate(line: string): boolean {
    return /^\s*\|.*\|\s*$/.test(line);
  }

  private renderCompleteLine(line: string): string {
    if (this.inFence) {
      const closeMatch = line.match(/^\s*([`~]{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === this.fenceChar &&
        closeMatch[1].length >= this.fenceLen
      ) {
        const out = this.emitFenceBody();
        this.resetFence();
        return out;
      }
      this.fenceLines.push(line);
      return "";
    }

    if (this.isTableCandidate(line)) {
      this.tableLines.push(line);
      return "";
    }

    let prefix = "";
    if (this.tableLines.length > 0) {
      prefix = this.flushTable();
    }
    return prefix + this.renderNonTableLine(line);
  }

  private renderWrapped(prefix: string, contPrefix: string, body: string): string {
    const prefixW = visibleWidth(prefix);
    const avail = Math.max(20, this.getWidth() - prefixW);
    const wrapped = wrapAnsiLine(body, avail);
    return wrapped
      .map((line, idx) => `${idx === 0 ? prefix : contPrefix}${line}\n`)
      .join("");
  }

  private renderNonTableLine(line: string): string {
    const openMatch = line.match(/^\s*([`~]{3,})\s*([^\s`~]*)\s*$/);
    if (openMatch) {
      this.inFence = true;
      this.fenceChar = openMatch[1][0];
      this.fenceLen = openMatch[1].length;
      this.fenceLang = openMatch[2] || "";
      this.fenceLines = [];
      const label = this.fenceLang ? ` ${this.fenceLang} ` : "";
      const dashes = Math.max(2, this.frameWidth() - 3 - label.length);
      return `${GREY}╭──${label}${"─".repeat(dashes)}${RESET}\n`;
    }

    // Horizontal rule
    if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) {
      return `${GREY}${"─".repeat(this.frameWidth())}${RESET}\n`;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const color = level <= 2 ? BRIGHT_CYAN : level === 3 ? BRIGHT_BLUE : `${BOLD}${MAGENTA}`;
      const rendered = formatInline(headingMatch[2], { osc8: this.osc8, baseStyle: color });
      const headWrapped = this.renderWrapped("", "", `${color}${rendered}${RESET}`);
      if (level === 1) {
        const ruleLen = Math.min(Math.max(visibleWidth(rendered), 12), this.frameWidth());
        return `${headWrapped}${GREY}${"─".repeat(ruleLen)}${RESET}\n`;
      }
      return headWrapped;
    }

    // Nested blockquotes (> > ...)
    const quoteMatch = line.match(/^\s*((?:>\s*)+)(.*)$/);
    if (quoteMatch) {
      const depth = (quoteMatch[1].match(/>/g) ?? []).length;
      const bars = `${GREY}${"│ ".repeat(depth)}${RESET}`;
      const qStyle = `${ITALIC}${MUTED}`;
      const body = `${qStyle}${formatInline(quoteMatch[2], { osc8: this.osc8, baseStyle: qStyle })}${RESET}`;
      return this.renderWrapped(bars, bars, body);
    }

    // Task list items (- [x] / - [ ])
    const taskMatch = line.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.+)$/);
    if (taskMatch) {
      const indent = taskMatch[1];
      const checked = taskMatch[2].toLowerCase() === "x";
      const icon = checked ? `${GREEN}✓${RESET}` : `${CYAN}○${RESET}`;
      const baseStyle = checked ? MUTED : "";
      const body = checked
        ? `${MUTED}${formatInline(taskMatch[3], { osc8: this.osc8, baseStyle })}${RESET}`
        : formatInline(taskMatch[3], { osc8: this.osc8 });
      return this.renderWrapped(`${indent}${icon} `, `${indent}  `, body);
    }

    // Unordered list (nested bullet hierarchy)
    const ulMatch = line.match(/^(\s*)[-*+]\s+(.+)$/);
    if (ulMatch) {
      const indent = ulMatch[1];
      const depth = Math.min(BULLETS.length - 1, Math.floor(indent.replace(/\t/g, "  ").length / 2));
      const bullet = BULLETS[depth];
      const body = formatInline(ulMatch[2], { osc8: this.osc8 });
      return this.renderWrapped(`${indent}${CYAN}${bullet}${RESET} `, `${indent}  `, body);
    }

    // Ordered list
    const olMatch = line.match(/^(\s*)(\d+\.)\s+(.+)$/);
    if (olMatch) {
      const indent = olMatch[1];
      const num = olMatch[2];
      const body = formatInline(olMatch[3], { osc8: this.osc8 });
      return this.renderWrapped(`${indent}${CYAN}${num}${RESET} `, `${indent}${" ".repeat(num.length + 1)}`, body);
    }

    if (!line.trim()) return "\n";
    return this.renderWrapped("", "", formatInline(line, { osc8: this.osc8 }));
  }
}
