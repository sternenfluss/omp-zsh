import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractSessionIdFromFile,
  findSessionFile,
  formatRelativeTime,
  listSessions,
  readConfigDefaultModel,
  readSessionModel,
  renderSessionPreview,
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
          JSON.stringify({ type: "model_change", model: "openai/gpt-5" }),
          JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
          JSON.stringify({ type: "model_change", model: "anthropic/claude-sonnet-4-5" }),
        ].join("\n") + "\n",
      );

      expect(findSessionFile("abc12345", dir)).toBe(file);
      expect(extractSessionIdFromFile(file)).toBe("abc12345-dead-beef");
      expect(readSessionModel(file)).toBe("anthropic/claude-sonnet-4-5:high");

      // Clearing thinkingLevel to null drops the :high suffix
      writeFileSync(
        file,
        JSON.stringify({ type: "thinking_level_change", thinkingLevel: null }) + "\n",
        { flag: "a" },
      );
      expect(readSessionModel(file)).toBe("anthropic/claude-sonnet-4-5");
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

  test("lists, filters, and previews sessions while skipping subdirectory jsonl files", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-list-"));
    try {
      const sessDir = join(dir, "sessions", "-workspace");
      const subChangeDir = join(sessDir, "2026-11-26T17-00-00-000Z_aaa11111");
      mkdirSync(subChangeDir, { recursive: true });

      // Should be ignored (inside nested directory, not a session file)
      writeFileSync(join(subChangeDir, "changes.jsonl"), '{"type":"change"}\n');

      const file1 = join(sessDir, "2026-11-26T17-00-00-000Z_aaa11111-0000.jsonl");
      writeFileSync(
        file1,
        [
          JSON.stringify({ type: "title", title: "Fix auth bug" }),
          JSON.stringify({ type: "session", version: 3, id: "aaa11111-0000", cwd: "/proj/a" }),
          JSON.stringify({ type: "model_change", model: "anthropic/claude-sonnet-4-5" }),
          JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
          JSON.stringify({
            type: "message",
            message: { role: "user", content: [{ type: "text", text: "Check login.ts" }] },
          }),
          JSON.stringify({
            type: "message",
            message: { role: "assistant", content: [{ type: "text", text: "Found the race." }] },
          }),
        ].join("\n") + "\n",
      );

      const file2 = join(sessDir, "2026-11-26T18-00-00-000Z_bbb22222-0000.jsonl");
      writeFileSync(
        file2,
        [
          JSON.stringify({ type: "session", version: 3, id: "bbb22222-0000", cwd: "/proj/b" }),
          JSON.stringify({
            type: "message",
            message: { role: "user", content: [{ type: "text", text: "Refactor parser" }] },
          }),
        ].join("\n") + "\n",
      );

      const all = listSessions({ agentDir: dir });
      expect(all).toHaveLength(2);

      const onlyA = listSessions({ agentDir: dir, cwd: "/proj/a" });
      expect(onlyA).toHaveLength(1);
      expect(onlyA[0].title).toBe("Fix auth bug");
      expect(onlyA[0].model).toBe("anthropic/claude-sonnet-4-5:high");
      expect(onlyA[0].turnCount).toBe(1);

      const searched = listSessions({ agentDir: dir, query: "refactor parser" });
      expect(searched).toHaveLength(1);
      expect(searched[0].id).toBe("bbb22222-0000");

      const preview = renderSessionPreview(file1);
      expect(preview).toContain("Fix auth bug");
      expect(preview).toContain("Check login.ts");
      expect(preview).toContain("Found the race.");

      expect(formatRelativeTime(100_000, 130_000)).toBe("now");
      expect(formatRelativeTime(100_000, 400_000)).toBe("5m");
      expect(formatRelativeTime(100_000, 100_000 + 7_200_000)).toBe("2h");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
