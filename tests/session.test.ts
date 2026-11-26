import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractSessionIdFromFile,
  findSessionFile,
  readConfigDefaultModel,
  readSessionModel,
} from "../src/session.ts";

describe("session helpers", () => {
  test("reads latest model_change and thinking_level_change from session jsonl", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-test-"));
    try {
      const sessDir = join(dir, "sessions", "-workspace");
      mkdirSync(sessDir, { recursive: true });
      const file = join(sessDir, "2026-11-26T17-00-00-000Z_abc12345-dead-beef.jsonl");
      writeFileSync(
        file,
        [
          JSON.stringify({ type: "session", version: 3, id: "abc12345-dead-beef", cwd: "/tmp" }),
          JSON.stringify({ type: "model_change", model: "lux-codex/gpt-6.1-sol" }),
          JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
          JSON.stringify({ type: "model_change", model: "aigo-gemini/gemini-4-neon" }),
        ].join("\n") + "\n",
      );

      expect(findSessionFile("abc12345", dir)).toBe(file);
      expect(extractSessionIdFromFile(file)).toBe("abc12345-dead-beef");
      expect(readSessionModel(file)).toBe("aigo-gemini/gemini-4-neon:high");

      // Clearing thinkingLevel to null drops the :high suffix
      writeFileSync(
        file,
        JSON.stringify({ type: "thinking_level_change", thinkingLevel: null }) + "\n",
        { flag: "a" },
      );
      expect(readSessionModel(file)).toBe("aigo-gemini/gemini-4-neon");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("falls back to assistant message provider/model when no model_change exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-test-"));
    try {
      const file = join(dir, "s.jsonl");
      writeFileSync(
        file,
        JSON.stringify({
          type: "message",
          message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4-6" },
        }) + "\n",
      );
      expect(readSessionModel(file)).toBe("anthropic/claude-sonnet-4-6");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prefers project .omp/config.yml over global config.yml", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-cfg-"));
    try {
      const proj = join(dir, "proj");
      const agent = join(dir, "agent");
      mkdirSync(join(proj, ".omp"), { recursive: true });
      mkdirSync(agent, { recursive: true });
      writeFileSync(join(agent, "config.yml"), "modelRoles:\n  default: global/model:high\n");
      expect(readConfigDefaultModel(proj, agent)).toBe("global/model:high");

      writeFileSync(join(proj, ".omp", "config.yml"), 'modelRoles:\n  default: "proj/model:low" # note\n');
      expect(readConfigDefaultModel(proj, agent)).toBe("proj/model:low");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
