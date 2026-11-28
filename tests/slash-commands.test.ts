import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCompactRpcCommand,
  buildShakeRpcCommand,
  formatBtwHistory,
  formatContextReport,
} from "../src/rpc-cmd.ts";
import {
  appendResetBoundary,
  dumpSessionTranscript,
  extractCopyItems,
  formatSessionDisplay,
  listSessions,
  loadPinnedSessionIds,
  setSessionPinned,
} from "../src/session.ts";

describe("Wave 1 slash command helpers", () => {
  test("pins and unpins sessions in omp-compatible session-pins.json and sorts pinned sessions first", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "omp-zsh-pin-test-"));
    try {
      const sessDir = join(agentDir, "sessions", "-proj");
      mkdirSync(sessDir, { recursive: true });
      const oldFile = join(sessDir, "2026-11-20T01-00-00-000Z_11111111-aaaa.jsonl");
      const newFile = join(sessDir, "2026-11-28T01-00-00-000Z_22222222-bbbb.jsonl");

      writeFileSync(
        oldFile,
        [
          JSON.stringify({ type: "session", id: "11111111-aaaa", cwd: "/proj" }),
          JSON.stringify({ type: "title_change", title: "Older Session" }),
        ].join("\n") + "\n",
      );
      writeFileSync(
        newFile,
        [
          JSON.stringify({ type: "session", id: "22222222-bbbb", cwd: "/proj" }),
          JSON.stringify({ type: "title_change", title: "Newer Session" }),
        ].join("\n") + "\n",
      );

      // Pin the older session -> should sort before the newer session
      expect(setSessionPinned("11111111-aaaa", true, agentDir)).toEqual({
        pinned: true,
        changed: true,
      });
      expect(setSessionPinned("11111111-aaaa", true, agentDir)).toEqual({
        pinned: true,
        changed: false,
      });

      const pinsJson = JSON.parse(readFileSync(join(agentDir, "session-pins.json"), "utf8"));
      expect(pinsJson).toEqual(["11111111-aaaa"]);
      expect(loadPinnedSessionIds(agentDir).has("11111111-aaaa")).toBe(true);

      const listed = listSessions({ agentDir });
      expect(listed.map((s) => s.id)).toEqual(["11111111-aaaa", "22222222-bbbb"]);
      expect(listed[0]?.pinned).toBe(true);
      expect(formatSessionDisplay(listed[0]!, undefined, false)).toStartWith("★ ");

      // Unpin restores mtime order
      expect(setSessionPinned("11111111-aaaa", false, agentDir)).toEqual({
        pinned: false,
        changed: true,
      });
      expect(loadPinnedSessionIds(agentDir).size).toBe(0);
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  test("appendResetBoundary appends valid reset_boundary and scopes copy/dump properly", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-clear-test-"));
    try {
      const file = join(dir, "2026-11-28T01-00-00-000Z_aaaa1111-0001.jsonl");
      const artDir = join(dir, "2026-11-28T01-00-00-000Z_aaaa1111-0001");
      mkdirSync(artDir, { recursive: true });
      writeFileSync(join(artDir, "0.log"), "spill output");

      writeFileSync(
        file,
        [
          JSON.stringify({ type: "session", id: "aaaa1111-0001", cwd: "/proj" }),
          JSON.stringify({ type: "title_change", id: "11111111", title: "Demo Thread" }),
          JSON.stringify({
            type: "message",
            id: "22222222",
            parentId: "11111111",
            message: { role: "user", content: "Old question before clear" },
          }),
          JSON.stringify({
            type: "message",
            id: "33333333",
            parentId: "22222222",
            message: { role: "assistant", content: "Old answer https://old.example.com" },
          }),
        ].join("\n") + "\n",
      );

      const boundary = appendResetBoundary(file);
      expect(boundary.id).toMatch(/^[0-9a-f]{8}$/);
      expect(boundary.parentId).toBe("33333333");

      // Append a new turn after reset_boundary
      const afterTurn = [
        JSON.stringify({
          type: "message",
          id: "44444444",
          parentId: boundary.id,
          message: { role: "user", content: "New question after clear" },
        }),
        JSON.stringify({
          type: "message",
          id: "55555555",
          parentId: "44444444",
          message: {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                name: "bash",
                arguments: { command: "bun test" },
              },
              {
                type: "text",
                text: "See https://docs.example.com/guide and local://0.log\n```ts\nconst x = 42;\n```\n```sh\necho done\n```",
              },
            ],
          },
        }),
      ].join("\n");
      writeFileSync(file, readFileSync(file, "utf8") + afterTurn + "\n");

      // Copy items ignore pre-reset_boundary messages
      const textItems = extractCopyItems(file, "text");
      expect(textItems).toHaveLength(1);
      expect(textItems[0]?.value).toContain("docs.example.com");

      const codeItems = extractCopyItems(file, "code");
      expect(codeItems.map((i) => i.value)).toEqual(["echo done", "const x = 42;"]);

      const cmdItems = extractCopyItems(file, "cmd");
      expect(cmdItems.map((i) => i.value)).toEqual(["bun test", "echo done"]);

      const linkItems = extractCopyItems(file, "link");
      expect(linkItems.map((i) => i.value)).toEqual(["https://docs.example.com/guide"]);

      const localItems = extractCopyItems(file, "local");
      expect(localItems.some((i) => i.value === "local://0.log")).toBe(true);
      expect(localItems.some((i) => i.value.endsWith("0.log") && existsSync(i.value))).toBe(true);

      // Default dump omits pre-clear messages; dump all includes everything
      const dumpLive = dumpSessionTranscript(file, false);
      expect(dumpLive).toContain("New question after clear");
      expect(dumpLive).not.toContain("Old question before clear");

      const dumpAll = dumpSessionTranscript(file, true);
      expect(dumpAll).toContain("Old question before clear");
      expect(dumpAll).toContain("Context cleared");
      expect(dumpAll).toContain("New question after clear");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rpc-cmd builders and formatters handle compact, shake, context, and btw history", () => {
    expect(buildCompactRpcCommand([])).toEqual({ type: "compact" });
    expect(buildCompactRpcCommand(["keep", "db", "schema"])).toEqual({
      type: "compact",
      customInstructions: "keep db schema",
    });
    expect(buildCompactRpcCommand(["soft", "focus", "on", "tests"])).toEqual({
      type: "prompt",
      message: "/compact soft focus on tests",
    });
    expect(buildCompactRpcCommand(["handoff"])).toEqual({
      type: "prompt",
      message: "/compact handoff",
    });

    expect(buildShakeRpcCommand([])).toEqual({ cmd: { type: "prompt", message: "/shake" } });
    expect(buildShakeRpcCommand(["images"])).toEqual({
      cmd: { type: "prompt", message: "/shake images" },
    });
    expect(buildShakeRpcCommand(["bogus"]).error).toContain("Unknown shake mode");

    const report = formatContextReport(
      {
        sessionId: "abc12345",
        sessionName: "Fix parser",
        model: { provider: "anthropic", id: "claude-sonnet-4-5" },
        thinkingLevel: "high",
        messageCount: 12,
        contextUsage: { tokens: 45_000, contextWindow: 200_000, percent: 22.5 },
      },
      { tokens: { input: 30_000, output: 4_000, cacheRead: 11_000 }, cost: 0.1234 },
    );
    expect(report).toContain("22.5%");
    expect(report).toContain("45.0k / 200.0k");
    expect(report).toContain("anthropic/claude-sonnet-4-5:high");
    expect(report).toContain("$0.1234");

    expect(formatBtwHistory([])).toContain("No /btw history");
    expect(
      formatBtwHistory([{ question: "Why lock?", answer: "Prevents race.", status: "complete" }]),
    ).toContain("Why lock?");
  });

  test("cli.ts effort command shows current level, sets new level, and rejects invalid levels", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-effort-test-"));
    const stateFile = join(dir, "state.sh");
    try {
      const show = spawnSync("bun", ["src/cli.ts", "effort", "--active", "anthropic/claude-sonnet-4-5:medium"], {
        encoding: "utf8",
      });
      expect(show.status).toBe(0);
      expect(show.stdout).toContain("effort: medium (anthropic/claude-sonnet-4-5)");

      const set = spawnSync(
        "bun",
        ["src/cli.ts", "effort", "--active", "anthropic/claude-sonnet-4-5:medium", "--state-file", stateFile, "--", "high"],
        { encoding: "utf8" },
      );
      expect(set.status).toBe(0);
      const stateTxt = readFileSync(stateFile, "utf8");
      expect(stateTxt).toContain("OMP_ZSH_ACTION='set'");
      expect(stateTxt).toContain("OMP_ZSH_MODEL_OVERRIDE='anthropic/claude-sonnet-4-5:high'");

      const bad = spawnSync("bun", ["src/cli.ts", "effort", "--active", "anthropic/claude-sonnet-4-5", "--", "turbo"], {
        encoding: "utf8",
      });
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain("Invalid thinking level");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
