import { describe, expect, test } from "bun:test";
import { formatInline, StreamingMarkdownRenderer } from "../src/markdown.ts";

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
});
