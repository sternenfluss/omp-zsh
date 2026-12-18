import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCompactRpcCommand,
  buildShakeRpcCommand,
  buildPluginReloadPrompt,
  extractToolParameters,
  flattenSessionTree,
  flattenTodoItems,
  formatBashExecutionFooter,
  formatBranchMessagePreview,
  formatBranchMessageRow,
  formatBtwHistory,
  formatBtwList,
  formatBtwThread,
  formatContextReport,
  formatLoginProviderPreview,
  formatLoginProviderRow,
  formatLogoutAccountDisplay,
  formatTodoPreview,
  formatTodoRow,
  formatToolDetail,
  formatToolsList,
  formatToolsTable,
  formatTreePreview,
  formatTreeRow,
  getActiveBranchUserTurns,
  getLatestBtwTurn,
  mergeToolDetails,
  normalizeBranchMessages,
  normalizeLoginProviders,
  normalizeLogoutAccounts,
  normalizeSessionTree,
  normalizeTodoPhases,
  parseBtwInvocation,
  parseMountedCommandDocs,
  parseRedoArgs,
  parseRunArgs,
  parseToolsCommandOutput,
  resolveBtwRecord,
  serializeTodosMarkdown,
  sortLoginProviders,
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

test("selects the supported reload syntax by installed omp version", () => {
  expect(buildPluginReloadPrompt("omp/19.7.0")).toBe("/reload-plugins");
  expect(buildPluginReloadPrompt("omp/19.7.1")).toBe("/reload keep");
  expect(buildPluginReloadPrompt("omp/19.8.1")).toBe("/reload keep");
  expect(buildPluginReloadPrompt("unrecognized")).toBe("/reload-plugins");
});

describe("Bash RPC helpers", () => {
  test("parseRunArgs stops at the command and preserves its flags and spelling", () => {
    expect(parseRunArgs(["pwd"])).toEqual({ yes: false, command: "pwd" });
    expect(parseRunArgs(["ls", "-la"])).toEqual({ yes: false, command: "ls -la" });
    expect(parseRunArgs(["git log -n 5 --yes"])).toEqual({ yes: false, command: "git log -n 5 --yes" });
    expect(parseRunArgs([" -e\tfoo  "])).toEqual({ yes: false, command: "-e\tfoo" });
    expect(parseRunArgs(["--no-context git status"])).toEqual({ yes: false, command: "--no-context git status" });
  });

  test("parseRunArgs consumes only leading runner flags from raw and split input", () => {
    expect(parseRunArgs(["-y ls -la"])).toEqual({ yes: true, command: "ls -la" });
    const expected = { yes: true, command: "printf  '%s' 'a b'" };
    expect(parseRunArgs(["  --yes\t printf  '%s' 'a b'  "])).toEqual(expected);
    expect(parseRunArgs(["--yes", "printf", " '%s' 'a b'"])).toEqual(expected);
  });

  test("parseRunArgs honors the delimiter and handles missing commands", () => {
    expect(parseRunArgs(["--", "--yes", "ls"])).toEqual({ yes: false, command: "--yes ls" });
    expect(parseRunArgs(["-y --\t-y ls"])).toEqual({ yes: true, command: "-y ls" });
    expect(parseRunArgs([])).toEqual({ yes: false, command: "" });
    expect(parseRunArgs(["  \t "])).toEqual({ yes: false, command: "" });
    expect(parseRunArgs(["--yes -- "])).toEqual({ yes: true, command: "" });
  });

  test("formatBashExecutionFooter reports success and line counts", () => {
    expect(formatBashExecutionFooter({ exitCode: 0, totalLines: 12, outputLines: 2 }, false))
      .toBe("✓ Added output to session context (exit 0, 12 lines)");
    expect(formatBashExecutionFooter({ exitCode: 0, outputLines: 1 }, false))
      .toBe("✓ Added output to session context (exit 0, 1 line)");
    expect(formatBashExecutionFooter({}))
      .toBe("\x1b[2;38;5;245m✓ Added output to session context\x1b[0m");
  });

  test("formatBashExecutionFooter reports failures, truncation, cancellation, and timeout", () => {
    expect(formatBashExecutionFooter({ exitCode: 1, totalLines: 45, truncated: true, artifactId: "abc" }, false))
      .toBe("✗ Command exited 1 — output added to session context (45 lines, truncated, artifact abc)");
    expect(formatBashExecutionFooter({ cancelled: true, exitCode: 1 }, false))
      .toBe("✗ Command cancelled — output added to session context");
    expect(formatBashExecutionFooter({ timedOut: true, exitCode: 1 }, false))
      .toBe("✗ Command timed out — output added to session context");
  });
});

describe("Todo RPC helpers", () => {
  const phases = normalizeTodoPhases([
    {
      id: "build",
      name: "Build",
      tasks: [
        { id: "active", content: "Wire the editor", status: "in_progress", notes: "Use the controlling TTY." },
        { id: "default", content: "Run checks", status: "unknown" },
        { content: "Replace old path", status: "dropped" },
        { content: "Skip migration", status: "abandoned", notes: false },
      ],
    },
    { name: "Ship", tasks: [{ id: "active", content: "Draft release", status: "completed" }] },
  ]);

  test("normalizes OMP phases with no IDs and skips malformed entries", () => {
    expect(normalizeTodoPhases(null)).toEqual([]);
    expect(normalizeTodoPhases([
      null, 42, { name: "Bad", tasks: {} },
      { name: "Good", tasks: [null, {}, { content: " " }, { content: "One", status: "pending" }] },
    ])).toEqual([{ id: "phase-1", name: "Good", tasks: [{ id: "task-1", content: "One", status: "pending" }] }]);
    expect(phases[0].id).toBe("build");
    expect(phases[0].tasks).toEqual([
      { id: "active", content: "Wire the editor", status: "in_progress", notes: "Use the controlling TTY." },
      { id: "default", content: "Run checks", status: "pending" },
      { id: "task-3", content: "Replace old path", status: "abandoned" },
      { id: "task-4", content: "Skip migration", status: "abandoned" },
    ]);
    expect(phases[1].tasks[0].status).toBe("completed");
  });

  test("flattens phases in order with unique keys even when IDs repeat", () => {
    const rows = flattenTodoItems(phases);
    expect(flattenTodoItems([])).toEqual([]);
    expect(rows.map((r) => [r.index, r.phaseId, r.phaseName, r.task.content])).toEqual([
      [0, "build", "Build", "Wire the editor"],
      [1, "build", "Build", "Run checks"],
      [2, "build", "Build", "Replace old path"],
      [3, "build", "Build", "Skip migration"],
      [4, "phase-2", "Ship", "Draft release"],
    ]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  });

  test("formats todo rows with the requested icons and optional ANSI color", () => {
    const rows = flattenTodoItems(phases);
    expect(rows.map((row) => formatTodoRow(row, false))).toEqual([
      "● [Build] Wire the editor",
      "○ [Build] Run checks",
      "✕ [Build] Replace old path",
      "✕ [Build] Skip migration",
      "✓ [Ship] Draft release",
    ]);
    expect(formatTodoRow(rows[0])).toContain("\x1b[33m●\x1b[0m");
    expect(formatTodoRow(rows[4])).toContain("\x1b[32m✓\x1b[0m");
  });

  test("previews the selected task, its notes, and only its phase checklist", () => {
    const preview = formatTodoPreview(phases, flattenTodoItems(phases)[0].key, false);
    expect(preview).toStartWith("● Wire the editor\n");
    expect(preview).toContain("Use the controlling TTY.\n\nBuild\n");
    expect(preview).toContain("> ● Wire the editor\n  ○ Run checks\n  ✕ Replace old path\n  ✕ Skip migration\n");
    expect(preview).not.toContain("Draft release");
    expect(preview).not.toContain("\x1b[");
    expect(formatTodoPreview(phases, "missing", false)).toBe("Task not found.\n");
  });

  test("serializes all statuses and separates phases with a blank line", () => {
    expect(serializeTodosMarkdown([])).toBe("");
    expect(serializeTodosMarkdown(phases)).toBe([
      "## Build",
      "- [-] Wire the editor",
      "- [ ] Run checks",
      "- [~] Replace old path",
      "- [~] Skip migration",
      "",
      "## Ship",
      "- [x] Draft release",
      "",
    ].join("\n"));
  });
});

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

  test(":btw parser, record resolver, and multi-turn formatters handle follow-ups and avoid hijacking questions", () => {
    expect(parseBtwInvocation([])).toEqual({ mode: "pick" });
    expect(parseBtwInvocation(["list"])).toEqual({ mode: "list" });
    expect(parseBtwInvocation(["ls"])).toEqual({ mode: "list" });
    // Multi-word questions starting with list/show/use must NOT be hijacked as subcommands
    expect(parseBtwInvocation(["list", "all", "callers", "of", "foo"])).toEqual({
      mode: "ask",
      question: "list all callers of foo",
    });
    expect(parseBtwInvocation(["show", "me", "the", "diff"])).toEqual({
      mode: "ask",
      question: "show me the diff",
    });
    expect(parseBtwInvocation(["show"])).toEqual({ mode: "show" });
    expect(parseBtwInvocation(["show", "1596ab"])).toEqual({ mode: "show", target: "1596ab" });
    expect(parseBtwInvocation(["show", "btw_01k2"])).toEqual({ mode: "show", target: "btw_01k2" });
    expect(parseBtwInvocation(["show", "diff"])).toEqual({ mode: "ask", question: "show diff" });
    expect(parseBtwInvocation(["use", "2"])).toEqual({ mode: "select", target: "2" });
    expect(parseBtwInvocation(["use", "btw-1111"])).toEqual({ mode: "select", target: "btw-1111" });
    expect(parseBtwInvocation(["new"])).toEqual({ mode: "clear" });
    expect(parseBtwInvocation(["new", "+1", "question"])).toEqual({
      mode: "ask",
      question: "+1 question",
    });
    expect(parseBtwInvocation(["+", "what", "about", "locks?"])).toEqual({
      mode: "followup",
      question: "what about locks?",
    });
    expect(parseBtwInvocation(["-r", "elaborate"])).toEqual({
      mode: "followup",
      question: "elaborate",
    });
    expect(parseBtwInvocation(["+"])).toEqual({
      mode: "error",
      error: "Usage: :btw + <follow-up question>",
    });
    expect(parseBtwInvocation(["@1596", "why", "twice?"])).toEqual({
      mode: "followup",
      target: "1596",
      question: "why twice?",
    });
    expect(parseBtwInvocation(["@1596"])).toEqual({ mode: "select", target: "1596" });

    const records = [
      {
        id: "1596aaaa-0001",
        question: "Why does this need a lock?",
        answer: "Two workers write the same file.",
        status: "complete",
        createdAt: Date.now() - 120_000,
        followUps: [
          {
            question: "What if the lock is stale?",
            answer: "Lease check verifies PID liveness.",
            status: "complete",
            updatedAt: Date.now() - 30_000,
          },
        ],
      },
      {
        id: "1596bbbb-0002",
        question: "How is cache invalidated?",
        answer: "By mtime:size signature.",
        status: "complete",
        createdAt: Date.now() - 300_000,
      },
    ];

    expect(getLatestBtwTurn(records[0]).question).toBe("What if the lock is stale?");
    expect(getLatestBtwTurn(records[1]).question).toBe("How is cache invalidated?");

    expect(resolveBtwRecord(records, "1").record?.id).toBe("1596aaaa-0001");
    expect(resolveBtwRecord(records, "2").record?.id).toBe("1596bbbb-0002");
    expect(resolveBtwRecord(records, "1596b").record?.id).toBe("1596bbbb-0002");
    expect(resolveBtwRecord(records, "1596").error).toContain("Ambiguous");
    expect(resolveBtwRecord(records, "deadbeef").error).toContain("No /btw topic");

    const listed = formatBtwList(records, "1596bbbb-0002", false);
    expect(listed).toContain("  1  1596aaaa   2t");
    expect(listed).toContain("*  2  1596bbbb   1t");

    const thread = formatBtwThread(records[0], false);
    expect(thread).toContain("btw 1596aaaa · 2 turns");
    expect(thread).toContain("Q1: Why does this need a lock?");
    expect(thread).toContain("Q2: What if the lock is stale?");
    expect(thread).toContain("Lease check verifies PID liveness.");
  });

  test("cli.ts models-change persists global/project defaults, handles :effort shorthand, and resets project override", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-cm-test-"));
    const agentDir = join(dir, "agent");
    const repoDir = join(dir, "repo");
    const stateFile = join(dir, "state.sh");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
    try {
      // 1. Global save outside session -> clears override, writes global config.yml
      const gSave = spawnSync(
        "bun",
        ["src/cli.ts", "models-change", "--cwd", repoDir, "--state-file", stateFile, "--", "anthropic/claude-sonnet-4-5:high"],
        { env, encoding: "utf8" },
      );
      expect(gSave.status).toBe(0);
      const gState = readFileSync(stateFile, "utf8");
      expect(gState).toContain("OMP_ZSH_ACTION='cm_saved'");
      expect(gState).toContain("OMP_ZSH_CM_SCOPE='global'");
      expect(gState).toContain("OMP_ZSH_NEXT_OVERRIDE=''");
      expect(readFileSync(join(agentDir, "config.yml"), "utf8")).toContain("default: anthropic/claude-sonnet-4-5:high");

      // 2. Project save inside active session -> writes .omp/config.yml AND sets shell override
      const pSave = spawnSync(
        "bun",
        ["src/cli.ts", "models-change", "--project", "--in-session", "--cwd", repoDir, "--state-file", stateFile, "--", "openai/gpt-5.2:medium"],
        { env, encoding: "utf8" },
      );
      expect(pSave.status).toBe(0);
      const pState = readFileSync(stateFile, "utf8");
      expect(pState).toContain("OMP_ZSH_CM_SCOPE='project'");
      expect(pState).toContain("OMP_ZSH_NEXT_OVERRIDE='openai/gpt-5.2:medium'");
      expect(readFileSync(join(repoDir, ".omp", "config.yml"), "utf8")).toContain("default: openai/gpt-5.2:medium");

      // 3. Effort shorthand on project default
      const pEff = spawnSync(
        "bun",
        ["src/cli.ts", "models-change", "--project", "--cwd", repoDir, "--active", "openai/gpt-5.2:medium", "--state-file", stateFile, "--", ":xhigh"],
        { env, encoding: "utf8" },
      );
      expect(pEff.status).toBe(0);
      expect(readFileSync(join(repoDir, ".omp", "config.yml"), "utf8")).toContain("default: openai/gpt-5.2:xhigh");

      // 4. Global save while project overrides -> reports OMP_ZSH_CM_SHADOWED
      const gShadow = spawnSync(
        "bun",
        ["src/cli.ts", "models-change", "--cwd", repoDir, "--state-file", stateFile, "--", "google/gemini-2.5-pro"],
        { env, encoding: "utf8" },
      );
      expect(gShadow.status).toBe(0);
      expect(readFileSync(stateFile, "utf8")).toContain("OMP_ZSH_CM_SHADOWED='openai/gpt-5.2:xhigh'");

      // 5. Project reset removes .omp/config.yml default
      const pReset = spawnSync(
        "bun",
        ["src/cli.ts", "models-change", "--project", "--cwd", repoDir, "--state-file", stateFile, "--", "reset"],
        { env, encoding: "utf8" },
      );
      expect(pReset.status).toBe(0);
      expect(readFileSync(stateFile, "utf8")).toContain("OMP_ZSH_ACTION='cm_reset_project'");
      expect(readFileSync(join(repoDir, ".omp", "config.yml"), "utf8")).not.toContain("openai/gpt-5.2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("formatToolsList formats active tools with/without color, deduplicates, and handles empty list", () => {
    expect(formatToolsList([], false)).toBe("No active tools.\n");
    expect(formatToolsList([], true)).toContain("No active tools.");

    const plain = formatToolsList(["read", "edit", "read", "  bash  ", ""], false);
    expect(plain).toBe("Active Tools (3)\n  - read\n  - edit\n  - bash\n");

    const colored = formatToolsList(["read", "grep"], true);
    expect(colored).toContain("Active Tools");
    expect(colored).toContain("(2)");
    expect(colored).toContain("read");
    expect(colored).toContain("grep");
    expect(colored).toContain("\x1b[");
  });

  test("normalizeLoginProviders handles wrapped objects, direct arrays, and login status aliases", () => {
    expect(normalizeLoginProviders(null)).toEqual([]);
    expect(normalizeLoginProviders({})).toEqual([]);

    const wrapped = normalizeLoginProviders({
      providers: [
        { id: "openai", name: "OpenAI", loggedIn: true, detail: "OAuth" },
        { providerId: "anthropic", label: "Anthropic", authenticated: false },
        { provider: "google", displayName: "Google", hasCredentials: true, source: "keychain" },
        { id: "mistral", configured: true },
        { id: "xai", credentialCount: 2 },
        { id: "empty-id-missing" },
        { name: "missing-id" },
      ],
    });
    expect(wrapped).toEqual([
      { id: "openai", name: "OpenAI", loggedIn: true, detail: "OAuth" },
      { id: "anthropic", name: "Anthropic", loggedIn: false },
      { id: "google", name: "Google", loggedIn: true, detail: "keychain" },
      { id: "mistral", loggedIn: true },
      { id: "xai", loggedIn: true },
      { id: "empty-id-missing", loggedIn: false },
    ]);

    const direct = normalizeLoginProviders([
      { id: "github", status: "authenticated" },
      "local",
    ]);
    expect(direct).toEqual([
      { id: "github", loggedIn: true },
      { id: "local", loggedIn: false },
    ]);
  });

  test("normalizeLogoutAccounts handles wrapped objects, direct arrays, and field aliases", () => {
    expect(normalizeLogoutAccounts(undefined)).toEqual([]);
    expect(normalizeLogoutAccounts({})).toEqual([]);

    const wrapped = normalizeLogoutAccounts({
      provider: "openai",
      accounts: [
        {
          credentialId: 1,
          label: "alice@example.com",
          detail: "expires tomorrow",
          type: "oauth",
          active: true,
        },
        {
          id: "0",
          email: "zero@example.com",
          authType: "api_key",
          isActive: false,
        },
        { label: "missing-id" },
      ],
    });
    expect(wrapped).toEqual([
      {
        credentialId: 1,
        provider: "openai",
        label: "alice@example.com",
        detail: "expires tomorrow",
        type: "oauth",
        active: true,
      },
      {
        credentialId: 0,
        provider: "openai",
        label: "zero@example.com",
        type: "api_key",
        active: false,
      },
    ]);

    const direct = normalizeLogoutAccounts([
      {
        credentialId: 42,
        providerId: "anthropic",
        username: "work",
        source: "stored",
        kind: "token",
        current: true,
      },
    ]);
    expect(direct).toEqual([
      {
        credentialId: 42,
        provider: "anthropic",
        label: "work",
        detail: "stored",
        type: "token",
        active: true,
      },
    ]);
  });

  test("formatLogoutAccountDisplay formats active, typed, detailed, and unlabeled accounts", () => {
    const fullPlain = formatLogoutAccountDisplay(
      {
        credentialId: 3,
        provider: "openai",
        label: "alice@example.com",
        type: "oauth",
        detail: "org-123",
        active: true,
      },
      false,
    );
    expect(fullPlain).toBe("* alice@example.com (#3) [oauth] — org-123 (active)");

    const fullColor = formatLogoutAccountDisplay(
      {
        credentialId: 3,
        provider: "openai",
        label: "alice@example.com",
        type: "oauth",
        detail: "org-123",
        active: true,
      },
      true,
    );
    expect(fullColor).toContain("\x1b[");
    expect(fullColor).toContain("alice@example.com");
    expect(fullColor).toContain("(#3)");
    expect(fullColor).toContain("[oauth]");
    expect(fullColor).toContain("org-123");
    expect(fullColor).toContain("(active)");

    const fallbackLabel = formatLogoutAccountDisplay(
      {
        credentialId: 9,
        provider: "anthropic",
        label: "",
      },
      false,
    );
    expect(fallbackLabel).toBe("#9");
  });

  test(":tools parsers and formatters merge dumpTools, mounted commands, and inactive tools like omp TUI /tools", () => {
    const slashOut = "* read\n* bash\n- ast_edit\n- goal\n~ ast_edit\n~ lsp\n";
    expect(parseToolsCommandOutput(slashOut)).toEqual({
      active: ["read", "bash"],
      inactive: ["ast_edit", "goal"],
      commands: ["ast_edit", "lsp"],
    });

    const sysPrompt = [
      "Intro\n# Tool Commands\n## More commands\n- `ast_edit` — Perform AST-aware code edits\n- `lsp` — Query LSP diagnostics\n# Next Section\n- `ignored` — not a tool command",
    ];
    const cmdDocs = parseMountedCommandDocs(sysPrompt);
    expect(cmdDocs.get("ast_edit")).toBe("Perform AST-aware code edits");
    expect(cmdDocs.get("lsp")).toBe("Query LSP diagnostics");
    expect(cmdDocs.has("ignored")).toBe(false);

    const params = extractToolParameters({
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string", description: "Command to execute" },
        mode: { enum: ["fast", "safe"], description: "Execution mode" },
        tags: { type: "array", items: { type: "string" } },
      },
    });
    expect(params).toEqual([
      { name: "command", type: "string", required: true, description: "Command to execute" },
      { name: "mode", type: "enum", required: false, description: "Execution mode", enumValues: ["fast", "safe"] },
      { name: "tags", type: "string[]", required: false },
    ]);

    const merged = mergeToolDetails(
      {
        dumpTools: [
          {
            name: "read",
            description: "Read files or URLs.\n\nSupports line ranges.",
            parameters: {
              type: "object",
              required: ["path"],
              properties: { path: { type: "string", description: "File path" } },
            },
          },
          {
            name: "bash",
            description: "Run shell commands.",
            parameters: {
              type: "object",
              required: ["command"],
              properties: { command: { type: "string" } },
            },
          },
        ],
        systemPrompt: sysPrompt,
      },
      slashOut,
    );

    // ast_edit appears once as 'command' (not duplicated as inactive)
    expect(merged.map((t) => `${t.status}:${t.name}`)).toEqual([
      "active:read",
      "active:bash",
      "command:ast_edit",
      "command:lsp",
      "inactive:goal",
    ]);
    expect(merged[2]?.summary).toContain("Perform AST-aware code edits");

    const table = formatToolsTable(merged, false);
    expect(table).toContain("Available Tools (2 active · 2 commands · 1 inactive)");
    expect(table).toContain("* read");
    expect(table).toContain("~ ast_edit");
    expect(table).toContain("- goal");

    const detail = formatToolDetail(merged[0]!, false);
    expect(detail).toContain("read [active]");
    expect(detail).toContain("Parameters");
    expect(detail).toContain("path (string, required)");
    expect(detail).toContain("File path");
  });

  test(":login provider sorting, row formatting, and preview rendering", () => {
    const providers = normalizeLoginProviders({
      providers: [
        { id: "anthropic", name: "Anthropic (Claude Pro/Max)", available: true, authenticated: false },
        { id: "broken", name: "Broken", available: false, authenticated: false },
        { id: "openrouter", name: "OpenRouter", available: true, authenticated: true },
        { id: "openai-codex", name: "ChatGPT Plus/Pro", available: true, authenticated: false },
      ],
    });
    const sorted = sortLoginProviders(providers);
    expect(sorted.map((p) => p.id)).toEqual(["openrouter", "anthropic", "openai-codex", "broken"]);

    const authedRow = formatLoginProviderRow(sorted[0]!, 14, false);
    expect(authedRow).toContain("*  openrouter");
    expect(authedRow).toContain("[logged in]");

    const unavailRow = formatLoginProviderRow(sorted[3]!, 14, false);
    expect(unavailRow).toContain("x  broken");
    expect(unavailRow).toContain("[unavailable]");

    const preview = formatLoginProviderPreview(sorted[0]!, false);
    expect(preview).toContain("OpenRouter");
    expect(preview).toContain("omp login openrouter");
    expect(preview).toContain("Ctrl-X: log out");
  });

  test(":tree and :branch helpers collapse bookkeeping nodes, resolve active leaf, draw branches, and enrich branch messages", () => {
    const rawTree = {
      leafId: "exit1",
      tree: [
        {
          entry: { type: "message", id: "u1", parentId: null, timestamp: "2026-11-29T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "first prompt" }] } },
          children: [
            {
              entry: { type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-29T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "first reply" }] } },
              label: "checkpoint",
              children: [
                {
                  entry: { type: "message", id: "u2a", parentId: "a1", message: { role: "user", content: [{ type: "text", text: "branch A" }] } },
                  children: [
                    { entry: { type: "message", id: "a2a", parentId: "u2a", message: { role: "assistant", content: [{ type: "text", text: "reply A" }] } }, children: [] },
                  ],
                },
                {
                  entry: { type: "message", id: "u2b", parentId: "a1", message: { role: "user", content: [{ type: "text", text: "branch B" }] } },
                  children: [
                    {
                      entry: { type: "custom", customType: "session_exit", id: "exit1", parentId: "u2b" },
                      children: [],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const { roots, leafId } = normalizeSessionTree(rawTree);
    const rows = flattenSessionTree(roots, leafId);
    // session_exit is collapsed, so active leaf resolves to its nearest visible ancestor u2b
    expect(rows.map((r) => r.id)).toEqual(["u1", "a1", "u2a", "a2a", "u2b"]);
    expect(rows.find((r) => r.id === "u2b")?.isActive).toBe(true);
    expect(rows.find((r) => r.id === "a1")?.onActivePath).toBe(true);
    expect(rows.find((r) => r.id === "a1")?.label).toBe("checkpoint");
    expect(rows.find((r) => r.id === "u2a")?.onActivePath).toBe(false);
    expect(rows.find((r) => r.id === "u2a")?.treePrefix).toBe("├─");
    expect(rows.find((r) => r.id === "u2b")?.treePrefix).toBe("└─");

    const allRows = flattenSessionTree(roots, leafId, { all: true });
    expect(allRows.map((r) => r.id)).toContain("exit1");

    const a1Row = formatTreeRow(rows[1]!, false);
    expect(a1Row).toContain("[asst]");
    expect(a1Row).toContain("#checkpoint");
    expect(formatTreePreview(rows[4]!, false)).toContain("active leaf");

    const branchItems = normalizeBranchMessages(
      { messages: [{ entryId: "u1", text: "first prompt" }, { entryId: "u2b", text: "branch B" }] },
      rows,
    );
    expect(branchItems).toHaveLength(2);
    expect(branchItems[0]?.replyPreview).toBe("first reply");
    expect(formatBranchMessageRow(branchItems[0]!, false)).toContain("#1");
    expect(formatBranchMessagePreview(branchItems[0]!, false)).toContain("first reply");
  });

  test("formatTreePreview and formatBranchMessagePreview wrap user and assistant text to preview width", () => {
    const longPrompt = Array.from({ length: 20 }, (_, i) => `promptword${i}`).join(" ");
    const longReply = Array.from({ length: 20 }, (_, i) => `replyword${i}`).join(" ");
    const preview = formatBranchMessagePreview(
      { entryId: "u12345678", text: longPrompt, index: 1, replyPreview: longReply },
      false,
      42,
    );
    expect(preview).toContain("promptword19");
    expect(preview).toContain("replyword19");
    for (const line of preview.trimEnd().split("\n")) {
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(42);
    }
  });

  test("getActiveBranchUserTurns and parseRedoArgs handle active branch, reset boundaries, and counts", () => {
    expect(parseRedoArgs([])).toEqual({ steps: 1, noPrefill: false });
    expect(parseRedoArgs(["2", "--no-prefill"])).toEqual({ steps: 2, noPrefill: true });
    expect(parseRedoArgs(["0"]).error).toBeDefined();
    expect(parseRedoArgs(["--bogus"]).error).toBeDefined();

    const rawTree = {
      leafId: "exit2",
      tree: [
        {
          entry: {
            type: "message",
            id: "u_old",
            parentId: null,
            message: { role: "user", content: [{ type: "text", text: "pre clear" }] },
          },
          children: [
            {
              entry: { type: "reset_boundary", id: "clr1", parentId: "u_old" },
              children: [
                {
                  entry: {
                    type: "message",
                    id: "u1",
                    parentId: "clr1",
                    message: { role: "user", content: [{ type: "text", text: "turn one" }] },
                  },
                  children: [
                    {
                      entry: {
                        type: "message",
                        id: "a1",
                        parentId: "u1",
                        message: { role: "assistant", content: [{ type: "text", text: "reply one" }] },
                      },
                      children: [
                        {
                          entry: {
                            type: "message",
                            id: "u2_sibling",
                            parentId: "a1",
                            message: { role: "user", content: [{ type: "text", text: "sibling turn" }] },
                          },
                          children: [],
                        },
                        {
                          entry: {
                            type: "message",
                            id: "u2",
                            parentId: "a1",
                            message: { role: "user", content: [{ type: "text", text: "turn two" }] },
                          },
                          children: [
                            {
                              entry: {
                                type: "custom",
                                customType: "session_exit",
                                id: "exit2",
                                parentId: "u2",
                              },
                              children: [],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const turns = getActiveBranchUserTurns(rawTree);
    expect(turns).toEqual([
      { entryId: "u1", text: "turn one", index: 1 },
      { entryId: "u2", text: "turn two", index: 2 },
    ]);
  });
});
