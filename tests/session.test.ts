import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadModelPresets } from "../src/model-presets.ts";
import {
  deleteSessionFiles,
  deriveTerminalBreadcrumbIds,
  extractSessionIdFromFile,
  findSessionFile,
  formatRelativeTime,
  listSessions,
  readConfigDefaultModel,
  readConfigDefaultModelFromFile,
  readConfigModelRole,
  normalizeParentSessionId,
  readConfigModelRoleFromFile,
  readSessionModel,
  readTerminalBreadcrumb,
  reconcileTuiExitState,
  renderSessionPreview,
  readSessionHeader,
  readSessionSummary,
  resolveConfigPath,
  updateConfigDefaultModel,
} from "../src/session.ts";
import {
  cmdSessionsPick,
  executeSessionDeleteBatch,
  formatDeleteConfirmQuestion,
  formatDeleteStatusBanner,
  parseFzfSelectedFiles,
  parseSessionsPickOutput,
  type DeleteCandidate,
} from "../src/cli.ts";
import { buildRunnerOmpCmd, parseArgs as parseRunnerArgs } from "../src/runner.ts";
describe("session helpers", () => {
  test("resolves selected presets over inherited config roles", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-presets-"));
    try {
      const agentDir = join(dir, "agent");
      const cwd = join(dir, "repo");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(join(cwd, ".omp"), { recursive: true });
      writeFileSync(join(agentDir, "config.yml"), [
        "modelRoles:",
        "  default: global/default",
        "  plan: global/plan",
        "defaultThinkingLevel: low",
        "modelPresets:",
        "  work:",
        "    modelRoles:",
        "      default: preset/default",
        "      plan: null",
        "    defaultThinkingLevel: high",
        "  other:",
        "    modelRoles:",
        "      smol: preset/smol",
      ].join("\n") + "\n");
      writeFileSync(join(cwd, ".omp", "config.yml"), [
        "modelRoles:",
        "  default: project/default",
        "  smol: project/smol",
        "modelPreset: work",
      ].join("\n") + "\n");

      const loaded = loadModelPresets(cwd, agentDir);
      expect(loaded.currentRoles).toEqual({ default: "preset/default", smol: "project/smol" });
      expect(loaded.currentThinking).toBe("high");
      expect(readConfigModelRole("default", cwd, agentDir)).toBe("preset/default");
      expect(readConfigModelRole("plan", cwd, agentDir)).toBeNull();
      expect(loaded.selectedPreset).toBe("work");
      expect(loaded.presets.find((preset) => preset.name === "work")).toEqual({
        name: "work",
        scope: "global",
        modelRoles: { default: "preset/default", plan: null },
        defaultThinkingLevel: "high",
        active: true,
      });

      writeFileSync(join(cwd, ".omp", "config.yml"), "modelPreset: null\n");
      const cleared = loadModelPresets(cwd, agentDir);
      expect(cleared.currentRoles).toEqual({ default: "global/default", plan: "global/plan" });
      expect(cleared.currentThinking).toBe("low");
      expect(readConfigModelRole("default", cwd, agentDir)).toBe("global/default");
      expect(cleared.selectedPreset).toBeUndefined();
      expect(cleared.presets.some((preset) => preset.active)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
          JSON.stringify({ type: "title", title: "Initial title" }),
          JSON.stringify({ type: "title_change", title: "Fix auth bug" }),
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

  test("deletes session jsonl, sibling artifact dir, lockfile, and starship cache while honoring lease check", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-delete-test-"));
    try {
      const sessDir = join(dir, "sessions", "-workspace");
      mkdirSync(sessDir, { recursive: true });
      const stem = "2026-11-28T01-00-00-000Z_ddd44444-1111";
      const jsonl = join(sessDir, `${stem}.jsonl`);
      const artifactsDir = join(sessDir, stem);
      const lockFile = join(sessDir, `.${stem}.jsonl.lock.os`);
      const cacheDir = join(dir, "cache");
      const cacheFile = join(cacheDir, `${stem}.jsonl.cache`);

      writeFileSync(
        jsonl,
        JSON.stringify({ type: "session", version: 3, id: "ddd44444-1111", cwd: "/proj" }) + "\n",
      );
      mkdirSync(join(artifactsDir, "btw-history"), { recursive: true });
      writeFileSync(join(artifactsDir, "btw-history", "entry.json"), "{}");
      writeFileSync(lockFile, "");
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(cacheFile, "sig\nmodel\n\n0\n0\n");

      // Held lease refuses deletion without force
      const heldRes = deleteSessionFiles(jsonl, {
        leaseChecker: () => "held",
        cacheDir,
      });
      expect(heldRes.deleted).toBe(false);
      expect(heldRes.reason).toBe("held");
      expect(existsSync(jsonl)).toBe(true);
      expect(existsSync(artifactsDir)).toBe(true);

      // Free lease deletes jsonl, artifacts, lockfile, and starship cache
      const okRes = deleteSessionFiles(jsonl, {
        leaseChecker: () => "free",
        cacheDir,
      });
      expect(okRes.deleted).toBe(true);
      expect(okRes.id).toBe("ddd44444-1111");
      expect(existsSync(jsonl)).toBe(false);
      expect(existsSync(artifactsDir)).toBe(false);
      expect(existsSync(lockFile)).toBe(false);
      expect(existsSync(cacheFile)).toBe(false);

      // Second call reports not_found cleanly
      const missingRes = deleteSessionFiles(jsonl, { leaseChecker: () => "free", cacheDir });
      expect(missingRes.deleted).toBe(false);
      expect(missingRes.reason).toBe("not_found");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cli session-delete handles active delete, non-active delete, stale clear, and non-TTY guard", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-cli-del-"));
    const cliPath = resolve(import.meta.dir, "..", "src", "cli.ts");
    try {
      const sessDir = join(dir, "sessions", "-workspace");
      mkdirSync(sessDir, { recursive: true });
      const f1 = join(sessDir, "2026-11-28T01-00-00-000Z_eee55555-0001.jsonl");
      const f2 = join(sessDir, "2026-11-28T01-05-00-000Z_fff66666-0002.jsonl");
      writeFileSync(
        f1,
        [
          JSON.stringify({ type: "title", title: "Active task" }),
          JSON.stringify({ type: "session", version: 3, id: "eee55555-0001", cwd: "/proj" }),
        ].join("\n") + "\n",
      );
      writeFileSync(
        f2,
        [
          JSON.stringify({ type: "title", title: "Other task" }),
          JSON.stringify({ type: "session", version: 3, id: "fff66666-0002", cwd: "/proj" }),
        ].join("\n") + "\n",
      );
      const stateFile = join(dir, "state.sh");
      const env = { ...process.env, PI_CODING_AGENT_DIR: dir, TMPDIR: dir };

      // 1. Non-TTY without --force refuses
      const refused = spawnSync(
        "bun",
        [cliPath, "session-delete", "--active", "eee55555-0001", "--active-file", f1, "--state-file", stateFile],
        { env, encoding: "utf8" },
      );
      expect(refused.status).toBe(1);
      expect(existsSync(f1)).toBe(true);

      // 2. Delete non-active session by ID prefix with --force
      const delOther = spawnSync(
        "bun",
        [
          cliPath,
          "session-delete",
          "--active",
          "eee55555-0001",
          "--active-file",
          f1,
          "--state-file",
          stateFile,
          "--force",
          "--",
          "fff66666",
        ],
        { env, encoding: "utf8" },
      );
      expect(delOther.status).toBe(0);
      expect(existsSync(f2)).toBe(false);
      expect(existsSync(f1)).toBe(true);
      expect(readFileSync(stateFile, "utf8")).toContain("OMP_ZSH_ACTION='deleted'");

      // 3. Delete active session with --force -> deleted_active
      const delActive = spawnSync(
        "bun",
        [
          cliPath,
          "session-delete",
          "--active",
          "eee55555-0001",
          "--active-file",
          f1,
          "--state-file",
          stateFile,
          "--force",
        ],
        { env, encoding: "utf8" },
      );
      expect(delActive.status).toBe(0);
      expect(existsSync(f1)).toBe(false);
      expect(readFileSync(stateFile, "utf8")).toContain("OMP_ZSH_ACTION='deleted_active'");

      // 4. Stale active session already missing on disk -> cleared
      const delStale = spawnSync(
        "bun",
        [
          cliPath,
          "session-delete",
          "--active",
          "eee55555-0001",
          "--active-file",
          f1,
          "--state-file",
          stateFile,
        ],
        { env, encoding: "utf8" },
      );
      expect(delStale.status).toBe(0);
      expect(readFileSync(stateFile, "utf8")).toContain("OMP_ZSH_ACTION='cleared'");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("derives terminal breadcrumb IDs and parses terminal breadcrumb files", () => {
    expect(
      deriveTerminalBreadcrumbIds(
        { WT_SESSION: "39ca3471-c71f", TMUX_PANE: "%3" },
        "/dev/pts/0",
      ),
    ).toEqual(["pts-0", "tmux--3", "tmux-3", "wt-39ca3471-c71f"]);

    expect(
      deriveTerminalBreadcrumbIds({ ZELLIJ_SESSION_NAME: "work", ZELLIJ_PANE_ID: "7" }),
    ).toEqual(["zellij-work-7"]);

    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-bc-test-"));
    try {
      const bc = join(dir, "pts-0");
      writeFileSync(bc, "/workspace\n/tmp/sessions/s1.jsonl\ncwdstat 1 2\n");
      expect(readTerminalBreadcrumb(bc)).toEqual({
        cwd: "/workspace",
        sessionFile: "/tmp/sessions/s1.jsonl",
        fresh: false,
      });

      writeFileSync(bc, "/workspace\n/tmp/sessions/s2.jsonl\nfresh\n");
      expect(readTerminalBreadcrumb(bc)).toEqual({
        cwd: "/workspace",
        sessionFile: "/tmp/sessions/s2.jsonl",
        fresh: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reconcileTuiExitState persists model switches across persisted, unpersisted, and fallback TUI exits", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-tui-sync-test-"));
    try {
      const agentDir = join(dir, "agent");
      const sessDir = join(agentDir, "sessions", "-proj");
      mkdirSync(sessDir, { recursive: true });
      writeFileSync(
        join(agentDir, "config.yml"),
        "modelRoles:\n  default: aigo-gemini/gemini-4-neon\n",
      );
      const s1 = join(sessDir, "2026-11-28T01-00-00-000Z_1111aaaa-0001.jsonl");
      writeFileSync(
        s1,
        [
          JSON.stringify({ type: "session", id: "1111aaaa-0001", cwd: "/proj" }),
          JSON.stringify({ type: "model_change", model: "openai/gpt-5.2" }),
          JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
        ].join("\n") + "\n",
      );

      // 1. Existing session persisted model switch (breadcrumb unchanged)
      const r1 = reconcileTuiExitState({
        exitState: {
          sessionId: "1111aaaa-0001",
          sessionFile: s1,
          model: "openai/gpt-5.2",
          thinking: "high",
          modelSpec: "openai/gpt-5.2:high",
          startModel: "anthropic/claude-sonnet-4-5",
          startThinking: "high",
          startModelSpec: "anthropic/claude-sonnet-4-5:high",
          startCaptured: true,
          modelChanged: true,
        },
        activeSessionId: "1111aaaa-0001",
        activeSessionFile: s1,
        beforeOverride: "anthropic/claude-sonnet-4-5",
        wasTui: true,
        cwd: dir,
        agentDir,
      });
      expect(r1.action).toBe("inherit_same");
      expect(r1.model).toBe("openai/gpt-5.2:high");
      expect(r1.setOverride).toBe(true);
      expect(r1.nextOverride).toBe("");

      // 2. Existing session where live exit model wasn't journaled -> keep via override
      const r2 = reconcileTuiExitState({
        exitState: {
          sessionId: "1111aaaa-0001",
          sessionFile: s1,
          model: "anthropic/claude-opus-4-6",
          thinking: "xhigh",
          modelSpec: "anthropic/claude-opus-4-6:xhigh",
          startModel: "openai/gpt-5.2",
          startThinking: "high",
          startModelSpec: "openai/gpt-5.2:high",
          startCaptured: true,
          modelChanged: true,
        },
        activeSessionId: "1111aaaa-0001",
        activeSessionFile: s1,
        beforeOverride: "",
        wasTui: true,
        cwd: dir,
        agentDir,
      });
      expect(r2.action).toBe("inherit_same");
      expect(r2.model).toBe("anthropic/claude-opus-4-6:xhigh");
      expect(r2.setOverride).toBe(true);
      expect(r2.nextOverride).toBe("anthropic/claude-opus-4-6:xhigh");

      // 3. Brand-new lazy TUI session (no file on disk): model switched -> shell override persisted
      const r3 = reconcileTuiExitState({
        exitState: {
          sessionId: "2222bbbb-0002",
          sessionFile: join(sessDir, "does-not-exist.jsonl"),
          model: "openai/gpt-5.2",
          thinking: "medium",
          modelSpec: "openai/gpt-5.2:medium",
          startModel: "aigo-gemini/gemini-4-neon",
          startThinking: "high",
          startModelSpec: "aigo-gemini/gemini-4-neon:high",
          startCaptured: true,
          modelChanged: true,
        },
        activeSessionId: "",
        activeSessionFile: "",
        beforeOverride: "",
        wasTui: true,
        cwd: dir,
        agentDir,
      });
      expect(r3.action).toBe("model_only");
      expect(r3.setOverride).toBe(true);
      expect(r3.nextOverride).toBe("openai/gpt-5.2:medium");

      // 4. Brand-new lazy TUI session with NO model change -> noop (do not set bogus override)
      const r4 = reconcileTuiExitState({
        exitState: {
          sessionId: "2222bbbb-0002",
          sessionFile: join(sessDir, "does-not-exist.jsonl"),
          model: "aigo-gemini/gemini-4-neon",
          thinking: "high",
          modelSpec: "aigo-gemini/gemini-4-neon:high",
          startModel: "aigo-gemini/gemini-4-neon",
          startThinking: "high",
          startModelSpec: "aigo-gemini/gemini-4-neon:high",
          startCaptured: true,
          modelChanged: false,
        },
        activeSessionId: "",
        activeSessionFile: "",
        beforeOverride: "",
        wasTui: true,
        cwd: dir,
        agentDir,
      });
      expect(r4.action).toBe("noop");

      // 5. Fallback without exitState and without breadcrumb change still refreshes active file
      const r5 = reconcileTuiExitState({
        exitState: null,
        activeSessionId: "1111aaaa-0001",
        activeSessionFile: s1,
        beforeOverride: "anthropic/claude-sonnet-4-5",
        wasTui: false,
        cwd: dir,
        agentDir,
      });
      expect(r5.action).toBe("inherit_same");
      expect(r5.model).toBe("openai/gpt-5.2:high");
      expect(r5.setOverride).toBe(true);
      expect(r5.nextOverride).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("updateConfigDefaultModel creates, updates, preserves sibling roles/comments, and resets project defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-cfg-update-"));
    try {
      const agentDir = join(dir, "agent");
      const projectDir = join(dir, "repo");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(projectDir, { recursive: true });

      // 1. Update existing global config preserving comments and sibling modelRoles
      const globalPath = resolveConfigPath("global", projectDir, agentDir);
      writeFileSync(
        globalPath,
        [
          "# User config",
          "setupVersion: 3",
          "modelRoles:",
          "  default: aigo-gemini/gemini-4-neon",
          "  smol: lux-codex/gpt-6.1-sol:high",
          "update:",
          "  auto: false",
          "",
        ].join("\n"),
      );
      const r1 = updateConfigDefaultModel(globalPath, "anthropic/claude-sonnet-4-5:high");
      expect(r1.changed).toBe(true);
      expect(r1.previous).toBe("aigo-gemini/gemini-4-neon");
      const globalText = readFileSync(globalPath, "utf8");
      expect(globalText).toContain("# User config");
      expect(globalText).toContain("  default: anthropic/claude-sonnet-4-5:high");
      expect(globalText).toContain("  smol: lux-codex/gpt-6.1-sol:high");
      expect(globalText).toContain("auto: false");
      expect(readConfigDefaultModel(projectDir, agentDir)).toBe("anthropic/claude-sonnet-4-5:high");

      // 2. Create new project .omp/config.yml -> overrides global
      const projectPath = resolveConfigPath("project", projectDir, agentDir);
      const r2 = updateConfigDefaultModel(projectPath, "openai/gpt-5.2:medium");
      expect(r2.changed).toBe(true);
      expect(readConfigDefaultModelFromFile(projectPath)).toBe("openai/gpt-5.2:medium");
      expect(readConfigDefaultModel(projectDir, agentDir)).toBe("openai/gpt-5.2:medium");

      // 3. Reset project default -> removes empty modelRoles block and falls back to global
      const r3 = updateConfigDefaultModel(projectPath, null);
      expect(r3.changed).toBe(true);
      expect(readConfigDefaultModelFromFile(projectPath)).toBeNull();
      expect(readConfigDefaultModel(projectDir, agentDir)).toBe("anthropic/claude-sonnet-4-5:high");

      // 4. Inline empty `modelRoles: {}` expands cleanly
      const emptyRolesFile = join(dir, "empty-roles.yml");
      writeFileSync(emptyRolesFile, "setupVersion: 3\nmodelRoles: {}\n");
      updateConfigDefaultModel(emptyRolesFile, "google/gemini-2.5-pro");
      expect(readConfigDefaultModelFromFile(emptyRolesFile)).toBe("google/gemini-2.5-pro");
      expect(readFileSync(emptyRolesFile, "utf8")).toContain("modelRoles:\n  default: google/gemini-2.5-pro\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses multi-select fzf output and formats delete count confirmations and banners", () => {
    expect(parseFzfSelectedFiles(["/tmp/a.jsonl\tfoo", "/tmp/b.jsonl\tbar", "/tmp/a.jsonl\tdup", ""])).toEqual([
      "/tmp/a.jsonl",
      "/tmp/b.jsonl",
    ]);

    expect(parseSessionsPickOutput("auth\nctrl-d\n/tmp/a.jsonl\tA\n/tmp/b.jsonl\tB\n")).toEqual({
      query: "auth",
      key: "ctrl-d",
      files: ["/tmp/a.jsonl", "/tmp/b.jsonl"],
    });

    expect(parseSessionsPickOutput("\nctrl-n\n")).toEqual({
      query: "",
      key: "ctrl-n",
      files: [],
    });

    const mk = (id: string, isActive: boolean): DeleteCandidate => ({
      file: `/tmp/${id}.jsonl`,
      summary: null,
      id,
      shortId: id.slice(0, 8),
      title: "task",
      isActive,
    });

    expect(formatDeleteConfirmQuestion([mk("aaa11111-0001", false)])).toBe("Delete 1 session (aaa11111)? [y/N] ");
    expect(formatDeleteConfirmQuestion([mk("aaa11111-0001", true)])).toBe("Delete 1 ACTIVE session (aaa11111)? [y/N] ");
    expect(formatDeleteConfirmQuestion([mk("aaa11111-0001", false), mk("bbb22222-0002", false)])).toBe(
      "Delete 2 sessions? [y/N] ",
    );
    expect(
      formatDeleteConfirmQuestion([mk("aaa11111-0001", true), mk("bbb22222-0002", false), mk("ccc33333-0003", false)]),
    ).toBe("Delete 3 sessions (including ACTIVE session)? [y/N] ");

    expect(
      formatDeleteStatusBanner({
        exitCode: 0,
        cancelled: false,
        deletedCount: 3,
        deletedActive: true,
        lastDeletedId: "ccc33333",
        lastDeletedTitle: "t",
        heldCount: 1,
        failedCount: 0,
      }),
    ).toBe("Deleted 3 sessions (active session cleared, 1 held skipped)");
    expect(
      formatDeleteStatusBanner({
        exitCode: 0,
        cancelled: true,
        deletedCount: 0,
        deletedActive: false,
        lastDeletedId: "",
        lastDeletedTitle: "",
        heldCount: 0,
        failedCount: 0,
      }),
    ).toBe("Deletion cancelled");
  });

  test("executeSessionDeleteBatch skips held sessions, confirms exact deletable count, and handles cancel", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-batch-del-"));
    try {
      const sessDir = join(dir, "sessions", "-workspace");
      mkdirSync(sessDir, { recursive: true });
      const f1 = join(sessDir, "2026-11-28T01-00-00-000Z_aaa11111-0001.jsonl");
      const f2 = join(sessDir, "2026-11-28T01-05-00-000Z_bbb22222-0002.jsonl");
      const f3 = join(sessDir, "2026-11-28T01-10-00-000Z_ccc33333-0003.jsonl");
      for (const [file, id, title] of [
        [f1, "aaa11111-0001", "One"],
        [f2, "bbb22222-0002", "Two (held)"],
        [f3, "ccc33333-0003", "Three"],
      ] as const) {
        writeFileSync(
          file,
          [JSON.stringify({ type: "title", title }), JSON.stringify({ type: "session", version: 3, id, cwd: "/proj" })].join(
            "\n",
          ) + "\n",
        );
      }

      const stateFile = join(dir, "state.sh");
      const cacheDir = join(dir, "cache");
      const checkLeases = (ids: string[]) =>
        new Map(ids.map((id) => [id, id === "bbb22222-0002" ? ("held" as const) : ("free" as const)]));

      // Cancel preserves all files
      let seenPrompt = "";
      const cancelled = executeSessionDeleteBatch([f1, f2, f3], {
        active: "",
        activeFile: "",
        stateFile,
        force: false,
        yes: false,
        isTTY: true,
        checkLeases,
        cacheDir,
        confirmDelete: (targets, held) => {
          seenPrompt = formatDeleteConfirmQuestion(targets);
          expect(targets.map((t) => t.id)).toEqual(["aaa11111-0001", "ccc33333-0003"]);
          expect(held.map((t) => t.id)).toEqual(["bbb22222-0002"]);
          return false;
        },
      });
      expect(seenPrompt).toBe("Delete 2 sessions? [y/N] ");
      expect(cancelled.cancelled).toBe(true);
      expect(cancelled.deletedCount).toBe(0);
      expect(existsSync(f1)).toBe(true);
      expect(existsSync(f2)).toBe(true);
      expect(existsSync(f3)).toBe(true);

      // Confirm deletes the 2 free sessions and skips the held one
      const confirmed = executeSessionDeleteBatch([f1, f2, f3], {
        active: "aaa11111-0001",
        activeFile: f1,
        stateFile,
        force: false,
        yes: false,
        isTTY: true,
        checkLeases,
        cacheDir,
        confirmDelete: (targets) => {
          seenPrompt = formatDeleteConfirmQuestion(targets);
          return true;
        },
      });
      expect(seenPrompt).toBe("Delete 2 sessions (including ACTIVE session)? [y/N] ");
      expect(confirmed.exitCode).toBe(0);
      expect(confirmed.deletedCount).toBe(2);
      expect(confirmed.deletedActive).toBe(true);
      expect(confirmed.heldCount).toBe(1);
      expect(existsSync(f1)).toBe(false);
      expect(existsSync(f2)).toBe(true);
      expect(existsSync(f3)).toBe(false);
      const stateText = readFileSync(stateFile, "utf8");
      expect(stateText).toContain("OMP_ZSH_ACTION='deleted_active'");
      expect(stateText).toContain("OMP_ZSH_DELETED_COUNT='2'");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cmdSessionsPick reopens after batch delete with updated list, query, header, and flushes active delete on Esc", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-pick-loop-"));
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
      process.env.PI_CODING_AGENT_DIR = dir;
      const sessDir = join(dir, "sessions", "-workspace");
      mkdirSync(sessDir, { recursive: true });
      const f1 = join(sessDir, "2026-11-28T01-00-00-000Z_aaa11111-0001.jsonl");
      const f2 = join(sessDir, "2026-11-28T01-05-00-000Z_bbb22222-0002.jsonl");
      const f3 = join(sessDir, "2026-11-28T01-10-00-000Z_ccc33333-0003.jsonl");
      for (const [file, id, title] of [
        [f1, "aaa11111-0001", "Alpha"],
        [f2, "bbb22222-0002", "Beta"],
        [f3, "ccc33333-0003", "Gamma"],
      ] as const) {
        writeFileSync(
          file,
          [JSON.stringify({ type: "title", title }), JSON.stringify({ type: "session", version: 3, id, cwd: "/proj" })].join(
            "\n",
          ) + "\n",
        );
      }

      const stateFile = join(dir, "state.sh");
      const cacheDir = join(dir, "cache");
      const calls: Array<{ lines: string[]; args: string[] }> = [];
      const confirmedQuestions: string[] = [];

      const rc = cmdSessionsPick(
        ["--active", "aaa11111-0001", "--active-file", f1, "--state-file", stateFile],
        {
          hasFzf: () => true,
          isTTY: true,
          cacheDir,
          checkLeases: (ids) => new Map(ids.map((id) => [id, "free" as const])),
          confirmDelete: (targets) => {
            confirmedQuestions.push(formatDeleteConfirmQuestion(targets));
            return true;
          },
          runFzf: (lines, args) => {
            calls.push({ lines, args });
            if (calls.length === 1) {
              // Mark active f1 + f2 and press Ctrl-D with query "myq"
              return { code: 0, stdout: `myq\nctrl-d\n${f1}\tAlpha\n${f2}\tBeta\n`, stderr: "" };
            }
            // Reopened picker: user presses Esc
            return { code: 130, stdout: "", stderr: "" };
          },
        },
      );

      expect(rc).toBe(0);
      expect(calls.length).toBe(2);
      expect(calls[0].args).toContain("--multi");
      expect(calls[0].args).toContain("--print-query");
      expect(calls[0].lines.length).toBe(3);
      expect(confirmedQuestions).toEqual(["Delete 2 sessions (including ACTIVE session)? [y/N] "]);

      // Second call reopened with only f3 remaining, preserved query, and status banner
      expect(calls[1].lines.length).toBe(1);
      expect(calls[1].lines[0]).toContain(f3);
      const qIdx = calls[1].args.indexOf("--query");
      expect(qIdx).toBeGreaterThan(-1);
      expect(calls[1].args[qIdx + 1]).toBe("myq");
      const headerArg = calls[1].args.find((a) => a.startsWith("--header=")) ?? "";
      expect(headerArg).toContain("Deleted 2 sessions (active session cleared)");

      // Files deleted on disk and Esc flushed deleted_active + count to stateFile
      expect(existsSync(f1)).toBe(false);
      expect(existsSync(f2)).toBe(false);
      expect(existsSync(f3)).toBe(true);
      const stateText = readFileSync(stateFile, "utf8");
      expect(stateText).toContain("OMP_ZSH_ACTION='deleted_active'");
      expect(stateText).toContain("OMP_ZSH_DELETED_COUNT='2'");

      // Deleting the final remaining session exits cleanly without reopening an empty picker
      const stateFile2 = join(dir, "state2.sh");
      let calls2 = 0;
      const rc2 = cmdSessionsPick(["--state-file", stateFile2], {
        hasFzf: () => true,
        isTTY: true,
        cacheDir,
        checkLeases: (ids) => new Map(ids.map((id) => [id, "free" as const])),
        confirmDelete: () => true,
        runFzf: () => {
          calls2++;
          return { code: 0, stdout: `\nctrl-d\n${f3}\tGamma\n`, stderr: "" };
        },
      });
      expect(rc2).toBe(0);
      expect(calls2).toBe(1);
      expect(existsSync(f3)).toBe(false);
      const stateText2 = readFileSync(stateFile2, "utf8");
      expect(stateText2).toContain("OMP_ZSH_ACTION='deleted'");
      expect(stateText2).toContain("OMP_ZSH_DELETED_COUNT='1'");
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readConfigModelRole reads plan/smol/default roles with project-over-global precedence", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-roles-"));
    try {
      const agentDir = join(dir, "agent");
      const projectDir = join(dir, "project");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(join(projectDir, ".omp"), { recursive: true });

      writeFileSync(
        join(agentDir, "config.yml"),
        "modelRoles:\n  default: openai/gpt-5.2:medium\n  plan: anthropic/claude-opus-4-6:high\n  smol: openai/gpt-5-mini\n",
      );
      writeFileSync(
        join(projectDir, ".omp", "config.yml"),
        "modelRoles:\n  plan: google/gemini-4-neon:xhigh\n",
      );

      expect(readConfigModelRoleFromFile(join(agentDir, "config.yml"), "plan")).toBe("anthropic/claude-opus-4-6:high");
      expect(readConfigModelRole("plan", projectDir, agentDir)).toBe("google/gemini-4-neon:xhigh");
      expect(readConfigModelRole("smol", projectDir, agentDir)).toBe("openai/gpt-5-mini");
      expect(readConfigModelRole("default", projectDir, agentDir)).toBe("openai/gpt-5.2:medium");
      expect(readConfigModelRole("nonexistent", projectDir, agentDir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runner parseArgs and buildRunnerOmpCmd forward --prewalk and --plan-yolo flags", () => {
    const a1 = parseRunnerArgs(["--prewalk", "--prewalk-into", "@smol", "--", "refactor auth"]);
    expect(a1.prewalk).toBe(true);
    expect(a1.prewalkInto).toBe("@smol");
    expect(a1.prompt).toBe("refactor auth");
    expect(buildRunnerOmpCmd(a1, {})).toEqual(["omp", "--mode", "rpc", "--prewalk-into", "@smol"]);

    const a2 = parseRunnerArgs(["--plan-yolo", "--plan-yolo-into", "openai/gpt-5-mini", "--model", "anthropic/claude-opus:high", "--", "build feature"]);
    expect(a2.planYolo).toBe(true);
    expect(a2.planYoloInto).toBe("openai/gpt-5-mini");
    expect(buildRunnerOmpCmd(a2, {})).toEqual([
      "omp",
      "--mode",
      "rpc",
      "--model",
      "anthropic/claude-opus",
      "--thinking",
      "high",
      "--plan-yolo",
      "--plan-yolo-into",
      "openai/gpt-5-mini",
    ]);
  });

  test("handles omp 19.4.5 forkTrigger, chrome origin exclusion, and full wrapped session previews", () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-1945-compat-"));
    try {
      const sessDir = join(dir, "sessions", "-workspace");
      mkdirSync(sessDir, { recursive: true });

      expect(normalizeParentSessionId("parent-uuid-1", "rewind")).toEqual({ id: "parent-uuid-1", kind: "rewind" });
      expect(normalizeParentSessionId("parent-uuid-1", "edit")).toEqual({ id: "parent-uuid-1", kind: "rewind" });
      expect(normalizeParentSessionId("parent-uuid-1", "retry")).toEqual({ id: "parent-uuid-1", kind: "rewind" });
      expect(normalizeParentSessionId("parent-uuid-1", "btw")).toEqual({ id: "parent-uuid-1", kind: "fork" });

      const chromeFile = join(sessDir, "2026-12-05T10-00-00-000Z_ccc33333-0000.jsonl");
      writeFileSync(
        chromeFile,
        [
          JSON.stringify({ type: "session", version: 3, id: "ccc33333-0000", cwd: "/proj/a", origin: "chrome" }),
          JSON.stringify({
            type: "message",
            id: "u1",
            parentId: null,
            message: { role: "user", content: [{ type: "text", text: "Side panel prompt" }] },
          }),
        ].join("\n") + "\n",
      );

      const longMsg = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ") + " tailmarker";
      const termFile = join(sessDir, "2026-12-05T11-00-00-000Z_ddd44444-0000.jsonl");
      writeFileSync(
        termFile,
        [
          JSON.stringify({
            type: "session",
            version: 3,
            id: "ddd44444-0000",
            cwd: "/proj/a",
            parentSession: "ccc33333-0000",
            forkTrigger: "retry",
          }),
          JSON.stringify({
            type: "message",
            id: "u1",
            parentId: null,
            message: { role: "user", content: [{ type: "text", text: longMsg }] },
          }),
        ].join("\n") + "\n",
      );

      const hdr = readSessionHeader(termFile);
      expect(hdr?.parentSessionId).toBe("ccc33333-0000");
      expect(hdr?.parentSessionKind).toBe("rewind");
      const sum = readSessionSummary(termFile);
      expect(sum?.parentSessionKind).toBe("rewind");

      // Chrome-origin sessions stay hidden from terminal listSessions(), while explicit header/summary reads still work
      const listed = listSessions({ agentDir: dir });
      expect(listed.map((s) => s.id)).toEqual(["ddd44444-0000"]);
      expect(readSessionSummary(chromeFile)?.origin).toBe("chrome");

      // renderSessionPreview renders the complete message (past 220 chars) and wraps to the given width
      const preview = renderSessionPreview(termFile, 8, 50);
      const plainPreview = preview.replace(/\x1b\[[0-9;]*m/g, "");
      expect(plainPreview).toContain("tailmarker");
      const messageLines = plainPreview.split("\n").slice(4).filter(Boolean);
      expect(messageLines.length).toBeGreaterThan(2);
      for (const line of messageLines) {
        if (line.startsWith("id:") || line.startsWith("cwd:")) continue;
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(50);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
