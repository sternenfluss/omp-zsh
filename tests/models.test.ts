import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  filterModels,
  formatContextWindow,
  loadModels,
  parseCompleteModelsOutput,
  parseModelsYaml,
  splitModelSpec,
} from "../src/models.ts";

describe("model helpers", () => {
  test("splits trailing thinking effort without mangling non-effort colons", () => {
    expect(splitModelSpec("aigo-gemini/gemini-4-neon:high")).toEqual({
      model: "aigo-gemini/gemini-4-neon",
      thinking: "high",
    });
    expect(splitModelSpec("openrouter/google/gemini:free")).toEqual({
      model: "openrouter/google/gemini:free",
    });
    expect(splitModelSpec("ollama/llama3:8b:medium")).toEqual({
      model: "ollama/llama3:8b",
      thinking: "medium",
    });
  });

  test("parses models.yml and omp __complete models output", () => {
    const yaml = `
providers:
  aigo-gemini:
    models:
      - id: gemini-4-neon
        name: Gemini 4 Neon
        reasoning: true
        contextWindow: 1000000
  openrouter:
    models:
      - id: google/gemini-3-pro
        contextWindow: 200000
`;
    const parsed = parseModelsYaml(yaml);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].key).toBe("aigo-gemini/gemini-4-neon");
    expect(parsed[0].reasoning).toBe(true);
    expect(parsed[1].key).toBe("openrouter/google/gemini-3-pro");

    const completed = parseCompleteModelsOutput(
      "opencode-go/glm-5\topencode-go\nglm-5\topencode-go\nclaude-opus-5\tanthropic\n",
    );
    expect(completed.map((m) => m.key)).toEqual([
      "opencode-go/glm-5",
      "anthropic/claude-opus-5",
    ]);
  });

  test("loads configured + authed models sorted by active then recency", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-models-"));
    try {
      writeFileSync(
        join(dir, "models.yml"),
        `providers:\n  alpha:\n    models:\n      - id: m1\n      - id: m2\n  beta:\n    models:\n      - id: m3\n`,
      );
      const db = new Database(join(dir, "agent.db"));
      db.run(
        "CREATE TABLE auth_credentials (provider TEXT, disabled_cause TEXT); INSERT INTO auth_credentials VALUES ('opencode-go', NULL);",
      );
      db.run(
        "CREATE TABLE model_usage (model_key TEXT, last_used_at INTEGER); INSERT INTO model_usage VALUES ('beta/m3', 2000), ('opencode-go/glm-5', 1500);",
      );
      db.close();

      const fakeCatalog = () => [
        { key: "opencode-go/glm-5", provider: "opencode-go", id: "glm-5", source: "catalog" as const },
        { key: "unauthed/x", provider: "unauthed", id: "x", source: "catalog" as const },
      ];

      const configured = loadModels({
        agentDir: dir,
        activeModel: "alpha/m2:high",
        includeAll: false,
        catalogLoader: fakeCatalog,
        env: {},
      });
      // Active first, then recent (beta/m3, opencode-go/glm-5), then remaining configured (alpha/m1); unauthed excluded
      expect(configured.map((m) => m.key)).toEqual([
        "alpha/m2",
        "beta/m3",
        "opencode-go/glm-5",
        "alpha/m1",
      ]);

      const all = loadModels({
        agentDir: dir,
        activeModel: "alpha/m2:high",
        includeAll: true,
        catalogLoader: fakeCatalog,
        env: {},
      });
      expect(all.some((m) => m.key === "unauthed/x")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("multi-token filterModels and context window formatting", () => {
    const list = parseModelsYaml(`
providers:
  packyapi-cc:
    models:
      - id: claude-opus-5
        name: Claude Opus 5
      - id: claude-sonnet-5
        name: Claude Sonnet 5
  aigo-gemini:
    models:
      - id: gemini-4-neon
        name: Gemini 4 Neon
`);
    expect(filterModels(list, "packy opus").map((m) => m.key)).toEqual([
      "packyapi-cc/claude-opus-5",
    ]);
    expect(filterModels(list, "gemini neon").map((m) => m.key)).toEqual([
      "aigo-gemini/gemini-4-neon",
    ]);
    expect(formatContextWindow(1_000_000)).toBe("1M");
    expect(formatContextWindow(200_000)).toBe("200k");
  });
});
