import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "..", "bin", "omp-starship-model");

function runIndicator(
  env: Record<string, string | undefined>,
  args: string[] = [],
  cwd?: string,
): string {
  const cleanEnv: Record<string, string> = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: env.HOME || tmpdir(),
    TMPDIR: env.TMPDIR || tmpdir(),
  };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  const res = spawnSync("sh", [SCRIPT, ...args], {
    env: cleanEnv,
    cwd: cwd || tmpdir(),
    encoding: "utf8",
  });
  expect(res.status).toBe(0);
  return res.stdout.replace(/\n$/, "");
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("omp-starship-model", () => {
  test("renders muted default inverted pill when idle with config.yml default", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-test-"));
    try {
      writeFileSync(
        join(dir, "config.yml"),
        "modelRoles:\n  default: anthropic/claude-sonnet-4-5:high\n",
      );
      const out = runIndicator({ PI_CODING_AGENT_DIR: dir, TMPDIR: dir });
      expect(out).toContain("\x1b[2;38;5;141mπ\x1b[0m");
      expect(stripAnsi(out)).toBe("π anthropic/claude-sonnet-4-5 ▆");

      const plain = runIndicator({ PI_CODING_AGENT_DIR: dir, TMPDIR: dir }, ["--plain"]);
      expect(plain).toBe("anthropic/claude-sonnet-4-5:high");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("renders active session pill with tokens, cost, model, effort block, and ignores auxiliary model_usage tokens", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-test-"));
    try {
      const sessFile = join(dir, "2026-11-28_abc12345.jsonl");
      writeFileSync(
        sessFile,
        [
          JSON.stringify({ type: "session", id: "abc12345" }),
          JSON.stringify({ type: "model_change", model: "google/gemini-2.5-pro" }),
          JSON.stringify({ type: "thinking_level_change", thinkingLevel: "medium" }),
          JSON.stringify({
            type: "message",
            message: {
              role: "assistant",
              api: "google-generative-ai",
              provider: "google",
              model: "gemini-2.5-pro",
              usage: { totalTokens: 6400, cost: { total: 0.012 } },
            },
          }),
          JSON.stringify({
            type: "message",
            message: {
              role: "assistant",
              api: "google-generative-ai",
              provider: "google",
              model: "gemini-2.5-pro",
              usage: { totalTokens: 11400, cost: { total: 0.018 } },
            },
          }),
          // Auxiliary usage must NOT clobber conversation context totalTokens
          JSON.stringify({
            type: "model_usage",
            purpose: "title-fork",
            usage: { totalTokens: 500, cost: { total: 0.05 } },
          }),
        ].join("\n") + "\n",
      );

      const env = {
        PI_CODING_AGENT_DIR: dir,
        TMPDIR: dir,
        OMP_ZSH_SESSION_ID: "abc12345",
        OMP_ZSH_SESSION_FILE: sessFile,
      };
      const out = runIndicator(env);
      expect(out).toContain("\x1b[1;38;5;171mπ\x1b[0m");
      expect(stripAnsi(out)).toBe("π 11.4k $0.03 google/gemini-2.5-pro ▅");

      // Mid-session override swaps model+effort while keeping live tokens & cost
      const overridden = runIndicator({
        ...env,
        OMP_ZSH_MODEL_OVERRIDE: "openai/gpt-5:xhigh",
      });
      expect(stripAnsi(overridden)).toBe("π 11.4k $0.03 openai/gpt-5 ▇");
      // --plain mode stays backward-compatible for internal plugin callers
      expect(runIndicator(env, ["--plain"])).toBe("● google/gemini-2.5-pro:medium");

      // Cache invalidates when session file grows
      writeFileSync(
        sessFile,
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            api: "google-generative-ai",
            provider: "google",
            model: "gemini-2.5-pro",
            usage: { totalTokens: 120000, cost: { total: 0.22 } },
          },
        }) + "\n",
        { flag: "a" },
      );
      const updated = runIndicator(env);
      expect(stripAnsi(updated)).toBe("π 120k $0.25 google/gemini-2.5-pro ▅");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("maps all eight effort levels to distinct height-stepped solid blocks and supports label toggle", () => {
    const expected: Array<[string, string, string]> = [
      ["off", "▁", "OFF"],
      ["minimal", "▂", "MINIMAL"],
      ["low", "▃", "LOW"],
      ["auto", "▄", "AUTO"],
      ["medium", "▅", "MEDIUM"],
      ["high", "▆", "HIGH"],
      ["xhigh", "▇", "XHIGH"],
      ["max", "█", "MAX"],
    ];
    for (const [level, glyph, label] of expected) {
      const out = runIndicator({
        OMP_ZSH_SESSION_ID: "s1",
        OMP_ZSH_MODEL_OVERRIDE: `anthropic/claude-sonnet-4-5:${level}`,
      });
      expect(stripAnsi(out)).toBe(`π anthropic/claude-sonnet-4-5 ${glyph}`);

      const labeled = runIndicator({
        OMP_ZSH_SESSION_ID: "s1",
        OMP_ZSH_MODEL_OVERRIDE: `anthropic/claude-sonnet-4-5:${level}`,
        OMP_ZSH_PROMPT_EFFORT_LABEL: "1",
      });
      expect(stripAnsi(labeled)).toBe(`π anthropic/claude-sonnet-4-5 ${glyph} ${label}`);
    }
  });

  test("renders service tier glyphs in active and idle indicators but leaves plain model specs unchanged", () => {
    const tiers = [
      ["priority", "⚡", "1;33"],
      ["FaSt", "⚡", "1;33"],
      ["ultrafast", "⚡⚡", "1;31"],
      ["ULTRA", "⚡⚡", "1;31"],
      ["flex", "▽", "36"],
      ["Slow", "▽", "36"],
      ["", "", ""],
      ["unknown", "", ""],
    ] as const;
    const model = "anthropic/claude-sonnet-4-5";
    for (const active of [true, false]) {
      const modelSpec = active ? `${model}:high` : model;
      for (const [tier, glyph, color] of tiers) {
        const env = {
          OMP_ZSH_SESSION_ID: active ? "s1" : undefined,
          OMP_ZSH_MODEL_OVERRIDE: modelSpec,
          OMP_ZSH_SERVICE_TIER: tier,
        };
        const expected = `π ${model}${active ? " ▆" : ""}${glyph ? ` ${glyph}` : ""}`;
        const colored = runIndicator(env);
        expect(stripAnsi(colored)).toBe(expected);
        if (glyph) expect(colored.endsWith(` \x1b[${color}m${glyph}\x1b[0m`)).toBe(true);
        expect(runIndicator({ ...env, NO_COLOR: "1" })).toBe(expected);
        expect(runIndicator(env, ["--plain"])).toBe(`${active ? "● " : ""}${modelSpec}`);
      }
    }
  });

  test("assigns deterministic provider-keyed palette colors to active models", () => {
    const a1 = runIndicator({
      OMP_ZSH_SESSION_ID: "s1",
      OMP_ZSH_MODEL_OVERRIDE: "anthropic/claude-sonnet-4-5:high",
    });
    const a2 = runIndicator({
      OMP_ZSH_SESSION_ID: "s1",
      OMP_ZSH_MODEL_OVERRIDE: "anthropic/claude-opus-4-5:high",
    });
    const g1 = runIndicator({
      OMP_ZSH_SESSION_ID: "s1",
      OMP_ZSH_MODEL_OVERRIDE: "google/gemini-2.5-pro:high",
    });
    const colorOf = (s: string) => s.match(/\x1b\[2;38;5;(\d+)m/)?.[1];
    expect(colorOf(a1)).toBeDefined();
    // Same provider gets identical color across different models
    expect(colorOf(a1)).toBe(colorOf(a2));
    // Different provider gets a different palette color
    expect(colorOf(a1)).not.toBe(colorOf(g1));
  });

  test("falls back to muted idle state when OMP_ZSH_SESSION_FILE was deleted on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-stale-"));
    try {
      writeFileSync(
        join(dir, "config.yml"),
        "modelRoles:\n  default: anthropic/claude-sonnet-4-5:high\n",
      );
      const missingFile = join(dir, "2026-11-28_deleted01.jsonl");
      const env = {
        PI_CODING_AGENT_DIR: dir,
        TMPDIR: dir,
        OMP_ZSH_SESSION_ID: "deleted01",
        OMP_ZSH_SESSION_FILE: missingFile,
        OMP_ZSH_MODEL: "google/gemini-2.5-pro:medium",
      };
      const out = runIndicator(env);
      expect(out).toContain("\x1b[2;38;5;141mπ\x1b[0m");
      expect(stripAnsi(out)).toBe("π anthropic/claude-sonnet-4-5 ▆");
      expect(runIndicator(env, ["--plain"])).toBe("anthropic/claude-sonnet-4-5:high");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("updates context token count on compaction entries while preserving cumulative cost", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-compact-"));
    try {
      const sessFile = join(dir, "2026-11-28_cmp001.jsonl");
      writeFileSync(
        sessFile,
        [
          JSON.stringify({ type: "session", id: "cmp001" }),
          JSON.stringify({ type: "model_change", model: "anthropic/claude-sonnet-4-5" }),
          JSON.stringify({
            type: "message",
            message: {
              role: "assistant",
              api: "anthropic-messages",
              provider: "anthropic",
              model: "claude-sonnet-4-5",
              content: [{ type: "text", text: 'Discussing {"type":"compaction","tokensAfter":10} in prose' }],
              usage: { totalTokens: 185000, cost: { total: 0.42 } },
            },
          }),
        ].join("\n") + "\n",
      );

      const env = {
        PI_CODING_AGENT_DIR: dir,
        TMPDIR: dir,
        OMP_ZSH_SESSION_ID: "cmp001",
        OMP_ZSH_SESSION_FILE: sessFile,
      };
      // Prose mentioning "type":"compaction" must NOT clobber real usage
      expect(stripAnsi(runIndicator(env))).toBe("π 185k $0.42 anthropic/claude-sonnet-4-5");

      // Compaction with tokensAfter drops displayed context length immediately while keeping cost
      writeFileSync(
        sessFile,
        JSON.stringify({
          type: "compaction",
          id: "cmp11111",
          summary: "Compacted summary",
          firstKeptEntryId: "k1",
          tokensBefore: 185000,
          tokensAfter: 24300,
          method: "snapcompact",
        }) + "\n",
        { flag: "a" },
      );
      expect(stripAnsi(runIndicator(env))).toBe("π 24.3k $0.42 anthropic/claude-sonnet-4-5");

      // Subsequent assistant turn updates tokens normally
      writeFileSync(
        sessFile,
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            api: "anthropic-messages",
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            usage: { totalTokens: 31200, cost: { total: 0.08 } },
          },
        }) + "\n",
        { flag: "a" },
      );
      expect(stripAnsi(runIndicator(env))).toBe("π 31.2k $0.50 anthropic/claude-sonnet-4-5");

      // Compaction without tokensAfter clears stale token count instead of keeping old high water mark
      writeFileSync(
        sessFile,
        JSON.stringify({
          type: "compaction",
          id: "cmp22222",
          summary: "Soft summary without tokensAfter",
          firstKeptEntryId: "k2",
          tokensBefore: 31200,
        }) + "\n",
        { flag: "a" },
      );
      expect(stripAnsi(runIndicator(env))).toBe("π $0.50 anthropic/claude-sonnet-4-5");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
