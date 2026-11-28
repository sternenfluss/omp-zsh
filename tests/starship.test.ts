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

  test("shares seven-line v3 cache across model and todo modes and invalidates on session changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-starship-todo-"));
    try {
      const sessFile = join(dir, "cache.jsonl");
      const env = { PI_CODING_AGENT_DIR: dir, TMPDIR: dir, OMP_ZSH_SESSION_FILE: sessFile, NO_COLOR: "1", OMP_ZSH_PROMPT_TODO: "1" };
      writeFileSync(sessFile, [
        { type: "model_change", model: "openai/gpt-5" },
        { type: "thinking_level_change", thinkingLevel: "high" },
        { type: "message", message: { role: "assistant", usage: { totalTokens: 1000, cost: { total: 0.01 } } } },
        { type: "custom", customType: "user_todo_edit", data: { phases: todoPhases(["completed", "pending"]) } },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      expect(runIndicator(env)).toBe("π 1.0k $0.01 openai/gpt-5 ▆ ☐ 1/2");
      const cacheFile = join(dir, `omp-zsh-starship-${process.getuid!()}`, "cache.jsonl.cache");
      const cached = readFileSync(cacheFile, "utf8");
      const lines = cached.trimEnd().split("\n");
      expect(lines).toHaveLength(7);
      expect(lines[0]).toStartWith("v3:");
      expect(lines.slice(1)).toEqual(["openai/gpt-5", "high", "1000", "0.010000", "1", "2"]);
      expect(runIndicator(env, ["--todo"])).toBe("π ☐ 1/2");
      expect(readFileSync(cacheFile, "utf8")).toBe(cached);
      writeFileSync(sessFile, JSON.stringify({
        type: "custom", customType: "user_todo_edit", data: { phases: todoPhases(["completed", "completed", "completed"]) },
      }) + "\n", { flag: "a" });
      expect(runIndicator(env, ["--todo"])).toBe("π ✓ 3/3");
      expect(runIndicator(env)).toBe("π 1.0k $0.01 openai/gpt-5 ▆ ✓ 3/3");
      const updated = readFileSync(cacheFile, "utf8").trimEnd().split("\n");
      expect(updated[0]).not.toBe(lines[0]);
      expect(updated.slice(1)).toEqual(["openai/gpt-5", "high", "1000", "0.010000", "3", "3"]);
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
});
