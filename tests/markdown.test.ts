import { describe, expect, test } from "bun:test";
import { formatInline, StreamingMarkdownRenderer, wrapAnsiLine } from "../src/markdown.ts";

describe("formatInline", () => {
  test("highlights inline code without interpreting markdown tokens inside it", () => {
    const out = formatInline("Use `foo_bar**baz**` and **bold**");
    expect(out).toContain("\x1b[38;5;222mfoo_bar**baz**\x1b[0m");
    expect(out).toContain("\x1b[1mbold\x1b[0m");
  });

  test("formats links, italic, and strikethrough", () => {
    const out = formatInline("See [docs](https://example.com) *note* ~~old~~");
    expect(out).toContain("\x1b[4m\x1b[36mdocs\x1b[0m");
    expect(out).toContain("(https://example.com)");
    expect(out).toContain("\x1b[3mnote\x1b[0m");
    expect(out).toContain("\x1b[9m");
    expect(out).toContain("\x1b]8;;https://example.com\x07");
  });

  test("supports multi-backtick code spans and inline code inside bold spans", () => {
    const out = formatInline("Run **use ``a `b` c`` now**");
    expect(out).toContain("\x1b[1muse \x1b[38;5;222ma `b` c\x1b[0m\x1b[1m now\x1b[0m");
  });

  test("allows disabling OSC-8 hyperlinks", () => {
    const out = formatInline("[site](https://example.com)", { osc8: false });
    expect(out).not.toContain("\x1b]8;;");
    expect(out).toContain("\x1b[4m\x1b[36msite\x1b[0m");
  });
});

describe("StreamingMarkdownRenderer", () => {
  test("streams plain text untouched when not a TTY", () => {
    const r = new StreamingMarkdownRenderer({ isTTY: false });
    expect(r.push("**bold** `code`")).toBe("**bold** `code`");
    expect(r.flush()).toBe("");
  });

  test("renders headings, lists, and fenced code blocks across split chunks", () => {
    const seen: Array<{ code: string; lang: string }> = [];
    const r = new StreamingMarkdownRenderer({
      isTTY: true,
      highlightCode: (code, lang) => {
        seen.push({ code, lang });
        return `<HL:${lang}>${code}</HL>`;
      },
    });

    let out = "";
    out += r.push("## Title\n- item `x`\n```py");
    out += r.push("thon\ndef add(a, b):\n    return a + b\n```\nDone");
    out += r.flush();

    expect(out).toContain("\x1b[1;36mTitle\x1b[0m");
    expect(out).toContain("•");
    expect(out).toContain("╭── python");
    expect(out).toContain("<HL:python>def add(a, b):");
    expect(out).toContain("    return a + b</HL>");
    expect(out).toContain("╰────────────────────");
    expect(out).toContain("Done");
    expect(seen).toEqual([{ code: "def add(a, b):\n    return a + b", lang: "python" }]);
  });

  test("flushes unclosed code fence cleanly at stream end", () => {
    const r = new StreamingMarkdownRenderer({
      isTTY: true,
      highlightCode: (code) => code,
    });
    const out = r.push("```sh\necho hi\n") + r.flush();
    expect(out).toContain("╭── sh");
    expect(out).toContain("echo hi");
    expect(out).toContain("╰────────────────────");
  });

  test("renders buffered box-drawn aligned Markdown tables across split chunks", () => {
    const r = new StreamingMarkdownRenderer({ isTTY: true, width: 60, osc8: false });
    const out =
      r.push("| Name | Score | Note |\n| :--- | ---: | :---: |\n| Alice | 100 | **top** |\n| Bob | ") +
      r.push("42 | `ok` |\nAfter table\n") +
      r.flush();
    expect(out).toContain("┌");
    expect(out).toContain("┬");
    expect(out).toContain("├");
    expect(out).toContain("└");
    expect(out).toContain("Alice");
    expect(out).toContain("100");
    expect(out).toContain("\x1b[1mtop\x1b[0m");
    expect(out).toContain("\x1b[38;5;222mok\x1b[0m");
    expect(out).toContain("After table");
  });

  test("renders H1 underline, task checkboxes, nested bullets, and nested blockquotes", () => {
    const r = new StreamingMarkdownRenderer({ isTTY: true, width: 60, osc8: false });
    const out =
      r.push("# Heading One\n- [x] shipped\n- [ ] pending\n  - nested item\n> > deep quote\n") +
      r.flush();
    expect(out).toContain("Heading One");
    expect(out).toContain("────────────");
    expect(out).toContain("✓");
    expect(out).toContain("○");
    expect(out).toContain("◦");
    expect(out).toContain("│ │ ");
  });

  test("wraps long list items with hanging indentation without splitting ANSI codes", () => {
    const lines = wrapAnsiLine("alpha \x1b[1mbeta gamma\x1b[0m delta epsilon", 16);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(16);
    }
    const r = new StreamingMarkdownRenderer({ isTTY: true, width: 28, osc8: false });
    const out = r.push("- one two three four five six seven\n") + r.flush();
    const renderedLines = out.trimEnd().split("\n");
    expect(renderedLines.length).toBeGreaterThan(1);
    expect(renderedLines[1].startsWith("  ")).toBe(true);
  });

  test("adapts dynamically to terminal widths above 80 and below 40 without hardcoding 80", () => {
    const prevCols = process.stdout.columns;
    const prevEnvCols = process.env.COLUMNS;
    try {
      Object.defineProperty(process.stdout, "columns", { value: 132, configurable: true });
      const rWide = new StreamingMarkdownRenderer({ isTTY: true, osc8: false });
      const wideOut = rWide.push("---\n") + rWide.flush();
      const wideRule = wideOut.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
      expect(wideRule.length).toBe(132);

      Object.defineProperty(process.stdout, "columns", { value: 32, configurable: true });
      const rNarrow = new StreamingMarkdownRenderer({ isTTY: true, osc8: false });
      const narrowOut = rNarrow.push("---\n") + rNarrow.flush();
      const narrowRule = narrowOut.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
      expect(narrowRule.length).toBe(32);
    } finally {
      Object.defineProperty(process.stdout, "columns", { value: prevCols, configurable: true });
      if (prevEnvCols === undefined) delete process.env.COLUMNS;
      else process.env.COLUMNS = prevEnvCols;
    }
  });

  test("wraps long headings, code fence lines, and oversized unspaced URLs/tokens", () => {
    const longUrl = "https://example.com/" + "segment/".repeat(12);
    const wrappedUrl = wrapAnsiLine(longUrl, 30);
    expect(wrappedUrl.length).toBeGreaterThan(2);
    for (const part of wrappedUrl) {
      expect(Bun.stringWidth(part)).toBeLessThanOrEqual(30);
    }
    expect(wrappedUrl.join("")).toBe(longUrl);

    const r = new StreamingMarkdownRenderer({
      isTTY: true,
      width: 40,
      osc8: false,
      highlightCode: (code) => code,
    });
    const md = [
      "## " + "headingword ".repeat(6),
      "```ts",
      "const value = " + "\"x\"".repeat(20) + ";",
      "```",
      `Check ${longUrl} now.`,
    ].join("\n") + "\n";
    const rendered = r.push(md) + r.flush();
    for (const line of rendered.trimEnd().split("\n")) {
      const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
      expect(Bun.stringWidth(plain)).toBeLessThanOrEqual(40);
    }
  });
});
