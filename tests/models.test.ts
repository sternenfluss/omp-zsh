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
    expect(splitModelSpec("anthropic/claude-sonnet-4-5:high")).toEqual({
      model: "anthropic/claude-sonnet-4-5",
      thinking: "high",
    });
    expect(splitModelSpec("provider/model:free:persistent")).toEqual({
      model: "provider/model:free",
      thinking: "persistent",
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
  google:
    models:
      - id: gemini-2.5-pro
        name: Gemini 2.5 Pro
        reasoning: true
        contextWindow: 1000000
  openrouter:
    models:
      - id: google/gemini-2.5-flash
        contextWindow: 200000
`;
    const parsed = parseModelsYaml(yaml);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].key).toBe("google/gemini-2.5-pro");
    expect(parsed[0].reasoning).toBe(true);
    expect(parsed[1].key).toBe("openrouter/google/gemini-2.5-flash");

    const completed = parseCompleteModelsOutput(
      "openrouter/glm-4.5\topenrouter\nglm-4.5\topenrouter\nclaude-opus-4-5\tanthropic\n",
    );
    expect(completed.map((m) => m.key)).toEqual([
      "openrouter/glm-4.5",
      "anthropic/claude-opus-4-5",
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
        "CREATE TABLE auth_credentials (provider TEXT, disabled_cause TEXT); INSERT INTO auth_credentials VALUES ('openrouter', NULL);",
      );
      db.run(
        "CREATE TABLE model_usage (model_key TEXT, last_used_at INTEGER); INSERT INTO model_usage VALUES ('beta/m3', 2000), ('openrouter/glm-4.5', 1500);",
      );
      db.close();

      const fakeCatalog = () => [
        { key: "openrouter/glm-4.5", provider: "openrouter", id: "glm-4.5", source: "catalog" as const },
        { key: "unauthed/x", provider: "unauthed", id: "x", source: "catalog" as const },
      ];

      const configured = loadModels({
        agentDir: dir,
        activeModel: "alpha/m2:high",
        includeAll: false,
        catalogLoader: fakeCatalog,
        env: {},
      });
      // Active first, then recent (beta/m3, openrouter/glm-4.5), then remaining configured (alpha/m1); unauthed excluded
      expect(configured.map((m) => m.key)).toEqual([
        "alpha/m2",
        "beta/m3",
        "openrouter/glm-4.5",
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
  anthropic:
    models:
      - id: claude-opus-4-5
        name: Claude Opus 4.5
      - id: claude-sonnet-4-5
        name: Claude Sonnet 4.5
  google:
    models:
      - id: gemini-2.5-pro
        name: Gemini 2.5 Pro
`);
    expect(filterModels(list, "anth opus").map((m) => m.key)).toEqual([
      "anthropic/claude-opus-4-5",
    ]);
    expect(filterModels(list, "gemini pro").map((m) => m.key)).toEqual([
      "google/gemini-2.5-pro",
    ]);
    expect(formatContextWindow(1_000_000)).toBe("1M");
    expect(formatContextWindow(200_000)).toBe("200k");
  });
});
