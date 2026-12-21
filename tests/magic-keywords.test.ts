import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readKeywordSettings, reviewKeywords } from "../src/next/magic-keywords.ts";

const smart = { policy: "smart", settings: {}, tools: ["task", "eval"] } as const;
const explicit = { ...smart, policy: "explicit" } as const;

describe("omp 19.8.6 native prose", () => {
  test("uses lowercase, Unicode identifier, path, extension, namespace and call boundaries", () => {
    const prose = '日本語 𐐀: "orchestrate", (ultrathink), chillax. workflowz? \'jevify\'!';
    const code = `Orchestrate ULTRATHINK Chillax Workflowz Jevify
      orchestrated 例orchestrate orchestrate９ 𐐀orchestrate _orchestrate orchestrate_
      pre-orchestrate orchestrate-x .orchestrate path/orchestrate orchestrate/foo
      a\\orchestrate orchestrate\\dir x::orchestrate orchestrate() orchestrate.ts orchestrate.文`;
    const text = `${prose}\n${code}`;
    const review = reviewKeywords(text, smart);
    expect(review.matches.map(m => text.slice(m.from, m.to))).toEqual([
      "orchestrate", "ultrathink", "chillax", "workflowz", "jevify",
    ]);
    expect(review.matches[0]?.from).toBe(prose.indexOf("orchestrate"));
    expect(review.decision).toBe("confirm");
  });

  test("masks matching inline runs, longer fences and unclosed blocks without swallowing unmatched inline delimiters", () => {
    const text = [
      "𐐀 ``example ` orchestrate ` `` and `chillax", "ultrathink` then workflowz.",
      "   ````ts", "```", "chillax", "```` still code", "orchestrate", "  ````` ",
      "~~~doc", "jevify", "~~~", "unclosed ` ultrathink", "```rst", "chillax",
    ].join("\n");
    const { matches } = reviewKeywords(text, smart);
    expect(matches.map(m => text.slice(m.from, m.to))).toEqual(["workflowz", "ultrathink"]);
    expect(matches[1]?.from).toBe(text.lastIndexOf("ultrathink"));
  });

  test("masks attributes, balanced nested markup and comments but only the tag of an unclosed element", () => {
    const text = [
      '<Pane title="a > b, orchestrate"><pane>workflowz</PANE> chillax <pane/></pane>',
      '<img alt="ultrathink" /> <!-- jevify --> <unclosed> orchestrate',
      "x < y and `chillax` then jevify. <!-- workflowz",
    ].join("\n");
    const { matches } = reviewKeywords(text, smart);
    expect(matches.map(m => text.slice(m.from, m.to))).toEqual(["orchestrate", "jevify"]);
    expect(matches[0]?.from).toBe(text.lastIndexOf("orchestrate"));
  });
});

describe("intent policies and availability", () => {
  test("smart accepts only an uninterrupted leading run and groups repeats without losing any edit ranges", () => {
    const text = " \tultrathink\norchestrate test, orchestrate! Explain chillax or chillax?";
    const { matches, decision } = reviewKeywords(text, smart);
    expect(matches.map(m => [text.slice(m.from, m.to), m.status])).toEqual([
      ["ultrathink", "intentional"], ["orchestrate", "intentional"], ["orchestrate", "intentional"],
      ["chillax", "ambiguous"], ["chillax", "ambiguous"],
    ]);
    expect(decision).toBe("confirm");
    for (const body of ["orchestrate?", '"orchestrate"', "Don't orchestrate", "`code` orchestrate"]) {
      expect(reviewKeywords(body, smart).decision).toBe("confirm");
    }
    expect(reviewKeywords("orchestrate is a verb", smart).decision).toBe("send");
    expect(reviewKeywords(text, { ...smart, policy: "native" }).decision).toBe("send");
  });

  test("explicit accepts only the alias and individually approved native words", () => {
    const body = "orchestrate explain orchestrate, chillax and jevify";
    const options = { ...explicit, alias: "orchestrate", confirmed: ["chillax"] };
    const { matches, decision } = reviewKeywords(body, options);
    expect(matches.map(m => m.status)).toEqual(["intentional", "intentional", "intentional", "ambiguous"]);
    expect(decision).toBe("edit");
    expect(reviewKeywords(body, { ...options, confirmed: ["chillax", "jevify"] }).decision).toBe("send");
    expect(reviewKeywords("orchestrate work", explicit).decision).toBe("edit");
    expect(reviewKeywords("explain `orchestrate`", explicit).decision).toBe("send");
  });

  test("missing tools and disabled switches override aliases, unlike unknown capabilities", () => {
    const options = { ...explicit, alias: "orchestrate", tools: ["eval"] };
    const review = reviewKeywords("orchestrate then workflowz, jevify", options);
    expect(review.matches.map(m => m.status)).toEqual(["unavailable", "unavailable", "ambiguous"]);
    expect(review.matches[1]?.reason).toContain("task");
    const noEval = reviewKeywords("explain workflowz and jevify", { ...smart, tools: ["task"] });
    expect(noEval.matches.map(m => m.status)).toEqual(["unavailable", "unavailable"]);
    for (const match of noEval.matches) expect(match.reason).toContain("eval");
    expect(noEval.decision).toBe("send");
    const disabled = reviewKeywords("orchestrate then workflowz, jevify", { ...options, settings: { enabled: false } });
    expect(disabled.matches.map(m => m.status)).toEqual(["unavailable", "unavailable", "unavailable"]);
    expect(disabled.matches[0]?.reason).toContain("magicKeywords.enabled");
    const unknown = reviewKeywords("explain orchestrate and chillax", { policy: "smart", settings: {} });
    expect(unknown.matches.map(m => m.availability)).toEqual(["unknown", "available"]);
    expect(unknown.decision).toBe("confirm");
  });

  test("uses project YAML overrides per switch, the workflow id, and unknown on unreadable settings", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-keywords-"));
    const agent = join(root, "agent");
    const project = join(root, ".omp");
    try {
      mkdirSync(agent);
      mkdirSync(project);
      writeFileSync(join(agent, "config.yaml"), "magicKeywords:\n  enabled: false\n  workflow: false\n  jevify: false\n");
      const path = join(project, "config.yml");
      writeFileSync(path, "magicKeywords: { enabled: true, jevify: true, workflowz: true }\n");
      const settings = readKeywordSettings(agent, root);
      const review = reviewKeywords("discuss workflowz and jevify", { ...smart, settings });
      expect(review.matches[0]?.reason).toContain("magicKeywords.workflow");
      expect(review.matches[0]?.status).toBe("unavailable");
      expect(review.matches[1]?.status).toBe("ambiguous");
      writeFileSync(path, "magicKeywords: [\n");
      const unknown = reviewKeywords("discuss chillax", { ...smart, settings: readKeywordSettings(agent, root) });
      expect(unknown.matches[0]?.availability).toBe("unknown");
      expect(unknown.decision).toBe("confirm");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("OmO modifiers", () => {
  const enabled = { ...smart, pluginEnabled: true };

  test("recognizes a mixed run and the direct one-turn command without requiring opt-in for that command", () => {
    const body = reviewKeywords("ulw orchestrate this; ultrawork later", enabled);
    expect(body.matches.map(m => m.status)).toEqual(["intentional", "intentional", "intentional"]);
    expect(body.decision).toBe("send");
    expect(body.ultrawork).toBe(true);
    expect(body.effortBump).toBe("high");
    const direct = reviewKeywords("orchestrate this", { ...smart, explicitUltrawork: true });
    expect(direct.decision).toBe("send");
    expect(direct.ultrawork).toBe(true);
    expect(direct.effortBump).toBe("high");
    expect(reviewKeywords("ulw think hard", smart).ultrawork).toBe(false);
    expect(reviewKeywords("ulw think hard", smart).effortBump).toBeUndefined();
  });

  test("keeps quoted native words, never matching plugin mentions inside literals, code or hyphenated names", () => {
    const text = [
      `Don't say 'ulw' or "megathink". Define "orchestrate".`,
      "ulw-plan pre-ulw ultrawork-example ulw_execute", "``deep think`` and `ulw`", "~~~", "ULW", "~~~",
      'think "not even this" hard', "```ts", "think hard",
    ].join("\n");
    const review = reviewKeywords(text, enabled);
    expect(review.matches.map(m => m.word)).toEqual(["orchestrate"]);
    expect(review.ultrawork).toBe(false);
    expect(review.effortBump).toBeUndefined();
  });

  test("native preserves opt-in case-insensitive plugin behavior; smart requires confirmation away from the start", () => {
    const text = "please ULW or deep\nthink";
    const native = reviewKeywords(text, { ...enabled, policy: "native" });
    expect(native.ultrawork).toBe(true);
    expect(native.effortBump).toBe("high");
    const pending = reviewKeywords(text, enabled);
    expect(pending.matches.map(m => text.slice(m.from, m.to))).toEqual(["ULW", "deep\nthink"]);
    expect(pending.decision).toBe("confirm");
    expect(pending.ultrawork).toBe(false);
    expect(pending.effortBump).toBeUndefined();
    const approved = reviewKeywords(text, { ...enabled, confirmedPlugin: true });
    expect(approved.decision).toBe("send");
    expect(approved.ultrawork).toBe(true);
    expect(approved.effortBump).toBe("high");
    expect(reviewKeywords(text, { ...enabled, policy: "explicit" }).effortBump).toBeUndefined();
  });

  test("active native effort takes precedence once, even if repeated or pinned", () => {
    const body = "ulw ultrathink chillax chillax check; think hard";
    const review = reviewKeywords(body, { ...enabled, hasExplicitEffort: true });
    expect(review.ultrawork).toBe(true);
    expect(review.effortBump).toBeUndefined();
    expect(review.warnings.filter(s => s.includes("wins"))).toHaveLength(1);
    expect(review.warnings.filter(s => s.includes("pinned"))).toHaveLength(1);
    expect(reviewKeywords(body, enabled).effortBump).toBeUndefined();
    expect(reviewKeywords("megathink chillax", enabled).effortBump).toBeUndefined();
    expect(reviewKeywords("ulw ultrathink", enabled).effortBump).toBeUndefined();
    expect(reviewKeywords("ulw `chillax`", enabled).effortBump).toBe("high");
    expect(reviewKeywords("megathink chillax", { ...enabled, settings: { enabled: false } }).effortBump).toBe("high");
    expect(reviewKeywords("ulw Ultrathink", enabled).effortBump).toBe("high");
  });
});
