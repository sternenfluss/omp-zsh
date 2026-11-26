import { spawnSync } from "node:child_process";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const ITALIC = "\x1b[3m";
const UNDERLINE = "\x1b[4m";
const STRIKE = "\x1b[9m";
const CYAN = "\x1b[36m";
const BRIGHT_CYAN = "\x1b[1;36m";
const BRIGHT_BLUE = "\x1b[1;34m";
const GREY = "\x1b[38;5;242m";
const MUTED = "\x1b[38;5;248m";
const CODE_FG = "\x1b[38;5;222m";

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

export function formatInline(text: string): string {
  // Split by inline code spans first so formatting tokens inside `code` stay literal
  const parts = text.split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (part.length >= 2 && part.startsWith("`") && part.endsWith("`")) {
        return `${CODE_FG}${part.slice(1, -1)}${RESET}`;
      }
      let out = part;
      // Links: [label](url)
      out = out.replace(
        /\[([^\]]+)\]\(([^)\s]+)\)/g,
        `${UNDERLINE}${CYAN}$1${RESET} ${GREY}($2)${RESET}`,
      );
      // Bold + italic: ***text***
      out = out.replace(/\*\*\*([^*]+)\*\*\*/g, `${BOLD}${ITALIC}$1${RESET}`);
      // Bold: **text** or __text__
      out = out.replace(/\*\*([^*]+)\*\*/g, `${BOLD}$1${RESET}`);
      out = out.replace(/(?<!\w)__([^_]+)__(?!\w)/g, `${BOLD}$1${RESET}`);
      // Strikethrough: ~~text~~
      out = out.replace(/~~([^~]+)~~/g, `${STRIKE}${MUTED}$1${RESET}`);
      // Italic: *text* or _text_
      out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, `${ITALIC}$1${RESET}`);
      out = out.replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, `${ITALIC}$1${RESET}`);
      return out;
    })
    .join("");
}

export interface StreamingMarkdownOptions {
  isTTY: boolean;
  highlightCode?: CodeHighlighter;
}

export class StreamingMarkdownRenderer {
  private readonly isTTY: boolean;
  private readonly highlightCode: CodeHighlighter;
  private lineBuffer = "";
  private inFence = false;
  private fenceChar = "";
  private fenceLen = 0;
  private fenceLang = "";
  private fenceLines: string[] = [];

  constructor(options: StreamingMarkdownOptions) {
    this.isTTY = options.isTTY;
    this.highlightCode = options.highlightCode ?? highlightWithBat;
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
    if (this.inFence) {
      out += this.emitFenceBody();
      this.resetFence();
    }
    return out;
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
    let out = "";
    if (highlighted.length > 0) {
      for (const l of highlighted.split("\n")) {
        out += `${GREY}│${RESET} ${l}${RESET}\n`;
      }
    }
    out += `${GREY}╰────────────────────${RESET}\n`;
    return out;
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

    const openMatch = line.match(/^\s*([`~]{3,})\s*([^\s`~]*)\s*$/);
    if (openMatch) {
      this.inFence = true;
      this.fenceChar = openMatch[1][0];
      this.fenceLen = openMatch[1].length;
      this.fenceLang = openMatch[2] || "";
      this.fenceLines = [];
      const label = this.fenceLang ? ` ${this.fenceLang} ` : "";
      return `${GREY}╭──${label}──────────────${RESET}\n`;
    }

    // Horizontal rule
    if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) {
      return `${GREY}────────────────────────────────────────${RESET}\n`;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const color = level <= 2 ? BRIGHT_CYAN : BRIGHT_BLUE;
      return `${color}${formatInline(headingMatch[2])}${RESET}\n`;
    }

    // Blockquote
    const quoteMatch = line.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      return `${GREY}│ ${ITALIC}${MUTED}${formatInline(quoteMatch[1])}${RESET}\n`;
    }

    // Unordered list
    const ulMatch = line.match(/^(\s*)[-*+]\s+(.+)$/);
    if (ulMatch) {
      return `${ulMatch[1]}${CYAN}•${RESET} ${formatInline(ulMatch[2])}\n`;
    }

    // Ordered list
    const olMatch = line.match(/^(\s*)(\d+\.)\s+(.+)$/);
    if (olMatch) {
      return `${olMatch[1]}${CYAN}${olMatch[2]}${RESET} ${formatInline(olMatch[3])}\n`;
    }

    // Markdown table separator / rows
    if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) {
      return `${DIM}${GREY}${line}${RESET}\n`;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const styled = line.replace(/\|/g, `${GREY}│${RESET}`);
      return `${formatInline(styled)}\n`;
    }

    return `${formatInline(line)}\n`;
  }
}
