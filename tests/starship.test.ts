import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function todoPhases(statuses: string[]) {
  return [{ name: "Work", tasks: statuses.map((status) => ({ content: "Task", status })) }];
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

  test("renders the selected named preset in the idle model indicator", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-preset-"));
    try {
      writeFileSync(join(dir, "config.yml"), [
        "modelRoles:",
        "  default: provider/base",
        "modelPreset: selected",
        "modelPresets:",
        "  selected:",
        "    modelRoles: { default: provider/preset }",
        "    defaultThinkingLevel: high",
      ].join("\n"));
      expect(runIndicator({ PI_CODING_AGENT_DIR: dir }, ["--plain"], dir)).toBe("provider/preset:high");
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
      // Own cost includes auxiliary model_usage ($0.012 + $0.018 + $0.05 = $0.08) while tokens stay at 11.4k
      expect(stripAnsi(out)).toBe("π 11.4k $0.08 google/gemini-2.5-pro ▅");
      // Mid-session override swaps model+effort while keeping live tokens & cost
      const overridden = runIndicator({
        ...env,
        OMP_ZSH_MODEL_OVERRIDE: "openai/gpt-5:xhigh",
      });
      expect(stripAnsi(overridden)).toBe("π 11.4k $0.08 openai/gpt-5 ▇");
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
      expect(stripAnsi(updated)).toBe("π 120k $0.30 google/gemini-2.5-pro ▅");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("maps effort levels to distinct indicators and supports label toggle", () => {
    const expected: Array<[string, string, string]> = [
      ["off", "▁", "OFF"],
      ["minimal", "▂", "MINIMAL"],
      ["low", "▃", "LOW"],
      ["auto", "▄", "AUTO"],
      ["medium", "▅", "MEDIUM"],
      ["high", "▆", "HIGH"],
      ["xhigh", "▇", "XHIGH"],
      ["max", "█", "MAX"],
      ["persistent", "∞", "PERSISTENT"],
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

  test("hides standalone todos when idle, missing a session file, or at zero active todos", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-todo-"));
    try {
      const sessFile = join(dir, "empty.jsonl");
      const env = { PI_CODING_AGENT_DIR: dir, TMPDIR: dir };
      expect(runIndicator(env, ["--todo"], dir)).toBe("");
      expect(runIndicator({ ...env, OMP_ZSH_SESSION_ID: "s1" }, ["--todo"], dir)).toBe("");
      expect(runIndicator({ ...env, OMP_ZSH_SESSION_FILE: sessFile }, ["--todo"], dir)).toBe("");
      for (const statuses of [[], ["abandoned"]]) {
        writeFileSync(sessFile, JSON.stringify({
          type: "custom", customType: "user_todo_edit", data: { phases: todoPhases(statuses) },
        }) + "\n");
        expect(runIndicator({ ...env, OMP_ZSH_SESSION_FILE: sessFile }, ["--todo"], dir)).toBe("");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("long provider tool-call IDs do not hide completed todos or leave stale progress after an append", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-long-id-"));
    try {
      const file = join(dir, "test.jsonl");
      const env = { TMPDIR: dir, PI_CODING_AGENT_DIR: dir, OMP_ZSH_SESSION_FILE: file, NO_COLOR: "1", OMP_ZSH_PROMPT_TODO: "1" };
      const append = (id: string, statuses: string[]) => writeFileSync(file, JSON.stringify({
        type: "message", message: { role: "toolResult", toolCallId: id, toolName: "todo", details: { op: "done", phases: todoPhases(statuses) } },
      }) + "\n", { flag: "a" });
      append("call_" + "a".repeat(256), ["completed", "pending"]);
      expect(runIndicator(env, ["--todo"])).toBe("π ☐ 1/2");
      append("call_" + "b".repeat(1024), ["completed", "completed"]);
      expect(runIndicator(env)).toBe("π ✓ 2/2");
      expect(runIndicator(env, ["--todo"])).toBe("π ✓ 2/2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("uses the latest canonical todo snapshot, ignoring views, errors, and unrelated entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-todo-"));
    try {
      const sessFile = join(dir, "snapshots.jsonl");
      const env = { PI_CODING_AGENT_DIR: dir, TMPDIR: dir, OMP_ZSH_SESSION_FILE: sessFile, NO_COLOR: "1" };
      const append = (entry: unknown) => writeFileSync(sessFile, JSON.stringify(entry) + "\n", { flag: "a" });
      const result = (statuses: string[], op = "update", isError = false) => ({
        type: "message",
        message: { role: "toolResult", toolName: "todo", isError, details: { op, phases: todoPhases(statuses) } },
      });
      append(result(["completed", "pending", "in_progress", "blocked", "abandoned"]));
      expect(runIndicator(env, ["--todo"], dir)).toBe("π ☐ 1/4");
      for (const ignored of [
        result(["completed"], "view"),
        result(["completed"], "update", true),
        { type: "message", message: { role: "toolResult", toolName: "other", details: { phases: todoPhases(["completed"]) } } },
        { type: "message", message: { role: "assistant", toolName: "todo", details: { phases: todoPhases(["completed"]) } } },
        { type: "custom", customType: "other", data: { phases: todoPhases(["completed"]) } },
        { type: "compaction", tokensAfter: 10 },
        { type: "reset_boundary" },
      ]) {
        append(ignored);
        expect(runIndicator(env, ["--todo"], dir)).toBe("π ☐ 1/4");
      }
      append({ type: "custom", customType: "user_todo_edit", data: { phases: todoPhases(["completed", "pending", "abandoned"]) } });
      expect(runIndicator(env, ["--todo"], dir)).toBe("π ☐ 1/2");
      append(result(["completed", "abandoned"]));
      expect(runIndicator(env, ["--todo"], dir)).toBe("π ✓ 1/1");
      append({ type: "custom", customType: "user_todo_edit", data: { phases: [] } });
      expect(runIndicator(env, ["--todo"], dir)).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("styles incomplete and completed todos without requiring a configured model", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-todo-"));
    try {
      const sessFile = join(dir, "styles.jsonl");
      const env = { PI_CODING_AGENT_DIR: dir, TMPDIR: dir, OMP_ZSH_SESSION_FILE: sessFile };
      for (const [statuses, icon, count, colored, coloredCustom] of [
        [
          ["completed", "pending", "blocked"],
          "☐",
          "1/3",
          "\x1b[1;38;5;171mπ\x1b[0m \x1b[1;38;5;214m☐ 1/3\x1b[0m",
          "\x1b[1;38;5;171mπ\x1b[0m \x1b[1;38;5;214mtasks 1/3\x1b[0m",
        ],
        [
          ["completed", "completed", "completed"],
          "✓",
          "3/3",
          "\x1b[2;38;5;244mπ ✓ 3/3\x1b[0m",
          "\x1b[2;38;5;244mπ tasks 3/3\x1b[0m",
        ],
      ] as const) {
        writeFileSync(sessFile, JSON.stringify({
          type: "custom", customType: "user_todo_edit", data: { phases: todoPhases([...statuses]) },
        }) + "\n");
        expect(runIndicator(env, ["--plain"], dir)).toBe("");
        expect(runIndicator(env, ["--todo"], dir)).toBe(colored);
        expect(runIndicator({ ...env, NO_COLOR: "1" }, ["--todo"], dir)).toBe(`π ${icon} ${count}`);
        expect(runIndicator({ ...env, OMP_ZSH_PROMPT_TODO_ICON: "tasks" }, ["--todo"], dir)).toBe(coloredCustom);
        expect(runIndicator({ ...env, OMP_ZSH_PROMPT_TODO_ICON: "tasks", NO_COLOR: "1" }, ["--todo"], dir)).toBe(`π tasks ${count}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("embeds todo progress only when enabled and leaves plain model output unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-todo-"));
    try {
      const sessFile = join(dir, "embedded.jsonl");
      writeFileSync(sessFile, JSON.stringify({
        type: "custom", customType: "user_todo_edit", data: { phases: todoPhases(["completed", "pending", "in_progress"]) },
      }) + "\n");
      const env = {
        PI_CODING_AGENT_DIR: dir, TMPDIR: dir, OMP_ZSH_SESSION_FILE: sessFile,
        OMP_ZSH_MODEL_OVERRIDE: "openai/gpt-5:high", OMP_ZSH_SERVICE_TIER: "priority",
      };
      for (const NO_COLOR of [undefined, "1"]) {
        const baseline = runIndicator({ ...env, NO_COLOR });
        expect(stripAnsi(baseline)).toBe("π openai/gpt-5 ▆ ⚡");
        const enabled = { ...env, NO_COLOR, OMP_ZSH_PROMPT_TODO: "1" };
        const expectedEmbedded = NO_COLOR ? "☐ 1/3" : "\x1b[1;38;5;214m☐ 1/3\x1b[0m";
        expect(runIndicator(enabled)).toBe(`${baseline} ${expectedEmbedded}`);
        for (const flag of ["--plain", "-p"]) {
          expect(runIndicator(enabled, [flag])).toBe("● openai/gpt-5:high");
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("shares the session cache across model, todo, goal, and goal-info modes and updates incrementally on appends", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-todo-"));
    try {
      const sessFile = join(dir, "cache.jsonl");
      const env = {
        PI_CODING_AGENT_DIR: dir,
        TMPDIR: dir,
        OMP_ZSH_SESSION_FILE: sessFile,
        NO_COLOR: "1",
        OMP_ZSH_PROMPT_TODO: "1",
        OMP_ZSH_PROMPT_GOAL: "1",
      };
      writeFileSync(sessFile, [
        { type: "model_change", model: "openai/gpt-5" },
        { type: "thinking_level_change", thinkingLevel: "high" },
        { type: "message", message: { role: "assistant", usage: { totalTokens: 1000, cost: { total: 0.01 } } } },
        { type: "custom", customType: "user_todo_edit", data: { phases: todoPhases(["completed", "pending"]) } },
        {
          type: "mode_change",
          mode: "goal_paused",
          data: {
            goal: {
              id: "g1",
              objective: "Fix all flaky tests",
              status: "paused",
              tokensUsed: 12500,
              tokenBudget: 50000,
              timeUsedSeconds: 90,
            },
          },
        },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      expect(runIndicator(env)).toBe("π 1.0k $0.01 openai/gpt-5 ▆ ☐ 1/2 ⏸ goal 25%");
      const cacheFile = join(dir, `omp-zsh-starship-${process.getuid!()}`, "cache.jsonl.cache");
      const cached = readFileSync(cacheFile, "utf8");
      const lines = cached.replace(/\n$/, "").split("\n");
      expect(lines).toHaveLength(15);
      expect(lines.slice(1)).toEqual([
        "openai/gpt-5", "high", "1000", "0.010000", "0.000000", "0.000000", "0.000000", "1", "2",
        "paused", "12500", "50000", "90", "Fix all flaky tests",
      ]);
      expect(runIndicator(env, ["--todo"])).toBe("π ☐ 1/2 ⏸ goal 25%");
      expect(runIndicator({ ...env, OMP_ZSH_PROMPT_TODO_GOAL: "0" }, ["--todo"])).toBe("π ☐ 1/2");
      expect(runIndicator(env, ["--goal"])).toBe("π ⏸ goal 25%");
      expect(runIndicator(env, ["--goal-info"])).toBe("paused · Fix all flaky tests (12.5k / 50.0k tokens, 25%, 1m 30s)");
      expect(readFileSync(cacheFile, "utf8")).toBe(cached);
      writeFileSync(sessFile, [
        { type: "custom", customType: "user_todo_edit", data: { phases: todoPhases(["completed", "completed", "completed"]) } },
        { type: "mode_change", mode: "none" },
        { type: "custom", customType: "goal-completed", data: { objective: "Fix all flaky tests", tokensUsed: 25000, tokenBudget: 50000, timeUsedSeconds: 18 } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n", { flag: "a" });
      expect(runIndicator(env, ["--todo"])).toBe("π ✓ 3/3 ✓ goal");
      expect(runIndicator({ ...env, OMP_ZSH_PROMPT_TODO_GOAL: "0" }, ["--todo"])).toBe("π ✓ 3/3");
      expect(runIndicator(env, ["--goal"])).toBe("π ✓ goal");
      expect(runIndicator(env, ["--goal-info"])).toBe("complete · Fix all flaky tests (25.0k / 50.0k tokens, 50%, 18s)");
      expect(runIndicator(env)).toBe("π 1.0k $0.01 openai/gpt-5 ▆ ✓ 3/3 ✓ goal");
      const updated = readFileSync(cacheFile, "utf8").replace(/\n$/, "").split("\n");
      expect(updated[0]).not.toBe(lines[0]);
      expect(updated.slice(1)).toEqual([
        "openai/gpt-5", "high", "1000", "0.010000", "0.000000", "0.000000", "0.000000", "3", "3",
        "complete", "25000", "50000", "18", "Fix all flaky tests",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skips JSON strings when balancing phases and counting task statuses", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-todo-"));
    try {
      const sessFile = join(dir, "strings.jsonl");
      writeFileSync(sessFile, JSON.stringify({
        type: "message",
        message: {
          role: "toolResult", toolName: "todo",
          content: [{ type: "text", text: 'Fake "phases":[{"status":"completed"}] and "op":"view"' }],
          details: {
            op: "update",
            phases: [{ name: 'Phase [] "status":"completed"', tasks: [
              { content: 'Ignore ] [ [] "status":"completed" and \\"quoted\\"', status: "pending" },
              { content: "status", status: "completed" },
              { content: "Ends with a backslash \\", status: "blocked" },
              { content: '"status":"completed"', status: "abandoned" },
            ] }],
            other: { status: "completed" },
          },
        },
      }) + "\n");
      expect(runIndicator({
        PI_CODING_AGENT_DIR: dir, TMPDIR: dir, OMP_ZSH_SESSION_FILE: sessFile, NO_COLOR: "1",
      }, ["--todo"], dir)).toBe("π ☐ 1/3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("renders standalone and embedded goal states (active, paused, budget-limited, complete, dropped) and preserves special chars in goal-info", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-goal-"));
    try {
      const sessFile = join(dir, "goal.jsonl");
      const baseEnv = { PI_CODING_AGENT_DIR: dir, TMPDIR: dir, OMP_ZSH_SESSION_FILE: sessFile };

      // Idle / no session -> hidden
      expect(runIndicator({ PI_CODING_AGENT_DIR: dir, TMPDIR: dir }, ["--goal"], dir)).toBe("");
      expect(runIndicator({ PI_CODING_AGENT_DIR: dir, TMPDIR: dir }, ["--goal-info"], dir)).toBe("");

      // Active goal without budget, with quotes/braces/env-like text in objective
      writeFileSync(sessFile, JSON.stringify({
        type: "mode_change",
        mode: "goal",
        data: {
          goal: {
            id: "g1",
            objective: 'Fix "quoted" {braces} $PATH\\nnow',
            status: "active",
            tokensUsed: 4200,
            timeUsedSeconds: 45,
          },
        },
      }) + "\n");
      expect(runIndicator({ ...baseEnv, NO_COLOR: "1" }, ["--goal"], dir)).toBe("π ◎ goal");
      expect(runIndicator(baseEnv, ["--goal"], dir)).toBe("\x1b[1;38;5;171mπ\x1b[0m \x1b[1;36m◎ goal\x1b[0m");
      expect(runIndicator({ ...baseEnv, NO_COLOR: "1", OMP_ZSH_PROMPT_GOAL_ICON: "G" }, ["--goal"], dir)).toBe("π G goal");
      expect(runIndicator({ ...baseEnv, NO_COLOR: "1" }, ["--goal-info"], dir)).toBe('active · Fix "quoted" {braces} $PATH\\nnow (4.2k tokens, 45s)');

      // Budget-limited goal
      writeFileSync(sessFile, JSON.stringify({
        type: "mode_change",
        mode: "goal_paused",
        data: {
          goal: {
            id: "g1",
            objective: "Keep refactoring",
            status: "budget-limited",
            tokensUsed: 50000,
            tokenBudget: 50000,
            timeUsedSeconds: 125,
          },
        },
      }) + "\n", { flag: "a" });
      expect(runIndicator({ ...baseEnv, NO_COLOR: "1" }, ["--goal"], dir)).toBe("π ⚠ goal 100%");
      expect(runIndicator(baseEnv, ["--goal"], dir)).toBe("\x1b[1;38;5;171mπ\x1b[0m \x1b[1;31m⚠ goal 100%\x1b[0m");
      expect(runIndicator({ ...baseEnv, NO_COLOR: "1" }, ["--goal-info"], dir)).toBe("budget-limited · Keep refactoring (50.0k / 50.0k tokens, 100%, 2m 5s)");

      // Completed goal renders muted badge (matching completed todos)
      writeFileSync(sessFile, [
        { type: "mode_change", mode: "none" },
        { type: "custom", customType: "goal-completed", data: { objective: "Keep refactoring", tokensUsed: 48000, tokenBudget: 50000, timeUsedSeconds: 120 } },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n", { flag: "a" });
      expect(runIndicator({ ...baseEnv, NO_COLOR: "1" }, ["--goal"], dir)).toBe("π ✓ goal");
      expect(runIndicator(baseEnv, ["--goal"], dir)).toBe("\x1b[2;38;5;244mπ ✓ goal\x1b[0m");

      // Dropped goal (mode_change -> none without goal-completed) clears indicator
      writeFileSync(sessFile, [
        { type: "mode_change", mode: "goal", data: { goal: { id: "g2", objective: "Temp", status: "active", tokensUsed: 0 } } },
        { type: "mode_change", mode: "none" },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n", { flag: "a" });
      expect(runIndicator({ ...baseEnv, NO_COLOR: "1" }, ["--goal"], dir)).toBe("");
      expect(runIndicator({ ...baseEnv, NO_COLOR: "1" }, ["--goal-info"], dir)).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("renders goal right after todos in --todo (including when all todos are done or zero todos exist)", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-todo-goal-"));
    try {
      const sessFile = join(dir, "todo-goal.jsonl");
      const env = { PI_CODING_AGENT_DIR: dir, TMPDIR: dir, OMP_ZSH_SESSION_FILE: sessFile };
      // Goal only (0 todos) still renders via --todo
      writeFileSync(sessFile, JSON.stringify({
        type: "mode_change",
        mode: "goal_paused",
        data: { goal: { id: "g1", objective: "Finish", status: "paused", tokensUsed: 5000 } },
      }) + "\n");
      expect(runIndicator({ ...env, NO_COLOR: "1" }, ["--todo"], dir)).toBe("π ⏸ goal");
      expect(runIndicator(env, ["--todo"], dir)).toBe("\x1b[1;38;5;171mπ\x1b[0m \x1b[1;33m⏸ goal\x1b[0m");

      // Completed todos + paused goal -> bright π, muted ✓ 2/2, yellow ⏸ goal
      writeFileSync(sessFile, JSON.stringify({
        type: "custom", customType: "user_todo_edit", data: { phases: todoPhases(["completed", "completed"]) },
      }) + "\n", { flag: "a" });
      expect(runIndicator({ ...env, NO_COLOR: "1" }, ["--todo"], dir)).toBe("π ✓ 2/2 ⏸ goal");
      expect(runIndicator(env, ["--todo"], dir)).toBe("\x1b[1;38;5;171mπ\x1b[0m \x1b[2;38;5;244m✓ 2/2\x1b[0m \x1b[1;33m⏸ goal\x1b[0m");

      // Completed todos + completed goal -> uniformly muted
      writeFileSync(sessFile, [
        { type: "mode_change", mode: "none" },
        { type: "custom", customType: "goal-completed", data: { objective: "Finish", tokensUsed: 5000 } },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n", { flag: "a" });
      expect(runIndicator(env, ["--todo"], dir)).toBe("\x1b[2;38;5;244mπ ✓ 2/2 ✓ goal\x1b[0m");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves context token count across zero-token aborted/error assistant turns and falls back to token component sum", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-abort-tok-"));
    try {
      const sessFile = join(dir, "aborted.jsonl");
      writeFileSync(sessFile, [
        { type: "session", id: "abt001" },
        { type: "model_change", model: "aigo-gemini/gemini-4-neon" },
        { type: "thinking_level_change", thinkingLevel: "max" },
        {
          type: "message",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            usage: { input: 52860, output: 562, cacheRead: 0, cacheWrite: 0, totalTokens: 53422, cost: { total: 22.69 } },
          },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            stopReason: "aborted",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          },
        },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n");

      const env = { PI_CODING_AGENT_DIR: dir, TMPDIR: dir, OMP_ZSH_SESSION_FILE: sessFile, NO_COLOR: "1" };
      expect(runIndicator(env, [], dir)).toBe("π 53.4k $22.69 aigo-gemini/gemini-4-neon █");

      // Provider omitting totalTokens (or setting 0) while populating input+cacheRead+output still computes context tokens, ignoring cost.input
      writeFileSync(sessFile, JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          stopReason: "stop",
          usage: { input: 1000, output: 200, cacheRead: 60000, cacheWrite: 0, cost: { input: 999, total: 0.05 } },
        },
      }) + "\n", { flag: "a" });
      expect(runIndicator(env, [], dir)).toBe("π 61.2k $22.74 aigo-gemini/gemini-4-neon █");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("matches omp TUI cost (model_usage + subagent tree + task details + forkBaseline) and ignores assistant JSON quoted in tool results", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-cost-parity-"));
    try {
      const sessFile = join(dir, "2026-12-01_cost01.jsonl");
      const subDir = join(dir, "2026-12-01_cost01");
      writeFileSync(
        sessFile,
        [
          { type: "session", id: "cost01" },
          { type: "model_change", model: "aigo-gemini/gemini-4-neon" },
          {
            type: "message",
            message: {
              role: "assistant",
              usage: { totalTokens: 12000, cost: { total: 1.25 } },
            },
          },
          {
            type: "model_usage",
            purpose: "compaction:handoff",
            usage: { totalTokens: 400, cost: { total: 0.75 } },
          },
          // Tool result quoting an assistant JSON record must NOT double-count cost or clobber tokens
          {
            type: "message",
            message: {
              role: "toolResult",
              toolName: "read",
              content: [{
                type: "text",
                text: JSON.stringify({
                  type: "message",
                  message: { role: "assistant", usage: { totalTokens: 999999, cost: { total: 500.0 } } },
                }),
              }],
            },
          },
        ].map((e) => JSON.stringify(e)).join("\n") + "\n",
      );

      const env = { PI_CODING_AGENT_DIR: dir, TMPDIR: dir, OMP_ZSH_SESSION_FILE: sessFile, NO_COLOR: "1" };
      // Own cost = $1.25 + $0.75 = $2.00; quoted assistant JSON ignored
      expect(runIndicator(env, [], dir)).toBe("π 12.0k $2.00 aigo-gemini/gemini-4-neon");

      // Persisted subagent transcripts add (+subagent) matching omp TUI; advisor*.jsonl excluded
      spawnSync("mkdir", ["-p", subDir]);
      writeFileSync(
        join(subDir, "WorkerA.jsonl"),
        [
          { type: "message", message: { role: "assistant", usage: { totalTokens: 1000, cost: { total: 0.42 } } } },
          { type: "model_usage", purpose: "recap", usage: { totalTokens: 100, cost: { total: 0.08 } } },
        ].map((e) => JSON.stringify(e)).join("\n") + "\n",
      );
      writeFileSync(
        join(subDir, "advisor-1.jsonl"),
        JSON.stringify({ type: "message", message: { role: "assistant", usage: { totalTokens: 100, cost: { total: 9.99 } } } }) + "\n",
      );
      expect(runIndicator(env, [], dir)).toBe("π 12.0k $2.00 (+0.50) aigo-gemini/gemini-4-neon");

      // Incremental append adds new assistant + model_usage cost accurately via delta cache
      writeFileSync(
        sessFile,
        [
          { type: "message", message: { role: "assistant", usage: { totalTokens: 18000, cost: { total: 0.50 } } } },
          { type: "model_usage", purpose: "recap", usage: { totalTokens: 200, cost: { total: 0.10 } } },
        ].map((e) => JSON.stringify(e)).join("\n") + "\n",
        { flag: "a" },
      );
      expect(runIndicator(env, [], dir)).toBe("π 18.0k $2.60 (+0.50) aigo-gemini/gemini-4-neon");

      // Forked session with forkBaseline shows branch spend + [earlier]
      const forkFile = join(dir, "2026-12-01_fork01.jsonl");
      writeFileSync(
        forkFile,
        [
          { type: "session", id: "fork01", forkBaseline: { own: 3.10, subagents: 0 } },
          { type: "model_change", model: "aigo-gemini/gemini-4-neon" },
          { type: "message", message: { role: "assistant", usage: { totalTokens: 5000, cost: { total: 3.10 } } } },
          { type: "message", message: { role: "assistant", usage: { totalTokens: 8000, cost: { total: 0.42 } } } },
        ].map((e) => JSON.stringify(e)).join("\n") + "\n",
      );
      expect(runIndicator({ ...env, OMP_ZSH_SESSION_FILE: forkFile }, [], dir)).toBe(
        "π 8.0k $0.42 [$3.10] aigo-gemini/gemini-4-neon",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
