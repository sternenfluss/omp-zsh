import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ENV_LIST_SEPARATOR,
  ENV_TERM_ACK_FILE,
  ENV_TERM_COMMANDS,
  ENV_TERM_CURRENT_CWD,
  ENV_TERM_CURRENT_ROOT,
  ENV_TERM_CWDS,
  ENV_TERM_EXIT_CODES,
  ENV_TERM_MAX_COMMANDS,
  ENV_TERM_ROOTS,
  ENV_TERM_SEQS,
  ENV_TERM_TIMESTAMPS,
  ENV_TERM_TTL_SECONDS,
  TERM_CONTEXT_CUSTOM_TYPE,
  formatTerminalContextXml,
  isNoisyCommand,
  isSensitiveCommand,
  parseTerminalContextFromEnv,
} from "../src/term-context.ts";
import ompZshTermContext, {
  ENV_TUI_EXIT_STATE_FILE,
  type BeforeAgentStartEvent,
  type BeforeAgentStartResult,
  type OmpExtensionAPI,
  type OmpExtensionContext,
} from "../src/term-context-ext.ts";

const SEP = ENV_LIST_SEPARATOR;

describe("term-context filtering and parsing", () => {
  test("detects sensitive commands and HIST_IGNORE_SPACE leading whitespace", () => {
    expect(isSensitiveCommand(" echo secret")).toBe(true);
    expect(isSensitiveCommand("export OPENAI_API_KEY=sk-123456")).toBe(true);
    expect(isSensitiveCommand("GITHUB_TOKEN=abc cargo test")).toBe(true);
    expect(isSensitiveCommand("curl -H 'Authorization: Bearer xyz' https://api.test")).toBe(true);
    expect(isSensitiveCommand("git clone https://user:pass@github.com/org/repo.git")).toBe(true);
    expect(isSensitiveCommand("gh auth login")).toBe(true);
    expect(isSensitiveCommand("omp auth export")).toBe(true);
    expect(isSensitiveCommand("echo sk-abcdefghijklmnopqrstuvwxyz")).toBe(true);

    expect(isSensitiveCommand("cargo test --workspace")).toBe(false);
    expect(isSensitiveCommand("curl https://example.com/status")).toBe(false);
    expect(isSensitiveCommand("docker run -p 8080:80 nginx")).toBe(false);
  });

  test("filters noisy commands while preserving failed navigation/inspection commands", () => {
    expect(isNoisyCommand(": fix this", 0)).toBe(true);
    expect(isNoisyCommand("omp --resume abc", 0)).toBe(true);
    expect(isNoisyCommand("command omp", 1)).toBe(true);
    expect(isNoisyCommand("clear", 0)).toBe(true);
    expect(isNoisyCommand("exit", 0)).toBe(true);
    expect(isNoisyCommand("ls -la", 0)).toBe(true);
    expect(isNoisyCommand("cd src", 0)).toBe(true);
    expect(isNoisyCommand("pwd", 0)).toBe(true);

    // Non-zero exit for ls/cd is kept as actionable failure signal
    expect(isNoisyCommand("ls /nonexistent", 2)).toBe(false);
    expect(isNoisyCommand("cd /missing", 1)).toBe(false);

    // Normal work commands are kept regardless of exit code
    expect(isNoisyCommand("bun test", 0)).toBe(false);
    expect(isNoisyCommand("bun test", 1)).toBe(false);
  });

  test("parses \\x1F-separated env vars, preserves colons & empty roots, scopes by repo root, and applies TTL & cap", () => {
    const now = 1_700_001_000;
    const env: Record<string, string> = {
      [ENV_TERM_SEQS]: ["1", "2", "3", "4", "5", "6"].join(SEP),
      [ENV_TERM_COMMANDS]: [
        "cargo test", // seq 1: old (expired)
        "git status", // seq 2: repo-a (different repo)
        "export API_KEY=secret", // seq 3: sensitive
        "docker run -p 8080:80 nginx", // seq 4: repo-b (kept)
        "bun test", // seq 5: repo-b/sub (kept)
        "curl https://example.com:8443/health", // seq 6: repo-b (kept)
      ].join(SEP),
      [ENV_TERM_EXIT_CODES]: ["1", "0", "0", "0", "1", "22"].join(SEP),
      [ENV_TERM_CWDS]: [
        "/work/repo-b",
        "/work/repo-a",
        "/work/repo-b",
        "/work/repo-b",
        "/work/repo-b/packages/api",
        "/work/repo-b",
      ].join(SEP),
      [ENV_TERM_ROOTS]: [
        "/work/repo-b",
        "/work/repo-a",
        "/work/repo-b",
        "/work/repo-b",
        "/work/repo-b",
        "/work/repo-b",
      ].join(SEP),
      [ENV_TERM_TIMESTAMPS]: [
        String(now - 2000), // expired (>900s)
        String(now - 30),
        String(now - 20),
        String(now - 15),
        String(now - 10),
        String(now - 5),
      ].join(SEP),
      [ENV_TERM_CURRENT_CWD]: "/work/repo-b",
      [ENV_TERM_CURRENT_ROOT]: "/work/repo-b",
      [ENV_TERM_MAX_COMMANDS]: "2",
      [ENV_TERM_TTL_SECONDS]: "900",
    };

    const parsed = parseTerminalContextFromEnv(env, now);
    expect(parsed.maxSeq).toBe(6);
    expect(parsed.entries.map((e) => e.seq)).toEqual([5, 6]);
    expect(parsed.entries[0]).toEqual({
      seq: 5,
      command: "bun test",
      exitCode: 1,
      cwd: "/work/repo-b/packages/api",
      repoRoot: "/work/repo-b",
      timestamp: now - 10,
    });
    expect(parsed.entries[1]?.command).toBe("curl https://example.com:8443/health");

    const xml = formatTerminalContextXml(parsed.entries, "/work/repo-b", now);
    expect(xml).toContain("<shell_activity>");
    expect(xml).toContain("[exit 1, 10s ago, cwd: packages/api] `bun test`");
    expect(xml).toContain("[exit 22, 5s ago] `curl https://example.com:8443/health`");
    expect(xml).not.toContain("cwd: /work/repo-b]");
    expect(xml).toContain("</shell_activity>");
  });

  test("scopes non-git directories by exact cwd and preserves positional alignment with empty roots", () => {
    const now = 1_700_001_000;
    const env: Record<string, string> = {
      [ENV_TERM_SEQS]: ["1", "2", "3"].join(SEP),
      [ENV_TERM_COMMANDS]: ["make build", "pytest", "ruff check"].join(SEP),
      [ENV_TERM_EXIT_CODES]: ["0", "1", "0"].join(SEP),
      [ENV_TERM_CWDS]: ["/tmp/scratch", "/work/repo-a", "/tmp/scratch"].join(SEP),
      [ENV_TERM_ROOTS]: ["", "/work/repo-a", ""].join(SEP),
      [ENV_TERM_TIMESTAMPS]: [String(now - 10), String(now - 8), String(now - 2)].join(SEP),
      [ENV_TERM_CURRENT_CWD]: "/tmp/scratch",
      [ENV_TERM_CURRENT_ROOT]: "",
    };

    const parsed = parseTerminalContextFromEnv(env, now);
    expect(parsed.entries.map((e) => e.command)).toEqual(["make build", "ruff check"]);
  });
});

describe("term-context-ext omp extension", () => {
  function createMockPi(thinkingGetter: () => string | undefined = () => "high") {
    let beforeHandler:
      | ((
          event: BeforeAgentStartEvent,
          ctx: OmpExtensionContext,
        ) => BeforeAgentStartResult | undefined | Promise<BeforeAgentStartResult | undefined>)
      | undefined;
    let agentStartHandler: ((event: unknown, ctx: OmpExtensionContext) => void) | undefined;
    let sessionClearHandler: ((event: unknown, ctx: OmpExtensionContext) => void) | undefined;
    let sessionStartHandler: ((event: unknown, ctx: OmpExtensionContext) => void) | undefined;
    let sessionShutdownHandler: ((event: unknown, ctx: OmpExtensionContext) => void) | undefined;

    const pi: OmpExtensionAPI = {
      getThinkingLevel: () => thinkingGetter(),
      on(event: string, handler: unknown) {
        if (event === "before_agent_start") beforeHandler = handler as typeof beforeHandler;
        if (event === "agent_start") agentStartHandler = handler as typeof agentStartHandler;
        if (event === "session_clear") sessionClearHandler = handler as typeof sessionClearHandler;
        if (event === "session_start") sessionStartHandler = handler as typeof sessionStartHandler;
        if (event === "session_shutdown") sessionShutdownHandler = handler as typeof sessionShutdownHandler;
      },
    } as OmpExtensionAPI;

    return {
      pi,
      emitBefore: (event: BeforeAgentStartEvent, ctx: OmpExtensionContext = {}) =>
        beforeHandler?.(event, ctx),
      emitAgentStart: (ctx: OmpExtensionContext = {}) => agentStartHandler?.({}, ctx),
      emitSessionClear: () => sessionClearHandler?.({}, {}),
      emitSessionStart: (ctx: OmpExtensionContext = {}) => sessionStartHandler?.({}, ctx),
      emitSessionShutdown: (ctx: OmpExtensionContext = {}) => sessionShutdownHandler?.({}, ctx),
    };
  }

  test("injects once on prompt, tolerates before_agent_start re-entry, and writes ack only on agent_start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-ext-test-"));
    const ackFile = join(dir, "ack");
    try {
      const now = Math.floor(Date.now() / 1000);
      const env: Record<string, string> = {
        [ENV_TERM_SEQS]: ["4", "5"].join(SEP),
        [ENV_TERM_COMMANDS]: ["cargo build", "cargo test"].join(SEP),
        [ENV_TERM_EXIT_CODES]: ["0", "1"].join(SEP),
        [ENV_TERM_CWDS]: ["/proj", "/proj"].join(SEP),
        [ENV_TERM_ROOTS]: ["/proj", "/proj"].join(SEP),
        [ENV_TERM_TIMESTAMPS]: [String(now - 20), String(now - 5)].join(SEP),
        [ENV_TERM_CURRENT_CWD]: "/proj",
        [ENV_TERM_CURRENT_ROOT]: "/proj",
        [ENV_TERM_ACK_FILE]: ackFile,
      };

      const mock = createMockPi();
      ompZshTermContext(mock.pi, env);

      // Revive events must be ignored
      expect(await mock.emitBefore({ reason: "revive" })).toBeUndefined();
      expect(existsSync(ackFile)).toBe(false);

      // First before_agent_start returns custom_message but does not write ack yet
      const r1 = await mock.emitBefore({ reason: "prompt", prompt: "fix this" });
      expect(r1?.message?.customType).toBe(TERM_CONTEXT_CUSTOM_TYPE);
      expect(r1?.message?.display).toBe(false);
      expect(r1?.message?.attribution).toBe("agent");
      expect(r1?.message?.content).toContain("cargo test");
      expect(existsSync(ackFile)).toBe(false);

      // Policy retry re-entry before agent_start still returns the same message
      const rRetry = await mock.emitBefore({ reason: "prompt", prompt: "fix this" });
      expect(rRetry?.message?.content).toContain("cargo test");
      expect(existsSync(ackFile)).toBe(false);

      // Once agent_start fires, ack is written with seq + session ID
      mock.emitAgentStart({ sessionManager: { getSessionId: () => "sess-1234" } });
      expect(readFileSync(ackFile, "utf8")).toBe("5\nsess-1234\n");

      // Turn 2 inside the same TUI session does not re-inject startup commands
      const r2 = await mock.emitBefore({ reason: "prompt", prompt: "next turn" });
      expect(r2).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not write ack if TUI exits without sending a prompt or after session_clear", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-ext-noop-"));
    const ackFile = join(dir, "ack");
    try {
      const now = Math.floor(Date.now() / 1000);
      const env: Record<string, string> = {
        [ENV_TERM_SEQS]: "3",
        [ENV_TERM_COMMANDS]: "bun test",
        [ENV_TERM_EXIT_CODES]: "1",
        [ENV_TERM_CWDS]: "/proj",
        [ENV_TERM_ROOTS]: "/proj",
        [ENV_TERM_TIMESTAMPS]: String(now - 3),
        [ENV_TERM_CURRENT_CWD]: "/proj",
        [ENV_TERM_CURRENT_ROOT]: "/proj",
        [ENV_TERM_ACK_FILE]: ackFile,
      };

      const mock = createMockPi();
      ompZshTermContext(mock.pi, env);
      mock.emitSessionClear();
      expect(await mock.emitBefore({ reason: "prompt" })).toBeUndefined();
      expect(existsSync(ackFile)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("records main-session model change on session_shutdown and ignores subagent shutdowns", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-ext-exit-"));
    const exitFile = join(dir, "tui-exit.json");
    try {
      let currentThinking = "high";
      const mock = createMockPi(() => currentThinking);
      ompZshTermContext(mock.pi, { [ENV_TUI_EXIT_STATE_FILE]: exitFile });

      mock.emitSessionStart({
        agent: { kind: "main" },
        model: { provider: "anthropic", id: "claude-sonnet-4-5" },
        sessionManager: { getSessionId: () => "sess-1", getSessionFile: () => "/tmp/s1.jsonl" },
      });

      // Subagent shutdown must NOT write or overwrite the main session exit state
      mock.emitSessionShutdown({
        agent: { kind: "sub" },
        model: { provider: "openai", id: "gpt-4o-mini" },
        sessionManager: { getSessionId: () => "sub-99", getSessionFile: () => "/tmp/sub.jsonl" },
      });
      expect(existsSync(exitFile)).toBe(false);

      // Main session switched model + thinking level and shuts down
      currentThinking = "medium";
      mock.emitSessionShutdown({
        agent: { kind: "main" },
        model: { provider: "openai", id: "gpt-5.2" },
        sessionManager: { getSessionId: () => "sess-1", getSessionFile: () => "/tmp/s1.jsonl" },
      });

      const saved = JSON.parse(readFileSync(exitFile, "utf8"));
      expect(saved.sessionId).toBe("sess-1");
      expect(saved.model).toBe("openai/gpt-5.2");
      expect(saved.thinking).toBe("medium");
      expect(saved.modelSpec).toBe("openai/gpt-5.2:medium");
      expect(saved.startModel).toBe("anthropic/claude-sonnet-4-5");
      expect(saved.modelChanged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
