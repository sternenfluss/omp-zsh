import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  computeSpawnSignature,
  formatStatusFile,
  getDaemonSocketPath,
  getDaemonStatusPath,
  parseStatusFile,
  type DaemonServerFrame,
  type DaemonSnapshot,
} from "../src/daemon/protocol.ts";
import {
  DaemonStateStore,
  selectCollapsedTodos,
  todoMatchesAnyDescription,
} from "../src/daemon/state.ts";
import { UiBroker } from "../src/daemon/ui-broker.ts";
import { readLoopRecord, refreshBoulderFromPlan, savePlan, writeLoopRecord } from "../src/next/orch-state.ts";
import { OmpZshDaemon } from "../src/daemon/server.ts";
import { DaemonConnection, InlinePromptSession, MidTurnKeyReader, formatStatusBarLine, parseMidTurnKey, resolveExecMode, targetFromSnapshot } from "../src/daemon/client.ts";
import {
  chooseHudSplit,
  shouldAutocloseHud,
  shouldAutoOpenHud,
} from "../src/tmux/layout.ts";
import { renderHudLines } from "../src/hud/render.ts";
import { isLiveWorkLabel, paintWorkingLabel, statusShimmerEnabled } from "../src/next/status-shimmer.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const STARSHIP_SCRIPT = join(REPO_ROOT, "bin", "omp-starship-model");
const PLUGIN_FILE = join(REPO_ROOT, "omp-zsh.plugin.zsh");

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function createMockOmpBin(dir: string, planSupport: "native" | "no-ui" | "legacy" | "disabled" = "native"): { binPath: string; spawnCountPath: string } {
  const spawnCountPath = join(dir, "spawn-count.txt");
  const binPath = join(dir, "mock-omp.mjs");
  const script = `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const countFile = ${JSON.stringify(spawnCountPath)};
appendFileSync(countFile, "spawn\\n");

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let sessionId = "sess-mock-1234";
let todoPhases = [];
let steering = [];
let followUp = [];
let pendingPromptTimer = null;
let pendingUiId = null;
let activePromptId = null;
let pausedGoal = false;
let planModeEnabled = false;
const planSupport = ${JSON.stringify(planSupport)};
const commands = [{ name: "plan", source: planSupport === "no-ui" ? "custom" : "builtin" }];

emit({
  type: "ready",
  protocolVersion: 1,
  supportedProtocolVersions: [1, 2],
  maxFrameBytes: 1048576,
  maxReassembledFrameBytes: 67108864,
});

if (planSupport !== "native") emit({ type: "available_commands_update", commands });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let cmd;
  try { cmd = JSON.parse(trimmed); } catch { return; }

  if (cmd.type === "negotiate_protocol") {
    emit({ id: cmd.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
    return;
  }
  if (cmd.type === "set_subagent_subscription") {
    emit({ id: cmd.id, type: "response", command: "set_subagent_subscription", success: true, data: { level: cmd.level } });
    return;
  }
  if (cmd.type === "get_available_commands") {
    emit({ id: cmd.id, type: "response", command: cmd.type, success: true, data: { commands } });
    return;
  }
  if (cmd.type === "get_state") {
    emit({
      id: cmd.id,
      type: "response",
      command: "get_state",
      success: true,
      data: {
        sessionId,
        planModeEnabled: planSupport === "legacy" ? undefined : planModeEnabled,
        model: { provider: "openai", id: "gpt-5" },
        thinkingLevel: "high",
        isStreaming: Boolean(activePromptId),
        isSettled: !activePromptId,
        todoPhases,
        queuedMessages: { steering, followUp, liveSteered: 0 },
        goal: null,
      },
    });
    return;
  }
  if (cmd.type === "goal") {
    if (cmd.op === "resume") {
      if (!pausedGoal) {
        emit({ id: cmd.id, type: "response", command: "goal", success: false, error: "No paused goal to resume." });
        return;
      }
      pausedGoal = false;
      emit({ id: cmd.id, type: "response", command: "goal", success: true, data: { goal: { objective: "Ship the fix", status: "active" } } });
      setTimeout(() => {
        emit({ type: "agent_start" });
        emit({ type: "session_settled" });
      }, 50);
      return;
    }
    if (cmd.op === "pause") {
      pausedGoal = true;
      emit({ id: cmd.id, type: "response", command: "goal", success: true, data: { goal: { objective: "Ship the fix", status: "paused" } } });
      setTimeout(() => emit({ type: "session_settled" }), 80);
      return;
    }
    if (cmd.op === "drop") {
      pausedGoal = false;
      emit({ id: cmd.id, type: "response", command: "goal", success: true, data: { ok: true } });
      return;
    }
    const goal = { objective: cmd.objective, status: "active", tokenBudget: cmd.token_budget };
    emit({ id: cmd.id, type: "response", command: "goal", success: true, data: { goal } });
    if (cmd.objective === "pause-me") {
      emit({ type: "agent_start" });
      return;
    }
    // Like omp, accept the command but only start a turn in enabled continuation modes.
    const cfg = process.argv.indexOf("--config");
    if (cfg < 0 || !Bun.YAML.parse(readFileSync(process.argv[cfg + 1], "utf8")).goal?.continuationModes?.includes("rpc")) return;
    emit({ type: "agent_start" });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Goal work finished" } });
    emit({ type: "agent_end", messages: [] });
    emit({ type: "session_settled" });
    return;
  }
  if (cmd.type === "prompt") {
    activePromptId = cmd.id;

    if (cmd.message === "exit-resident") process.exit(37);
    if (cmd.message.startsWith("/plan ")) {
      if (planSupport === "no-ui" || planSupport === "legacy") appendFileSync(countFile, "unsafe-prompt\\n");
      if (planSupport === "native") planModeEnabled = cmd.message !== "/plan off";
      if (cmd.message === "/plan on" || cmd.message === "/plan off" || planSupport === "disabled") {
        activePromptId = null;
        emit({ type: "command_output", text: planSupport === "disabled" ? "Plan mode is disabled." : planModeEnabled ? "Plan mode on." : "Plan mode off." });
        emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
        return;
      }
    }
    if (cmd.message === "trigger-proposal" && planModeEnabled) {
      pendingUiId = "plan-" + cmd.id;
      emit({ id: cmd.id, type: "response", command: "prompt", success: true });
      emit({ type: "extension_ui_request", id: pendingUiId, method: "select", approval: true,
        title: "Approve plan?", planFilePath: ${JSON.stringify(join(dir, "local", "PLAN.md"))},
        options: ["Approve and execute", "Refine plan"] });
      return;
    }

    if (cmd.message === "delayed-ack") {
      // Simulate omp v19.4.1 parking prompt in #waitOutAgentStartedRuns() while a prior
      // autonomous turn emits session_settled, then later ACKing and running the prompt.
      emit({ type: "session_settled" });
      pendingPromptTimer = setTimeout(() => {
        const pid = activePromptId;
        emit({ id: pid, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Delayed ACK completed" } });
        activePromptId = null;
        emit({ type: "prompt_result", id: pid, agentInvoked: true, status: "completed", sessionSettled: true });
      }, 150);
      return;
    }

    if (cmd.message === "reject-prompt") {
      const pid = activePromptId;
      activePromptId = null;
      setTimeout(() => {
        emit({ id: pid, type: "response", command: "prompt", success: false, error: "Rejected asynchronously" });
        emit({ type: "prompt_result", id: pid, agentInvoked: false, status: "error", sessionSettled: true });
      }, 30);
      return;
    }

    if (cmd.message === "local-command") {
      const pid = activePromptId;
      activePromptId = null;
      emit({ type: "command_output", text: "Local command output" });
      emit({ id: pid, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
      return;
    }

    if (cmd.message === "trigger-autonomous") {
      const pid = activePromptId;
      activePromptId = null;
      emit({ id: pid, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
      emit({ type: "prompt_result", id: pid, agentInvoked: true, status: "completed", sessionSettled: true });
      setTimeout(() => {
        emit({ type: "agent_start" });
        setTimeout(() => {
          emit({ type: "session_settled" });
        }, 80);
      }, 80);
      return;
    }

    emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    if (cmd.message === "trigger-approval") {
      pendingUiId = "ui-req-1";
      emit({
        type: "extension_ui_request",
        id: pendingUiId,
        method: "confirm",
        title: "Run git push?",
        message: "Confirm push to origin",
      });
      return;
    }

    if (cmd.message === "slow-turn") {
      todoPhases = [{
        name: "Build",
        tasks: [
          { content: "Scan repo", status: "in_progress" },
          { content: "Apply patch", status: "pending" },
        ],
      }];
      emit({
        type: "tool_execution_end",
        toolName: "todo",
        isError: false,
        result: { details: { op: "init", phases: todoPhases, storage: "session" } },
      });
      emit({
        type: "subagent_lifecycle",
        subagentId: "sub-1",
        agent: "scout",
        description: "Apply patch",
        status: "running",
      });
      pendingPromptTimer = setTimeout(() => {
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Slow turn finished" } });
        const pid = activePromptId;
        activePromptId = null;
        emit({ type: "prompt_result", id: pid, agentInvoked: true, status: "completed", sessionSettled: true });
      }, 2500);
      return;
    }

    todoPhases = [{
      name: "Work",
      tasks: [
        { content: "Step one", status: "completed" },
        { content: "Step two", status: "in_progress" },
      ],
    }];
    emit({
      type: "tool_execution_end",
      toolName: "todo",
      isError: false,
      result: {
        details: {
          op: "done",
          phases: todoPhases,
          storage: "session",
          completedTasks: [{ phase: "Work", content: "Step one" }],
        },
      },
    });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_start" } });
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Echo: " + cmd.message } });
    const pid = activePromptId;
    activePromptId = null;
    emit({ type: "prompt_result", id: pid, agentInvoked: true, status: "completed", sessionSettled: true });
    return;
  }
  if (cmd.type === "steer") {
    steering = [...steering, cmd.message];
    emit({ id: cmd.id, type: "response", command: "steer", success: true });
    emit({ type: "queue_update", steering, followUp, liveSteered: 1 });
    return;
  }
  if (cmd.type === "follow_up") {
    followUp = [...followUp, cmd.message];
    emit({ id: cmd.id, type: "response", command: "follow_up", success: true });
    emit({ type: "queue_update", steering, followUp, liveSteered: steering.length > 0 ? 1 : 0 });
    return;
  }
  if (cmd.type === "abort") {
    if (pendingPromptTimer) {
      clearTimeout(pendingPromptTimer);
      pendingPromptTimer = null;
    }
    emit({ id: cmd.id, type: "response", command: "abort", success: true });
    if (activePromptId) {
      const pid = activePromptId;
      activePromptId = null;
      emit({ type: "prompt_result", id: pid, agentInvoked: true, status: "aborted", sessionSettled: true });
    }
    return;
  }
  if (cmd.type === "btw") {
    emit({ id: cmd.id, type: "response", command: "btw", success: true, data: { record: { id: "btw-1", status: "started", turns: [{ question: cmd.question, answer: "" }] } } });
    emit({ type: "btw_delta", recordId: "btw-1", delta: "Side answer to: " + cmd.question });
    emit({ type: "btw_record", record: { id: "btw-1", status: "complete", turns: [{ question: cmd.question, answer: "Side answer to: " + cmd.question }] } });
    return;
  }
  if (cmd.type === "extension_ui_response") {
    if (cmd.id === pendingUiId) {
      if (pendingUiId.startsWith("plan-")) {
        if (cmd.value === "Approve and execute") planModeEnabled = false;
        emit({ type: "tool_execution_end", toolName: "propose", isError: false });
      }
      pendingUiId = null;
      const ans = cmd.confirmed ? "APPROVED" : "DENIED";
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Result: " + ans } });
      const pid = activePromptId;
      activePromptId = null;
      emit({ type: "prompt_result", id: pid, agentInvoked: true, status: "completed", sessionSettled: true });
    }
    return;
  }
});
`;
  writeFileSync(binPath, script, "utf8");
  chmodSync(binPath, 0o755);
  return { binPath, spawnCountPath };
}

describe("Next M1: protocol, state projection, UI broker, tmux layout & HUD rendering", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("protocol status file round-trips cleanly and spawn signature distinguishes structural flags", () => {
    const snap: DaemonSnapshot = {
      daemonPid: 4242,
      shellPid: 4200,
      status: "running",
      sessionId: "sess-abc",
      sessionFile: "/tmp/s.jsonl",
      model: "openai/gpt-5",
      thinking: "high",
      cwd: "/repo",
      activityLabel: "Working...",
      activityItalic: false,
      todoPhases: [],
      todoDone: 2,
      todoTotal: 5,
      todoActive: "Fix parser\nwith newline",
      queuedMessages: { steering: ["hurry"], followUp: ["then test", "then commit"], liveSteered: 1 },
      subagents: [{ id: "s1", index: 0, agent: "scout", status: "running", lastUpdate: Date.now() }],
      pendingApprovals: [{ id: "u1", method: "confirm", title: "Allow?", parkedAt: Date.now() }],
      recentActivity: [],
      hudPaneId: "%19",
      streamTail: [],
      updatedAt: 1733066400123,
    };

    const text = formatStatusFile(snap);
    const parsed = parseStatusFile(text);
    expect(parsed.daemon_pid).toBe("4242");
    expect(parsed.shell_pid).toBe("4200");
    expect(parsed.status).toBe("running");
    expect(parsed.todo_done).toBe("2");
    expect(parsed.todo_total).toBe("5");
    expect(parsed.todo_active).toBe("Fix parser with newline");
    expect(parsed.queue_steering).toBe("1");
    expect(parsed.queue_followup).toBe("2");
    expect(parsed.subagents_running).toBe("1");
    expect(parsed.pending_approvals).toBe("1");
    expect(parsed.hud_pane).toBe("%19");

    const sigA = computeSpawnSignature({ cwd: "/a", addDirs: ["/y", "/x"], tools: "read,grep" });
    const sigB = computeSpawnSignature({ cwd: "/a", addDirs: ["/x", "/y"], tools: "read,grep" });
    const sigC = computeSpawnSignature({ cwd: "/a", addDirs: ["/x", "/y"], tools: "read" });
    expect(sigA).toBe(sigB);
    expect(sigA).not.toBe(sigC);
  });

  test("todoMatchesAnyDescription & selectCollapsedTodos mirror upstream walking viewport rules", () => {
    expect(todoMatchesAnyDescription("Refactor auth middleware", ["auth middleware"])).toBe(true);
    expect(todoMatchesAnyDescription("Run tests", ["test"])).toBe(false); // < 6 char overlap rejected
    expect(todoMatchesAnyDescription("Sonnet #2: bug scan", ["Sonnet #2"])).toBe(true);

    const tasks = [
      { content: "Task 1", status: "completed" as const },
      { content: "Task 2", status: "completed" as const },
      { content: "Task 3", status: "in_progress" as const },
      { content: "Task 4", status: "pending" as const },
      { content: "Task 5", status: "pending" as const },
      { content: "Task 6", status: "pending" as const },
      { content: "Task 7", status: "pending" as const },
    ];
    const sel = selectCollapsedTodos(tasks, () => false, 3);
    // 1 closed lead (Task 2) + 3 open (Task 3, Task 4, Task 5) + summary for remaining 2
    expect(sel.items.map((t) => t.content)).toEqual(["Task 2", "Task 3", "Task 4", "Task 5"]);
    expect(sel.summary).toBe("… 2 more todos");
  });

  test("UiBroker enforces single-owner claim and auto-releases on client disconnect", () => {
    const broker = new UiBroker();
    broker.park({ type: "extension_ui_request", id: "req-1", method: "confirm", title: "Run rm?" });

    const c1 = broker.claim("req-1", "client-1");
    expect(c1.granted).toBe(true);

    const c2 = broker.claim("req-1", "client-2");
    expect(c2.granted).toBe(false);
    if (!c2.granted) expect(c2.reason).toBe("already_claimed");

    // Client-2 cannot resolve client-1's claim
    const badRes = broker.resolve("req-1", "client-2", {
      type: "extension_ui_response",
      id: "req-1",
      confirmed: true,
    });
    expect(badRes.ok).toBe(false);

    // Client-1 disconnects -> request returns to parked pool -> client-2 claims and resolves
    const released = broker.releaseAllForClient("client-1");
    expect(released).toHaveLength(1);
    expect(released[0].id).toBe("req-1");

    const c2Retry = broker.claim("req-1", "client-2");
    expect(c2Retry.granted).toBe(true);
    const okRes = broker.resolve("req-1", "client-2", {
      type: "extension_ui_response",
      id: "req-1",
      confirmed: true,
    });
    expect(okRes.ok).toBe(true);
    expect(broker.getPendingCount()).toBe(0);
  });

  test("tmux layout planner chooses adaptive split, auto-open, and autoclose policies accurately", () => {
    const wide = chooseHudSplit(160, 45, "auto");
    expect(wide.direction).toBe("right");
    expect(wide.splitFlag).toBe("-h");
    expect(wide.sizeCells).toBe(48);

    const narrow = chooseHudSplit(100, 36, "auto");
    expect(narrow.direction).toBe("bottom");
    expect(narrow.splitFlag).toBe("-v");
    expect(narrow.sizeCells).toBe(10);

    const store = new DaemonStateStore({ daemonPid: 1, shellPid: 2, cwd: "/repo" });
    store.setStatus("running", "p1");
    store.applyRpcFrame({ type: "todo_updated", phases: [{ name: "Nested", tasks: [{ content: "Subtask", status: "in_progress" }] }] });
    expect(store.getSnapshot()).toMatchObject({ todoTotal: 1, todoActive: "Subtask", status: "running" });
    expect(shouldAutoOpenHud("auto", store.getSnapshot(), 50, 1500)).toBe(true);
    store.applyRpcFrame({ type: "todo_updated", phases: [] });
    expect(store.getSnapshot().todoTotal).toBe(0);
    // Auto-open: doesn't trigger at 200ms with no todos, triggers at 1600ms or as soon as todos appear
    expect(shouldAutoOpenHud("auto", store.getSnapshot(), 200, 1500)).toBe(false);
    expect(shouldAutoOpenHud("auto", store.getSnapshot(), 1600, 1500)).toBe(true);
    expect(shouldAutoOpenHud("always", store.getSnapshot(), 0, 1500)).toBe(true);
    expect(shouldAutoOpenHud("off", store.getSnapshot(), 5000, 1500)).toBe(false);

    store.applyRpcFrame({
      type: "tool_execution_end",
      toolName: "todo",
      isError: false,
      result: {
        details: {
          phases: [{ name: "P1", tasks: [{ content: "Do X", status: "in_progress" }] }],
        },
      },
    });
    expect(shouldAutoOpenHud("auto", store.getSnapshot(), 50, 1500)).toBe(true);

    // Autoclose: stays open when idle if open todos exist under `done`, closes under `idle`, never under `never`
    store.setStatus("idle");
    expect(shouldAutocloseHud("done", store.getSnapshot(), false)).toBe(false);
    expect(shouldAutocloseHud("idle", store.getSnapshot(), false)).toBe(true);
    expect(shouldAutocloseHud("idle", store.getSnapshot(), true)).toBe(false); // draft protects against close
    expect(shouldAutocloseHud("never", store.getSnapshot(), false)).toBe(false);

    // Complete all todos -> `done` now allows autoclose
    store.applyRpcFrame({
      type: "tool_execution_end",
      toolName: "todo",
      isError: false,
      result: {
        details: {
          phases: [{ name: "P1", tasks: [{ content: "Do X", status: "completed" }] }],
        },
      },
    });
    expect(shouldAutocloseHud("done", store.getSnapshot(), false)).toBe(true);

    expect(resolveExecMode(undefined, { TMUX: "/tmp/t", TMUX_PANE: "%1" })).toBe("hybrid");
    expect(resolveExecMode(undefined, {})).toBe("inline");
    expect(resolveExecMode("split", { TMUX: "/tmp/t", TMUX_PANE: "%1" })).toBe("split");
    expect(resolveExecMode("split", {})).toBe("inline");
  });

  test("HUD renderer lays out todos, subagent glow, approvals, queue chips, and pinned composer within viewport", () => {
    const store = new DaemonStateStore({ daemonPid: 10, shellPid: 9, cwd: "/repo" });
    store.setStatus("running", "p1");
    store.setSessionMeta({ model: "openai/gpt-5", thinking: "high" });
    store.applyRpcFrame({
      type: "tool_execution_end",
      toolName: "todo",
      isError: false,
      result: {
        details: {
          phases: [
            {
              name: "Build",
              tasks: [
                { content: "Parse schema", status: "completed" },
                { content: "Implement daemon", status: "in_progress" },
                { content: "Verify tmux layout", status: "pending" },
              ],
            },
          ],
        },
      },
    });
    store.applyRpcFrame({
      type: "subagent_lifecycle",
      subagentId: "sub-1",
      agent: "scout",
      description: "Verify tmux layout",
      status: "running",
    });
    store.applyRpcFrame({
      type: "queue_update",
      steering: ["focus on tests"],
      followUp: ["update docs"],
      liveSteered: 1,
    });
    store.setPendingApprovals([{ id: "u1", method: "confirm", title: "Run tests?", parkedAt: Date.now() }]);

    const lines = renderHudLines({
      snapshot: store.getSnapshot(),
      width: 44,
      height: 18,
      spinnerFrame: 2,
      composerMode: "steer",
      composerText: "ship it",
      composerCursor: 7,
      expandedTodos: false,
      streamMode: false,
    });

    expect(lines).toHaveLength(18);
    const plain = lines.map(stripAnsi).join("\n");
    expect(plain).toContain("Running");
    expect(plain).toContain("☐ 1/3");
    expect(plain).toContain("⚠ APPROVAL (1)");
    expect(plain).toContain("Implement daemon");
    expect(plain).toContain("Verify tmux layout ⚡");
    expect(plain).toContain("Queue");
    expect(plain).toContain("focus on tests");
    expect(plain).toContain("[steer] > ship it");
  });

  test("OmpZshDaemon end-to-end: warm resident reuse, mid-turn steer/queue/btw/abort, approval claim, lease handoff & Starship badges", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-daemon-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { binPath, spawnCountPath } = createMockOmpBin(dir);

    const env = { ...process.env, OMP_ZSH_DAEMON_DIR: dir };
    const shellPid = process.pid;
    const socketPath = getDaemonSocketPath(shellPid, env);
    const statusPath = getDaemonStatusPath(shellPid, env);

    const daemon = new OmpZshDaemon({
      shellPid,
      cwd: dir,
      socketPath,
      statusPath,
      reapIntervalMs: 0,
      ompBin: binPath,
      env,
    });
    await daemon.start();
    cleanups.push(() => daemon.shutdown("test_done"));

    const connA = await DaemonConnection.connect(socketPath);
    const connB = await DaemonConnection.connect(socketPath);
    cleanups.push(() => {
      connA.close();
      connB.close();
    });

    const waitForFrame = (
      predicate: (frame: Record<string, unknown>) => boolean,
      timeoutMs = 5000,
    ): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          unsub();
          reject(new Error("Timed out waiting for expected daemon frame"));
        }, timeoutMs);
        const unsub = connA.onFrame((f) => {
          const rec = f as unknown as Record<string, unknown>;
          if (predicate(rec)) {
            clearTimeout(timer);
            unsub();
            resolve(rec);
          }
        });
      });

    await connA.request({ type: "subscribe", role: "attach" });

    // 1. First turn spawns resident mock omp and updates live todos
    const waitEnd1 = waitForFrame((f) => f.type === "turn_ended" && f.sessionSettled === true);
    const sub1 = await connA.request({ type: "submit", prompt: "hello one", spawn: { cwd: dir } });
    expect(sub1.ok).toBe(true);
    const end1 = await waitEnd1;
    expect(end1.status).toBe("completed");
    expect(end1.sessionId).toBe("sess-mock-1234");

    // 2. Second turn reuses warm resident omp (spawn count stays 1!)
    const waitEnd2 = waitForFrame((f) => f.type === "turn_ended" && f.sessionSettled === true);
    const sub2 = await connA.request({ type: "submit", prompt: "hello two", spawn: { cwd: dir } });
    expect(sub2.ok).toBe(true);
    await waitEnd2;
    const spawnLines = readFileSync(spawnCountPath, "utf8").trim().split("\n");
    expect(spawnLines).toHaveLength(1);

    // 3. Slow turn: test mid-turn steer, follow_up, btw, Starship running badge, lease busy refusal, and abort
    const waitSlowEnd = waitForFrame((f) => f.type === "turn_ended" && f.sessionSettled === true);
    const waitSubagentLive = waitForFrame((f) => {
      if (f.type !== "state_update") return false;
      const snap = f.snapshot as DaemonSnapshot | undefined;
      return Boolean(snap && snap.todoTotal === 2 && snap.subagents.some((s) => s.status === "running"));
    });
    const subSlow = await connA.request({ type: "submit", prompt: "slow-turn", spawn: { cwd: dir } });
    expect(subSlow.ok).toBe(true);
    await waitSubagentLive;

    // Verify Starship reads daemon `.status` file and surfaces `⟳ ⚡1` + live `☐ 0/2`
    const starshipRunning = spawnSync("sh", [STARSHIP_SCRIPT, "--todo"], {
      encoding: "utf8",
      env: {
        ...process.env,
        NO_COLOR: "1",
        OMP_ZSH_DAEMON_STATUS_FILE: statusPath,
        OMP_ZSH_SESSION_ID: "sess-mock-1234",
      },
    });
    expect(starshipRunning.status).toBe(0);
    expect(starshipRunning.stdout.trim()).toContain("⟳ ⚡1");
    expect(starshipRunning.stdout.trim()).toContain("☐ 0/2");

    // A read-only request must never be forwarded as a steer to an unrelated actor.
    const scoped = Bun.spawn([
      process.execPath, join(REPO_ROOT, "src/daemon/client.ts"), "submit", "--socket", socketPath,
      "--shell-pid", String(shellPid), "--tools", "read,grep", "--", "only inspect this",
    ], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
    expect(await scoped.exited).toBe(1);
    expect(await new Response(scoped.stderr).text()).toContain("Cannot change the actor");
    expect(daemon.state.getSnapshot().status).toBe("running");

    // Lease release must refuse while turn is running
    const busyLease = await connB.request({ type: "release_lease", target: targetFromSnapshot(daemon.state.getSnapshot()) });
    expect(busyLease.ok).toBe(false);

    // Mid-turn steer + follow_up + btw from second client
    const waitBtwDone = waitForFrame((f) => {
      if (f.type !== "state_update") return false;
      const snap = f.snapshot as DaemonSnapshot | undefined;
      return Boolean(snap?.btw?.status === "complete");
    });
    const stRes = await connB.request({ type: "steer", message: "focus on edge cases" });
    expect(stRes.ok).toBe(true);
    const qRes = await connB.request({ type: "follow_up", message: "summarize results" });
    expect(qRes.ok).toBe(true);
    const btwRes = await connB.request({ type: "btw", question: "what port?" });
    expect(btwRes.ok).toBe(true);
    await waitBtwDone;

    const midSnap = (await connB.request({ type: "get_snapshot" })).data?.snapshot as DaemonSnapshot;
    expect(midSnap.queuedMessages.steering).toContain("focus on edge cases");
    expect(midSnap.queuedMessages.followUp).toContain("summarize results");
    expect(midSnap.btw?.answer).toContain("Side answer to: what port?");

    // Abort active slow turn cleanly
    await connB.request({ type: "abort" });
    const slowEnd = await waitSlowEnd;
    expect(slowEnd.status).toBe("aborted");

    // 4. Parked approval single-owner ui_claim + Starship `⚠ approve` badge + resolution
    const waitApprovalEnd = waitForFrame((f) => f.type === "turn_ended" && f.sessionSettled === true);
    const waitApprovalParked = waitForFrame((f) => f.type === "ui_request_parked");
    await connA.request({ type: "submit", prompt: "trigger-approval", spawn: { cwd: dir } });
    await waitApprovalParked;
    const starshipApprove = spawnSync("sh", [STARSHIP_SCRIPT, "--todo"], {
      encoding: "utf8",
      env: {
        ...process.env,
        NO_COLOR: "1",
        OMP_ZSH_DAEMON_STATUS_FILE: statusPath,
        OMP_ZSH_SESSION_ID: "sess-mock-1234",
      },
    });
    expect(starshipApprove.stdout.trim()).toContain("⚠ approve");

    const claim1 = await connA.request({ type: "ui_claim", requestId: "ui-req-1" });
    expect(claim1.ok).toBe(true);
    expect(claim1.data?.granted).toBe(true);

    const claim2 = await connB.request({ type: "ui_claim", requestId: "ui-req-1" });
    expect(claim2.ok).toBe(true);
    expect(claim2.data?.granted).toBe(false);

    const respOk = await connA.request({
      type: "ui_response",
      requestId: "ui-req-1",
      response: { type: "extension_ui_response", id: "ui-req-1", confirmed: true },
    });
    expect(respOk.ok).toBe(true);
    const appEnd = await waitApprovalEnd;
    expect(appEnd.status).toBe("completed");

    // 5. `:tui` lease handoff succeeds when idle and restores on acquire_lease
    const leaseOwner = targetFromSnapshot(daemon.state.getSnapshot());
    const rel = await connB.request({ type: "release_lease", target: leaseOwner });
    expect(rel.ok).toBe(true);
    const tuiSnap = (await connB.request({ type: "get_snapshot" })).data?.snapshot as DaemonSnapshot;
    expect(tuiSnap.status).toBe("tui_lease");

    const staleAcquire = await connB.request({ type: "acquire_lease", sessionId: "stale-session", cwd: dir, target: { ...leaseOwner!, sessionId: "stale-session" } });
    expect(staleAcquire.ok).toBe(false);
    const acq = await connB.request({ type: "acquire_lease", sessionId: "sess-tui-99", cwd: dir, target: leaseOwner });
    expect(acq.ok).toBe(true);
    const postSnap = (await connB.request({ type: "get_snapshot" })).data?.snapshot as DaemonSnapshot;
    expect(postSnap.status).toBe("idle");
    expect(postSnap.sessionId).toBe("sess-tui-99");

    // Shutdown cleans up socket and status file
    await daemon.shutdown("test_end");
    expect(existsSync(socketPath)).toBe(false);
    expect(existsSync(statusPath)).toBe(false);
  });

  test("native plan commands keep one live resident, protect follow-ups and never infer status from a reopened transcript", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-plan-resident-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { binPath, spawnCountPath } = createMockOmpBin(dir);
    const env = { ...process.env, OMP_ZSH_DAEMON_DIR: dir, OMP_ZSH_SCROLLBACK: "", OMP_ZSH_SCROLLBACK_BACKEND: "" };
    const sessionId = "sess-mock-1234";
    const cli = async (command: string, ...args: string[]) => {
      const proc = Bun.spawn([process.execPath, join(REPO_ROOT, "src/daemon/client.ts"), command,
        "--shell-pid", String(process.pid), ...args], { env, cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, stdout: stripAnsi(stdout).trim(), stderr: stripAnsi(stderr) };
    };
    const status = () => cli("plan-status", "--session", sessionId);
    const submit = (prompt: string) => cli("submit", "--exec-mode", "inline", "--", prompt);
    expect(await status()).toMatchObject({ code: 0, stdout: "Native plan mode: off" });
    expect(existsSync(getDaemonSocketPath(process.pid, env))).toBe(false);
    const daemon = new OmpZshDaemon({ shellPid: process.pid, cwd: dir, env, ompBin: binPath, reapIntervalMs: 0 });
    await daemon.start();
    cleanups.push(() => daemon.shutdown("test_cleanup"));
    const conn = await DaemonConnection.connect(daemon.getSocketPath());
    cleanups.push(() => conn.close());
    await conn.request({ type: "subscribe", role: "watch" });
    const nextFrame = <T extends DaemonServerFrame["type"]>(type: T) => {
      const { promise, resolve } = Promise.withResolvers<Extract<DaemonServerFrame, { type: T }>>();
      const off = conn.onFrame((frame) => {
        if (frame.type !== type) return;
        off();
        resolve(frame as Extract<DaemonServerFrame, { type: T }>);
      });
      return promise;
    };
    const sessionFile = join(dir, "stale.jsonl");
    writeFileSync(sessionFile, JSON.stringify({ type: "mode_change", mode: "plan" }) + "\n");
    await conn.request({ type: "sync_session", sessionId, sessionFile });
    expect(await status()).toMatchObject({ code: 0, stdout: "Native plan mode: off" });
    expect(existsSync(spawnCountPath)).toBe(false);

    expect(await submit("/plan on")).toMatchObject({ code: 0, stdout: "Plan mode on." });
    expect(daemon.state.getSnapshot()).toMatchObject({ status: "idle", planModeEnabled: true });
    expect(await status()).toMatchObject({ code: 0, stdout: "Native plan mode: on" });
    expect((await cli("plan-status", "--session", "other")).code).toBe(1);
    const planningTarget = targetFromSnapshot(daemon.state.getSnapshot());
    expect((await cli("release-lease", "--session", sessionId)).code).toBe(1);
    expect(await status()).toMatchObject({ code: 0, stdout: "Native plan mode: on" });
    expect((await conn.request({ type: "submit", prompt: "/plan off", spawn: { sessionId: "other" } })).ok).toBe(false);
    expect((await conn.request({ type: "submit", prompt: "change tools", spawn: { tools: "read" } })).ok).toBe(false);
    expect((await conn.request({ type: "submit", prompt: "change pane", spawn: { scrollbackEnv: { TMUX: "/tmp/other", TMUX_PANE: "%7" } } })).ok).toBe(false);
    const ended = nextFrame("turn_ended");
    expect((await conn.request({ type: "submit", prompt: "refine this", spawn: { termContextEnv: { _OMP_ZSH_TERM_COMMANDS: "pwd" } } })).ok).toBe(true);
    expect((await ended).status).toBe("completed");
    expect(daemon.state.getSnapshot().planModeEnabled).toBe(true);
    expect(await submit("/plan off")).toMatchObject({ code: 0, stdout: "Plan mode off." });
    expect(daemon.state.getSnapshot().planModeEnabled).toBe(false);
    expect(await conn.request({ type: "submit", prompt: "stale follow-up", target: planningTarget })).toMatchObject({ ok: false, code: "stale_target" });

    writeFileSync(join(dir, "diagram.png"), "image");
    const task = "/plan compare  @diagram.png\nwith the spec";
    expect((await submit(task)).code).toBe(0);
    expect(daemon.state.getReplayEvents()).toContainEqual({
      type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `Echo: ${task}` },
    });
    expect(daemon.state.getSnapshot().planModeEnabled).toBe(true);
    for (const choice of [{ value: "Refine plan" }, { cancelled: true }, { value: "Approve and execute" }]) {
      const parked = nextFrame("ui_request_parked");
      const finished = nextFrame("turn_ended");
      expect((await conn.request({ type: "submit", prompt: "trigger-proposal" })).ok).toBe(true);
      const { request } = await parked;
      expect(request).toMatchObject({ method: "select", approval: true, planFilePath: join(dir, "local", "PLAN.md"), options: ["Approve and execute", "Refine plan"] });
      if (choice.cancelled) {
        expect((await submit("/plan off")).code).toBe(1);
        expect(daemon.state.getSnapshot().queuedMessages.steering).toEqual([]);
      }
      const claim = await conn.request({ type: "ui_claim", requestId: request.id });
      expect(claim.data?.request).toEqual(request);
      await conn.request({ type: "ui_response", requestId: request.id, response: { type: "extension_ui_response", id: request.id, ...choice } });
      expect((await finished).status).toBe("completed");
      expect(daemon.state.getSnapshot().planModeEnabled).toBe(choice.value !== "Approve and execute");
    }
    expect(readFileSync(spawnCountPath, "utf8")).toBe("spawn\n");
    expect((await submit("/plan on")).code).toBe(0);
    expect((await conn.request({ type: "release_lease" })).ok).toBe(true);
    expect(daemon.state.getSnapshot().planModeEnabled).toBe(false);
    await conn.request({ type: "acquire_lease", sessionId });
    expect(await status()).toMatchObject({ code: 0, stdout: "Native plan mode: off" });
    expect(readFileSync(spawnCountPath, "utf8")).toBe("spawn\n");
    expect((await submit("/plan on")).code).toBe(0);
    expect((await submit("exit-resident")).code).toBe(1);
    expect(daemon.state.getSnapshot().planModeEnabled).toBe(false);
    expect(await status()).toMatchObject({ code: 0, stdout: "Native plan mode: off" });
    expect((await submit("/plan on")).code).toBe(0);
    await conn.request({ type: "sync_session", sessionId: "another" });
    expect(daemon.state.getSnapshot()).toMatchObject({ sessionId: "another", planModeEnabled: false });
  });

  test("background execution rejects unreviewed and out-of-date plans before taking ownership", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-plan-gate-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const env = { ...process.env, OMP_ZSH_DAEMON_DIR: dir };
    const daemon = new OmpZshDaemon({ shellPid: process.pid, cwd: dir, env, reapIntervalMs: 0 });
    await daemon.start();
    cleanups.push(() => daemon.shutdown("test_cleanup"));
    const conn = await DaemonConnection.connect(daemon.getSocketPath());
    cleanups.push(() => conn.close());
    const sessionFile = join(dir, "session.jsonl");
    await conn.request({ type: "sync_session", sessionId: "session", sessionFile });
    const request = { type: "orch_start", kind: "ulw-execute", planSlug: "parser" } as const;
    const body = "- [ ] 1. Check parser\n";
    savePlan(dir, "parser", "Parser", body, "saved");
    expect(await conn.request(request)).toMatchObject({ ok: false, code: "invalid_request", error: expect.stringContaining(":plan review") });
    const approved = savePlan(dir, "parser", "Parser", body, "approved");
    const boulder = refreshBoulderFromPlan(dir, approved, {}, sessionFile);
    writeFileSync(boulder.localPlan!.path, "- [ ] 1. New native task\n");
    expect(await conn.request(request)).toMatchObject({ ok: false, code: "invalid_request", error: expect.stringContaining(":plan save") });
    expect(daemon.state.getSnapshot().orchestration).toBeUndefined();
  });

  test("native plan fails closed without a builtin, state boolean, or effective mode change", async () => {
    for (const support of ["no-ui", "legacy", "disabled"] as const) {
      const dir = mkdtempSync(join(tmpdir(), "omp-plan-support-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const { binPath, spawnCountPath } = createMockOmpBin(dir, support);
      const env = { ...process.env, OMP_ZSH_DAEMON_DIR: dir };
      const daemon = new OmpZshDaemon({ shellPid: process.pid, cwd: dir, env, ompBin: binPath, reapIntervalMs: 0 });
      await daemon.start();
      cleanups.push(() => daemon.shutdown("test_cleanup"));
      const proc = Bun.spawn([process.execPath, join(REPO_ROOT, "src/daemon/client.ts"), "submit", "--shell-pid", String(process.pid), "--exec-mode", "inline", "--", "/plan this task"],
        { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
      expect(await proc.exited).toBe(1);
      expect(await new Response(proc.stderr).text()).toMatch(/plan/i);
      expect(readFileSync(spawnCountPath, "utf8")).toBe("spawn\n");
      expect(daemon.state.getSnapshot()).toMatchObject({ status: "idle", planModeEnabled: false });
    }
  });

  test("Zsh plugin recognizes new M1 commands in highlighter and routes daemon mode only when opted in", () => {
    const zshScript = `
source ${JSON.stringify(PLUGIN_FILE)}
typeset -ga CALLS=()
bun() {
  CALLS+=("$*")
  return 0
}
# Default stateless mode (OMP_ZSH_DAEMON unset) still routes to runner.ts
OMP_ZSH_DAEMON=""
OMP_ZSH_NEXT=""
_omp_zsh_run_prompt --no-term-context -- "hello stateless"
# Opt-in daemon mode routes to daemon/client.ts submit
OMP_ZSH_DAEMON=1
_omp_zsh_run_prompt --no-term-context -- "hello daemon"
_omp_zsh_dispatch ":steer tighten tests"
_omp_zsh_dispatch ":q check docs"
_omp_zsh_dispatch ":abort"
_omp_zsh_dispatch ":hud open"
_omp_zsh_dispatch ":daemon status"
for c in "\${CALLS[@]}"; do
  print -r -- "$c"
done
`;
    const res = spawnSync("zsh", ["-c", zshScript], {
      encoding: "utf8",
      env: { ...process.env, OMP_ZSH_DAEMON: "", OMP_ZSH_NEXT: "" },
    });
    expect(res.status).toBe(0);
    const lines = res.stdout.trim().split("\n");
    expect(lines[0]).toContain("/src/runner.ts");
    expect(lines[1]).toContain("/src/daemon/client.ts submit");
    expect(lines[2]).toContain("/src/daemon/client.ts steer");
    expect(lines[3]).toContain("/src/daemon/client.ts queue");
    expect(lines[4]).toContain("/src/daemon/client.ts abort");
    expect(lines[5]).toContain("/src/daemon/client.ts hud");
    expect(lines[6]).toContain("/src/daemon/client.ts status");
  });

  test("stale get_state response with isStreaming:false never clobbers an active running turn", () => {
    const store = new DaemonStateStore({ daemonPid: 100, shellPid: 99, cwd: "/repo" });
    store.setStatus("running", "prompt-1");

    // Stale state-init get_state arrives after submit marked status=running
    store.applyRpcFrame({
      type: "response",
      command: "get_state",
      success: true,
      data: {
        sessionId: "sess-1",
        isStreaming: false,
        isSettled: true,
        todoPhases: [{ name: "Done", tasks: [{ content: "Old task", status: "completed" }] }],
      },
    });

    const snap = store.getSnapshot();
    expect(snap.status).toBe("running");
    expect(snap.activePromptId).toBe("prompt-1");
    expect(snap.sessionId).toBe("sess-1");
    expect(snap.todoDone).toBe(1);
    expect(snap.todoTotal).toBe(1);

    // Only turn completion (prompt_result / session_settled) clears running -> idle
    store.applyRpcFrame({ type: "prompt_result", id: "prompt-1", status: "completed", sessionSettled: true });
    expect(store.getSnapshot().status).toBe("idle");
  });

  test("parseMidTurnKey handles legacy Meta, CSI-u (Kitty), and modifyOtherKeys while ignoring Ctrl-B/Ctrl-S/releases", () => {
    // Legacy ESC + key
    expect(parseMidTurnKey("\x1bb")).toBe("detach");
    expect(parseMidTurnKey("\x1bB")).toBe("detach");
    expect(parseMidTurnKey("\x1bi")).toBe("focus_hud");
    expect(parseMidTurnKey("\x1bI")).toBe("focus_hud");
    expect(parseMidTurnKey("\x03")).toBe("interrupt");

    // CSI-u (Kitty keyboard protocol)
    expect(parseMidTurnKey("\x1b[98;3u")).toBe("detach");
    expect(parseMidTurnKey("\x1b[66;3u")).toBe("detach");
    expect(parseMidTurnKey("\x1b[98;4u")).toBe("detach");
    expect(parseMidTurnKey("\x1b[98:66;3:1u")).toBe("detach");
    expect(parseMidTurnKey("\x1b[105;3u")).toBe("focus_hud");
    expect(parseMidTurnKey("\x1b[73;3u")).toBe("focus_hud");
    expect(parseMidTurnKey("\x1b[105;4u")).toBe("focus_hud");
    expect(parseMidTurnKey("\x1b[99;5u")).toBe("interrupt");

    // xterm modifyOtherKeys
    expect(parseMidTurnKey("\x1b[27;3;98~")).toBe("detach");
    expect(parseMidTurnKey("\x1b[27;3;66~")).toBe("detach");
    expect(parseMidTurnKey("\x1b[27;3;105~")).toBe("focus_hud");
    expect(parseMidTurnKey("\x1b[27;3;73~")).toBe("focus_hud");
    expect(parseMidTurnKey("\x1b[27;5;99~")).toBe("interrupt");

    // Ignored: key releases (:3u), Ctrl-B (tmux prefix), Ctrl-S (XOFF), focus/arrow CSI
    expect(parseMidTurnKey("\x1b[98;3:3u")).toBeNull();
    expect(parseMidTurnKey("\x1b[105;3:3u")).toBeNull();
    expect(parseMidTurnKey("\x02")).toBeNull();
    expect(parseMidTurnKey("\x1b[98;5u")).toBeNull();
    expect(parseMidTurnKey("\x13")).toBeNull();
    expect(parseMidTurnKey("\x1b[115;5u")).toBeNull();
    expect(parseMidTurnKey("\x1b[I")).toBeNull();
    expect(parseMidTurnKey("\x1b[A")).toBeNull();
  });

  test("Alt-B detaches across arbitrary terminal read boundaries without acting on releases", () => {
    const keys = new MidTurnKeyReader();
    for (const sequence of ["\x1bb", "\x1bB", "\x1b[98;3u", "\x1b[98::98;3:1;98u", "\x1b[27;3;98~"]) {
      for (let i = 1; i < sequence.length; i++) {
        expect(keys.read("\x1b[I" + sequence.slice(0, i), 0)).toBeNull();
        expect(keys.read(sequence.slice(i), 80)).toBe("detach");
      }
    }
    for (const ch of "\x1b[98;3:3u") expect(keys.read(ch)).toBeNull();
    expect(keys.read("\x1b[98;3:3u\x1b[27;3;")).toBeNull();
    expect(keys.read("105~")).toBe("focus_hud");
  });

  test("a stale or suspended Meta prefix cannot steal the next key or swallow Ctrl-C", () => {
    const keys = new MidTurnKeyReader();
    keys.read("\x1b", 100);
    expect(keys.read("b", 1100)).toBeNull();
    keys.read("\x1b", 1200);
    keys.reset();
    expect(keys.read("b", 1201)).toBeNull();
    keys.read("\x1b", 1300);
    expect(keys.read("\x03", 1301)).toBe("interrupt");
  });

  test("working status shimmer moves left to right and respects static-state gates", () => {
    const first = paintWorkingLabel("Working...", 0);
    const later = paintWorkingLabel("Working...", 10);
    expect(stripAnsi(first)).toBe("Working...");
    expect(stripAnsi(later)).toBe("Working...");
    const esc = String.fromCharCode(27);
    expect(later.indexOf(`${esc}[1;36m`)).toBeGreaterThan(first.indexOf(`${esc}[1;36m`));
    expect(paintWorkingLabel("Thinking...", 2, true)).toContain(`${esc}[1;3;36m`);
    expect(statusShimmerEnabled({ TERM: "xterm-256color" })).toBe(true);
    expect(statusShimmerEnabled({ TERM: "xterm-256color", NO_COLOR: "" })).toBe(false);
    expect(statusShimmerEnabled({ TERM: "xterm-256color", REDUCE_MOTION: "1" })).toBe(false);
    expect(statusShimmerEnabled({ TERM: "xterm-256color", OMP_ZSH_STATUS_SHIMMER: "off" })).toBe(false);
    expect(isLiveWorkLabel("Planning")).toBe(true);
    for (const label of ["Retrying in 2s", "Waiting for approval", "Stale session", "Paused", "Done"]) {
      expect(isLiveWorkLabel(label)).toBe(false);
    }
    const line0 = formatStatusBarLine({ cols: 40, frameChar: "⠋", label: "Working", shimmerFrame: 0 });
    const line9 = formatStatusBarLine({ cols: 40, frameChar: "⠋", label: "Working", shimmerFrame: 9 });
    expect(stripAnsi(line0)).toBe(stripAnsi(line9));
    expect(line0).not.toBe(line9);
  });

  test("formatStatusBarLine right-aligns todo and shortcut reminder to terminal right edge without wrapping", () => {
    const line = formatStatusBarLine({
      cols: 100,
      frameChar: "⠋",
      label: "Running bash: bun test",
      todoBadge: "☐ 2/5 Fix race",
      hint: "Alt-B detach · Alt-I HUD",
    });
    const plain = stripAnsi(line).replace(/^\r/, "");
    expect(plain.length).toBe(99); // cols - 1 exact right edge
    expect(plain.startsWith("⠋ Running bash: bun test")).toBe(true);
    expect(plain.endsWith("☐ 2/5 Fix race · Alt-B detach · Alt-I HUD")).toBe(true);
    // Verify genuine whitespace gap pushing reminder to the right edge
    expect(plain).toContain("bun test          ");

    // Narrow viewport must still fit within cols - 1 without wrapping
    const narrow = formatStatusBarLine({
      cols: 44,
      frameChar: "⠙",
      label: "Working on a very long operation label here",
      todoBadge: "☐ 1/3",
      hint: "Alt-B detach · Alt-I HUD",
    });
    const narrowPlain = stripAnsi(narrow).replace(/^\r/, "");
    expect(narrowPlain.length).toBeLessThanOrEqual(43);
    expect(narrowPlain).toContain("☐ 1/3");
    expect(narrowPlain).toContain("Alt-B · Alt-I");
  });

  test("hardens async prompt ACK against omp v19.4.1 #waitOutAgentStartedRuns(), stale session_settled, async rejection, local commands & autonomous turns", async () => {
    // 1. Unit check: DaemonStateStore ignores stale session_settled while activePromptId awaits prompt_result
    const store = new DaemonStateStore({ daemonPid: 100, shellPid: 99, cwd: "/repo" });
    store.setStatus("running", "prompt-9");
    store.applyRpcFrame({ type: "session_settled" });
    expect(store.getSnapshot().status).toBe("running");
    expect(store.getSnapshot().activePromptId).toBe("prompt-9");
    // After prompt_result(sessionSettled:false), subsequent session_settled DOES return to idle
    store.applyRpcFrame({ type: "prompt_result", id: "prompt-9", status: "completed", sessionSettled: false });
    expect(store.getSnapshot().status).toBe("running");
    store.applyRpcFrame({ type: "session_settled" });
    expect(store.getSnapshot().status).toBe("idle");
    // Autonomous turn (no activePromptId) transitions running -> idle on session_settled
    store.applyRpcFrame({ type: "agent_start" });
    expect(store.getSnapshot().status).toBe("running");
    expect(store.getSnapshot().activePromptId).toBeUndefined();
    store.applyRpcFrame({ type: "session_settled" });
    expect(store.getSnapshot().status).toBe("idle");

    // 2. End-to-end daemon check with mock omp
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-async-ack-"));
    const { binPath } = createMockOmpBin(dir);
    const socketPath = join(dir, "shell-test.sock");
    const statusPath = join(dir, "shell-test.status");
    const daemon = new OmpZshDaemon({
      shellPid: process.pid,
      cwd: dir,
      socketPath,
      statusPath,
      ompBin: binPath,
      reapIntervalMs: 60000,
    });
    await daemon.start();
    cleanups.push(async () => {
      await daemon.shutdown("test_cleanup");
      rmSync(dir, { recursive: true, force: true });
    });

    const conn = await DaemonConnection.connect(socketPath, 3000);
    cleanups.push(() => conn.close());
    await conn.request({ type: "subscribe", role: "attach" });

    const waitForFrame = (
      predicate: (frame: Record<string, unknown>) => boolean,
      timeoutMs = 5000,
    ): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          unsub();
          reject(new Error("Timed out waiting for expected daemon frame"));
        }, timeoutMs);
        const unsub = conn.onFrame((f) => {
          const rec = f as unknown as Record<string, unknown>;
          if (predicate(rec)) {
            clearTimeout(timer);
            unsub();
            resolve(rec);
          }
        });
      });

    // 2a. Delayed ACK + stale session_settled from prior autonomous turn must NOT fail or finish early
    const streamedChunks: string[] = [];
    const unsubDelta = conn.onFrame((f) => {
      if (f.type === "rpc_event" && f.event.type === "message_update") {
        const ev = f.event.assistantMessageEvent as Record<string, unknown> | undefined;
        if (ev?.type === "text_delta" && typeof ev.delta === "string") streamedChunks.push(ev.delta);
      }
    });
    const waitDelayedEnd = waitForFrame((f) => f.type === "turn_ended" && f.sessionSettled === true);
    const subDelayed = await conn.request({ type: "submit", prompt: "delayed-ack", spawn: { cwd: dir } });
    expect(subDelayed.ok).toBe(true);
    const delayedEnd = await waitDelayedEnd;
    unsubDelta();
    expect(delayedEnd.status).toBe("completed");
    expect(streamedChunks.join("")).toContain("Delayed ACK completed");
    expect(daemon.state.getSnapshot().status).toBe("idle");

    // 2b. Async prompt rejection finishes turn once with status="error" (no duplicate turn_ended on late prompt_result)
    const rejectEnds: Array<Record<string, unknown>> = [];
    const unsubRej = conn.onFrame((f) => {
      if (f.type === "turn_ended") rejectEnds.push(f as unknown as Record<string, unknown>);
    });
    const waitRejEnd = waitForFrame((f) => f.type === "turn_ended" && f.sessionSettled === true);
    const subRej = await conn.request({ type: "submit", prompt: "reject-prompt", spawn: { cwd: dir } });
    expect(subRej.ok).toBe(true);
    const rejEnd = await waitRejEnd;
    await new Promise((r) => setTimeout(r, 80));
    unsubRej();
    expect(rejEnd.status).toBe("error");
    expect(rejEnd.error).toBe("Rejected asynchronously");
    expect(rejectEnds).toHaveLength(1);
    expect(daemon.state.getSnapshot().status).toBe("idle");

    // 2c. Local command (agentInvoked:false) completes cleanly via async response handler
    const waitLocalEnd = waitForFrame((f) => f.type === "turn_ended" && f.sessionSettled === true);
    const subLocal = await conn.request({ type: "submit", prompt: "local-command", spawn: { cwd: dir } });
    expect(subLocal.ok).toBe(true);
    const localEnd = await waitLocalEnd;
    expect(localEnd.status).toBe("completed");
    expect(daemon.state.getSnapshot().status).toBe("idle");

    // 2d. Autonomous turn starting while idle transitions running -> idle and emits turn_ended
    const waitFirstEnd = waitForFrame((f) => f.type === "turn_ended" && f.sessionSettled === true);
    const subAuto = await conn.request({ type: "submit", prompt: "trigger-autonomous", spawn: { cwd: dir } });
    expect(subAuto.ok).toBe(true);
    await waitFirstEnd;
    const waitAutoRunning = waitForFrame((f) => {
      if (f.type !== "state_update") return false;
      const snap = f.snapshot as DaemonSnapshot | undefined;
      return snap?.status === "running";
    });
    const waitAutoDone = waitForFrame((f) => f.type === "turn_ended" && f.sessionSettled === true && !f.promptId);
    await waitAutoRunning;
    await waitAutoDone;
    expect(daemon.state.getSnapshot().status).toBe("idle");
  });

  test("background goal runs with its budget, settles without prompt_result and releases the next turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-goal-bg-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { binPath } = createMockOmpBin(dir);
    const socketPath = join(dir, "daemon.sock");
    const daemon = new OmpZshDaemon({
      shellPid: process.pid, cwd: dir, socketPath, statusPath: join(dir, "daemon.status"), ompBin: binPath,
    });
    await daemon.start();
    cleanups.push(() => daemon.shutdown("test_done"));
    const conn = await DaemonConnection.connect(socketPath);
    cleanups.push(() => conn.close());
    await conn.request({ type: "subscribe", role: "watch" });
    const resume = await conn.request({ type: "goal", op: "resume", target: { sessionId: "sess-mock-1234", promptId: "", orchestrationId: "" } });
    expect(resume.ok).toBe(false);
    expect(daemon.state.getSnapshot().status).toBe("idle");

    const ended = Promise.withResolvers<string>();
    let output = "";
    const unsubscribe = conn.onFrame((frame) => {
      if (frame.type === "rpc_event" && frame.event.type === "message_update") {
        output += (frame.event.assistantMessageEvent as { delta: string }).delta;
      }
      if (frame.type === "turn_ended") ended.resolve(frame.status);
    });
    const shellState = join(dir, "goal-state.zsh");
    const client = Bun.spawn([
      process.execPath, join(REPO_ROOT, "src/daemon/client.ts"), "goal-bg", "--socket", socketPath,
      "--cwd", dir, "--state-file", shellState, "--json", "--", "--budget", "20k", "Ship the fix",
    ], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    expect(await client.exited).toBe(0);
    expect(await new Response(client.stdout).json()).toMatchObject({
      goal: { objective: "Ship the fix", tokenBudget: 20000 },
    });
    expect(await ended.promise).toBe("completed");
    unsubscribe();
    expect(output).toBe("Goal work finished");
    expect(readFileSync(shellState, "utf8")).toContain("OMP_ZSH_SESSION_ID='sess-mock-1234'");
    expect(daemon.state.getSnapshot().status).toBe("idle");
    expect(daemon.state.getSnapshot().orchestration).toBeUndefined();
    expect((await conn.request({ type: "submit", prompt: "local-command" })).ok).toBe(true);
  });

  test("workflow-scoped stop changes only the selected persistent loop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-scoped-stop-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    writeLoopRecord(dir, { id: "loop-one", kind: "ralph", objective: "first", status: "running", iteration: 1, maxIterations: 3, verifyGate: false, startedAt: 1, updatedAt: 1 });
    writeLoopRecord(dir, { id: "loop-two", kind: "ralph", objective: "second", status: "running", iteration: 1, maxIterations: 3, verifyGate: false, startedAt: 2, updatedAt: 2 });
    const { binPath } = createMockOmpBin(dir);
    const socketPath = join(dir, "daemon.sock");
    const daemon = new OmpZshDaemon({ shellPid: process.pid, cwd: dir, socketPath, statusPath: join(dir, "status"), ompBin: binPath, reapIntervalMs: 0 });
    await daemon.start();
    cleanups.push(() => daemon.shutdown("scoped_stop"));
    const conn = await DaemonConnection.connect(socketPath);
    cleanups.push(() => conn.close());
    const target = targetFromSnapshot(daemon.state.getSnapshot());
    const stop = await conn.request({ type: "orch_stop", workflowId: "loop-one", target });
    expect(stop.ok).toBe(true);
    expect(readLoopRecord(dir, "loop-one")?.status).toBe("stopped");
    expect(readLoopRecord(dir, "loop-two")?.status).toBe("running");
    const stale = await conn.request({ type: "orch_stop", workflowId: "loop-two", target: { ...target!, sessionId: "wrong-session" } });
    expect(stale.ok).toBe(false);
    expect(stale.code).toBe("stale_target");
    expect(readLoopRecord(dir, "loop-two")?.status).toBe("running");
  });

  test("paused goal retains its owner through settling and only the current snapshot can resume it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-goal-pause-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { binPath } = createMockOmpBin(dir);
    const socketPath = join(dir, "daemon.sock");
    const daemon = new OmpZshDaemon({ shellPid: process.pid, cwd: dir, socketPath, statusPath: join(dir, "status"), ompBin: binPath, reapIntervalMs: 0 });
    await daemon.start();
    cleanups.push(() => daemon.shutdown("pause_goal"));
    const conn = await DaemonConnection.connect(socketPath);
    cleanups.push(() => conn.close());
    await conn.request({ type: "subscribe", role: "watch" });
    const initial = targetFromSnapshot(daemon.state.getSnapshot());
    const goalEnd = new Promise<void>((resolve) => {
      const off = conn.onFrame((f) => { if (f.type === "turn_ended") { off(); resolve(); } });
    });
    const created = await conn.request({ type: "goal", op: "create", objective: "pause-me", spawn: { cwd: dir }, target: initial });
    expect(created.ok).toBe(true);
    const active = targetFromSnapshot(daemon.state.getSnapshot());
    expect(daemon.state.getSnapshot().status).toBe("running");
    const badge = spawnSync("sh", [STARSHIP_SCRIPT, "--todo"], {
      encoding: "utf8", env: { PATH: process.env.PATH, NO_COLOR: "1", OMP_ZSH_SESSION_ID: "sess-mock-1234", OMP_ZSH_DAEMON_STATUS_FILE: join(dir, "status") },
    });
    expect(badge.stdout.trim()).toBe("π ⟳ ◎ goal");
    const paused = await conn.request({ type: "goal", op: "pause", target: active });
    expect(paused.ok).toBe(true);
    expect(daemon.state.getSnapshot().orchestration?.status).toBe("paused");
    await goalEnd;
    const pausedSnapshot = daemon.state.getSnapshot();
    expect(pausedSnapshot.status).toBe("idle");
    expect(pausedSnapshot.orchestration?.status).toBe("paused");
    const denied = await conn.request({ type: "submit", prompt: "unowned turn", target: targetFromSnapshot(pausedSnapshot) });
    expect(denied.ok).toBe(false);
    expect(denied.code).toBe("busy");
    const resumed = await conn.request({ type: "goal", op: "resume", target: targetFromSnapshot(pausedSnapshot) });
    expect(resumed.ok).toBe(true);
    const complete = new Promise<void>((resolve) => {
      const off = conn.onFrame((f) => { if (f.type === "turn_ended") { off(); resolve(); } });
    });
    await complete;
    expect(daemon.state.getSnapshot().status).toBe("idle");
    expect(daemon.state.getSnapshot().orchestration).toBeUndefined();
  });

  test("serializes launch admission and rejects stale targets for turns, controls and session switches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-target-race-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { binPath } = createMockOmpBin(dir);
    const socketPath = join(dir, "daemon.sock");
    const daemon = new OmpZshDaemon({ shellPid: process.pid, cwd: dir, socketPath, statusPath: join(dir, "status"), ompBin: binPath, reapIntervalMs: 0 });
    await daemon.start();
    cleanups.push(() => daemon.shutdown("target_race"));
    const conn = await DaemonConnection.connect(socketPath);
    cleanups.push(() => conn.close());
    await conn.request({ type: "subscribe", role: "watch" });
    const initial = targetFromSnapshot(daemon.state.getSnapshot());
    expect(initial).toBeDefined();
    const first = conn.request({ type: "submit", prompt: "slow-turn", spawn: { cwd: dir }, target: initial });
    const second = conn.request({ type: "submit", prompt: "must not start twice", spawn: { cwd: dir }, target: initial });
    const [a, b] = await Promise.all([first, second]);
    expect(a.ok).not.toBe(b.ok);
    expect([a.code, b.code].find((code) => code !== undefined && !["busy", "stale_target"].includes(code))).toBeUndefined();
    expect(readFileSync(join(dir, "spawn-count.txt"), "utf8").trim().split("\n")).toHaveLength(1);
    const running = daemon.state.getSnapshot();
    const current = targetFromSnapshot(running)!;
    const oldSteer = await conn.request({ type: "steer", message: "stale", target: initial });
    expect(oldSteer.ok).toBe(false);
    expect(oldSteer.code).toBe("stale_target");
    const oldQueue = await conn.request({ type: "follow_up", message: "stale queue", target: initial });
    expect(oldQueue.ok).toBe(false);
    expect(oldQueue.code).toBe("stale_target");
    const oldAbort = await conn.request({ type: "abort", target: { ...current, promptId: "old-prompt" } });
    expect(oldAbort.ok).toBe(false);
    expect(oldAbort.code).toBe("stale_target");
    const deniedSync = await conn.request({ type: "sync_session", sessionId: "other-session", target: { ...current, sessionId: "other-session" } });
    expect(deniedSync.ok).toBe(false);
    expect(deniedSync.code).toBe("stale_target");
    const deniedLoop = await conn.request({ type: "orch_start", kind: "ralph", objective: "another loop", target: current });
    expect(deniedLoop.ok).toBe(false);
    expect(deniedLoop.code).toBe("busy");
    const ended = new Promise<Extract<DaemonServerFrame, { type: "turn_ended" }>>((resolve) => {
      const off = conn.onFrame((frame) => { if (frame.type === "turn_ended") { off(); resolve(frame); } });
    });
    const stopped = await conn.request({ type: "abort", target: current });
    expect(stopped.ok).toBe(true);
    await ended;
    const completedTarget = targetFromSnapshot(daemon.state.getSnapshot())!;
    const lateAbort = await conn.request({ type: "abort", target: { ...completedTarget, promptId: current.promptId } });
    expect(lateAbort.ok).toBe(false);
    expect(lateAbort.code).toBe("stale_target");
  });

  test("an omitted session resumes after detach, but never after :new clears a previously resumed child", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-detach-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const argsLog = join(dir, "spawn-args.log");
    const mockOmp = join(dir, "mock-omp-resume.sh");
    writeFileSync(
      mockOmp,
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(argsLog)}
session="sess-detached-$(wc -l < ${JSON.stringify(argsLog)} | tr -d ' ')"
while (( $# )); do
  if [[ "$1" == --resume ]]; then session=$2; break; fi
  shift
done
printf '{"type":"ready","supportedProtocolVersions":[2]}\\n'
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":"\\([^"]*\\)".*/\\1/p')
  if [[ "$line" == *'"type":"get_state"'* ]]; then
    printf '{"type":"response","id":"%s","command":"get_state","success":true,"data":{"sessionId":"%s","sessionFile":"%s/%s.jsonl","isStreaming":false,"isSettled":true,"todoPhases":[],"queuedMessages":{"steering":[],"followUp":[],"liveSteered":0}}}\\n' "$id" "$session" ${JSON.stringify(dir)} "$session"
  elif [[ "$line" == *'"type":"prompt"'* ]]; then
    printf '{"type":"response","id":"%s","command":"prompt","success":true,"data":{"agentInvoked":true}}\\n' "$id"
    printf '{"type":"prompt_result","id":"%s","status":"completed","sessionSettled":true}\\n' "$id"
  fi
done
`,
      "utf8",
    );
    chmodSync(mockOmp, 0o755);

    const socketPath = join(dir, "shell.sock");
    const statusPath = join(dir, "shell.status");
    const daemon = new OmpZshDaemon({
      shellPid: process.pid,
      cwd: dir,
      socketPath,
      statusPath,
      ompBin: mockOmp,
      reapIntervalMs: 0,
    });
    await daemon.start();
    const conn = await DaemonConnection.connect(socketPath);
    try {
      const waitDone = () =>
        new Promise<void>((resolve) => {
          const unsub = conn.onFrame((f) => {
            if (f.type === "turn_ended" && f.sessionSettled) {
              unsub();
              resolve();
            }
          });
        });
      await conn.request({ type: "subscribe", role: "attach" });

      // Turn 1: cold start with no sessionId -> omp allocates sess-detached-1
      const d1 = waitDone();
      const r1 = await conn.request({ type: "submit", prompt: "turn 1", spawn: { cwd: dir } });
      expect(r1.ok).toBe(true);
      await d1;

      // Turn 2: simulate post-Alt-B submit where shell didn't pass sessionId AND ran a shell command (termContextEnv forces restart)
      const d2 = waitDone();
      const r2 = await conn.request({
        type: "submit",
        prompt: "turn 2",
        spawn: {
          cwd: dir,
          termContextEnv: { _OMP_ZSH_TERM_COMMANDS: "ls" },
        },
      });
      expect(r2.ok).toBe(true);
      await d2;

      const spawns = readFileSync(argsLog, "utf8").trim().split("\n");
      expect(spawns.length).toBe(2);
      expect(spawns[0]).not.toContain("--resume");
      expect(spawns[1]).toContain("--resume sess-detached-1");
      expect(daemon.state.getSnapshot().sessionId).toBe("sess-detached-1");

      const reset = await conn.request({ type: "sync_session", sessionId: "", cwd: dir });
      expect(reset.ok).toBe(true);
      expect(daemon.state.getSnapshot().sessionId).toBeUndefined();
      const fresh = waitDone();
      expect((await conn.request({ type: "submit", prompt: "new conversation", spawn: { cwd: dir } })).ok).toBe(true);
      await fresh;
      expect(daemon.state.getSnapshot()).toMatchObject({
        sessionId: "sess-detached-3", sessionFile: join(dir, "sess-detached-3.jsonl"),
      });
    } finally {
      conn.close();
      await daemon.shutdown("test_end");
    }
  });

  test("acquire_lease with empty sessionId clears daemon session state after :delete, and plugin wraps :delete/:handoff with lease handoff", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-lease-clear-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const { binPath } = createMockOmpBin(dir);
    const socketPath = join(dir, "shell.sock");
    const statusPath = join(dir, "shell.status");
    const daemon = new OmpZshDaemon({
      shellPid: process.pid,
      cwd: dir,
      socketPath,
      statusPath,
      ompBin: binPath,
      reapIntervalMs: 0,
    });
    await daemon.start();
    const conn = await DaemonConnection.connect(socketPath);
    try {
      await conn.request({
        type: "sync_session",
        sessionId: "sess-to-delete",
        sessionFile: join(dir, "sess-to-delete.jsonl"),
        cwd: dir,
      });
      expect(daemon.state.getSnapshot().sessionId).toBe("sess-to-delete");

      const rel = await conn.request({ type: "release_lease" });
      expect(rel.ok).toBe(true);
      expect(daemon.state.getSnapshot().status).toBe("tui_lease");

      // Simulate re-acquiring after active session was deleted (empty sessionId)
      const acq = await conn.request({
        type: "acquire_lease",
        sessionId: "",
        sessionFile: "",
        cwd: dir,
      });
      expect(acq.ok).toBe(true);
      expect(daemon.state.getSnapshot().status).toBe("idle");
      expect(daemon.state.getSnapshot().sessionId).toBeUndefined();
      expect(daemon.state.getSnapshot().sessionFile).toBeUndefined();
    } finally {
      conn.close();
      await daemon.shutdown("test_end");
    }

    const pluginSrc = readFileSync(PLUGIN_FILE, "utf8");
    expect(pluginSrc).toContain("_omp_zsh_daemon_with_lease_released()");
    expect(pluginSrc).toContain('_omp_zsh_daemon_with_lease_released bun "$cli" session-delete');
    expect(pluginSrc).toContain('_omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${ho_args[@]}"');
    expect(pluginSrc).toContain('_omp_zsh_daemon_with_lease_released bun "$cli" sessions-pick');
    expect(pluginSrc).toContain('_omp_zsh_daemon_with_lease_released bun "$cli" session-clear');
  });

  test("daemon automatically retries transient 429 prompt_result with backoff and supports abort during wait", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-daemon-retry-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const promptsLog = join(dir, "prompts.log");
    const mockOmp = join(dir, "mock-omp-retry.mjs");
    writeFileSync(
      mockOmp,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = ${JSON.stringify(promptsLog)};
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let count = 0;
emit({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "negotiate_protocol") {
    emit({ id: cmd.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
    return;
  }
  if (cmd.type === "set_subagent_subscription") {
    emit({ id: cmd.id, type: "response", command: "set_subagent_subscription", success: true, data: { level: cmd.level } });
    return;
  }
  if (cmd.type === "get_state") {
    emit({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-d-retry", isStreaming: false, isSettled: true } });
    return;
  }
  if (cmd.type === "set_model") {
    appendFileSync(logPath, "model:" + cmd.provider + "/" + cmd.modelId + ":" + cmd.thinkingLevel + "\\n");
    emit({ id: cmd.id, type: "response", command: "set_model", success: cmd.modelId !== "missing", error: "Model not found" });
    return;
  }
  if (cmd.type === "prompt") {
    count++;
    appendFileSync(logPath, cmd.message + "\\n");
    emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    if (cmd.message === "abort-during-wait") {
      emit({
        type: "prompt_result",
        id: cmd.id,
        status: "error",
        error: { message: "429 Too Many Requests (Retry-After: 60)", retryable: true },
        sessionSettled: true,
      });
      return;
    }
    if (count === 1) {
      emit({
        type: "prompt_result",
        id: cmd.id,
        status: "error",
        error: { message: "Busy", httpStatus: 503, retryable: true },
        sessionSettled: true,
      });
      // OMP 19.8.9 emits this before the daemon receives its final get_state response.
      emit({ type: "session_settled" });
    } else {
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Daemon retry ok" } });
      emit({ type: "prompt_result", id: cmd.id, status: "completed", sessionSettled: true });
    }
  }
});
`,
      "utf8",
    );
    chmodSync(mockOmp, 0o755);

    const socketPath = join(dir, "shell.sock");
    const statusPath = join(dir, "shell.status");
    const daemon = new OmpZshDaemon({
      shellPid: process.pid,
      cwd: dir,
      socketPath,
      statusPath,
      ompBin: mockOmp,
      reapIntervalMs: 0,
      env: {
        ...process.env,
        OMP_ZSH_AUTO_RETRY: "1",
        OMP_ZSH_RETRY_BASE_WAIT: "1",
        OMP_ZSH_RETRY_MAX_WAIT: "60",
        OMP_ZSH_RETRY_MAX_ATTEMPTS: "3",
      },
    });
    await daemon.start();
    const conn = await DaemonConnection.connect(socketPath);
    try {
      await conn.request({ type: "subscribe", role: "attach" });

      // Case 1: transient 503 auto-retries and completes on attempt 2
      const waitTurn = () =>
        new Promise<{ status: string }>((resolve) => {
          const unsub = conn.onFrame((f) => {
            if (f.type === "turn_ended" && f.sessionSettled) {
              unsub();
              resolve({ status: f.status });
            }
          });
        });
      const t1 = waitTurn();
      const r1 = await conn.request({ type: "submit", prompt: "hello", spawn: { cwd: dir, model: "one/primary", fallbackModels: ["two/backup:high"] } });
      expect(r1.ok).toBe(true);
      const ended1 = await t1;
      expect(ended1.status).toBe("completed");
      expect(readFileSync(promptsLog, "utf8").trim().split("\n")).toEqual(["hello", "model:two/backup:high", "hello"]);
      const rejected = await conn.request({ type: "submit", prompt: "must not run", spawn: { cwd: dir, model: "two/missing" } });
      expect(rejected.ok).toBe(false);
      expect(rejected.error).toContain("Model not found");
      expect(readFileSync(promptsLog, "utf8")).not.toContain("must not run");

      // Case 2: abort cancels an active 60s retry backoff immediately
      let retryLabel = "";
      const waitRetryLabel = new Promise<void>((resolve) => {
        const unsub = conn.onFrame((f) => {
          if (f.type === "state_update" && f.snapshot.activityLabel.startsWith("Retrying")) {
            retryLabel = f.snapshot.activityLabel;
            unsub();
            resolve();
          }
        });
      });
      const t2 = waitTurn();
      const r2 = await conn.request({ type: "submit", prompt: "abort-during-wait", spawn: { cwd: dir } });
      expect(r2.ok).toBe(true);
      await waitRetryLabel;
      expect(retryLabel).toContain("1m");
      expect(retryLabel).toContain("429 Too Many Requests");
      const abortRes = await conn.request({ type: "abort" });
      expect(abortRes.ok).toBe(true);
      const ended2 = await t2;
      expect(ended2.status).toBe("aborted");
      expect(daemon.state.getSnapshot().status).toBe("idle");
    } finally {
      conn.close();
      await daemon.shutdown("test_end");
    }
  });

  test("warm daemon handoff reuses resident omp child without cold respawn or client timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-zsh-warm-handoff-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const spawnLog = join(dir, "spawns.log");
    const mockOmp = join(dir, "mock-omp-handoff.mjs");
    const brief = join(dir, "warm brief.log");
    writeFileSync(
      mockOmp,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) { console.log("omp/19.8.11"); process.exit(0); }
appendFileSync(${JSON.stringify(spawnLog)}, "spawn\\n");
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "negotiate_protocol") {
    emit({ id: cmd.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
    return;
  }
  if (cmd.type === "set_subagent_subscription") {
    emit({ id: cmd.id, type: "response", command: "set_subagent_subscription", success: true, data: { level: cmd.level } });
    return;
  }
  if (cmd.type === "get_state") {
    emit({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-warm-1", isStreaming: false, isSettled: true } });
    return;
  }
  if (cmd.type === "prompt") {
    emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    emit({ type: "prompt_result", id: cmd.id, status: "completed", sessionSettled: true });
    return;
  }
  if (cmd.type === "handoff" && cmd.local && cmd.customInstructions === undefined) {
    const savedPath = ${JSON.stringify(brief)};
    appendFileSync(savedPath, "local\\n");
    emit({ id: cmd.id, type: "response", command: "handoff", success: true, data: { savedPath } });
    return;
  }
  if (cmd.type === "handoff") {
    setTimeout(() => {
      emit({ id: cmd.id, type: "response", command: "handoff", success: true, data: { instructions: cmd.customInstructions || "" } });
    }, 80);
  }
});
`,
      "utf8",
    );
    chmodSync(mockOmp, 0o755);

    const socketPath = join(dir, "shell.sock");
    const statusPath = join(dir, "shell.status");
    const daemon = new OmpZshDaemon({
      shellPid: process.pid,
      cwd: dir,
      socketPath,
      statusPath,
      ompBin: mockOmp,
      reapIntervalMs: 0,
    });
    await daemon.start();
    const conn = await DaemonConnection.connect(socketPath);
    try {
      const pingRes = await conn.request({ type: "ping" });
      expect(pingRes.ok).toBe(true);
      expect(pingRes.data?.capabilities).toContain("handoff");

      await conn.request({ type: "subscribe", role: "attach" });
      const doneTurn = new Promise<void>((resolve) => {
        const unsub = conn.onFrame((f) => {
          if (f.type === "turn_ended" && f.sessionSettled) {
            unsub();
            resolve();
          }
        });
      });
      await conn.request({ type: "submit", prompt: "warm up", spawn: { cwd: dir } });
      await doneTurn;

      // Run warm handoff over the same resident child (timeoutMs=0 = no artificial client timeout)
      const hoRes = await conn.request(
        { type: "handoff", customInstructions: "focus on tests", spawn: { cwd: dir, sessionId: "sess-warm-1" } },
        0,
      );
      expect(hoRes.ok).toBe(true);
      expect((hoRes.data?.data as Record<string, unknown>)?.instructions).toBe("focus on tests");
      const local = { type: "handoff", local: true, spawn: { cwd: dir, sessionId: "sess-warm-1" } } as const;
      const stale = await conn.request({ ...local, spawn: { sessionId: "other" } });
      expect(stale.ok).toBe(false);
      expect((await conn.request({ ...local, customInstructions: "focus" })).ok).toBe(false);
      expect(existsSync(brief)).toBe(false);

      const save = Bun.spawn([
        process.execPath, join(REPO_ROOT, "src/daemon/client.ts"), "handoff", "--socket", socketPath,
        "--session", "sess-warm-1", "--cwd", tmpdir(), "--model", "other/model", "--", "--local",
      ], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      expect(await save.exited).toBe(0);
      expect(await new Response(save.stdout).text()).toBe(`${brief}\n`);
      expect(daemon.state.getSnapshot().sessionId).toBe("sess-warm-1");
      expect(readFileSync(spawnLog, "utf8").trim().split("\n")).toHaveLength(1);

      // A version check of a replacement executable cannot vouch for the old child.
      writeFileSync(mockOmp, "\n// replaced", { flag: "a" });
      const replaced = await conn.request(local);
      expect(replaced.ok).toBe(false);
      if (!replaced.ok) expect(replaced.error).toContain("Restart the daemon");
      expect(readFileSync(brief, "utf8")).toBe("local\n");
    } finally {
      conn.close();
      await daemon.shutdown("test_end");
    }
  });

  test("InlinePromptSession repaints steer prompt cleanly beneath incoming turn lines and handles wrap/escape/cancel", async () => {
    const { EventEmitter } = await import("node:events");
    const fakeIn = Object.assign(new EventEmitter(), {
      rawModes: [] as boolean[],
      setRawMode(mode: boolean) {
        this.rawModes.push(mode);
      },
      pause() {},
      resume() {},
    });
    const writes: string[] = [];
    const fakeOut = {
      columns: 50,
      write(chunk: string) {
        writes.push(chunk);
      },
    };

    const session = new InlinePromptSession({ ttyIn: fakeIn, ttyOut: fakeOut });
    // User types partial text
    fakeIn.emit("data", Buffer.from("check parser"));
    expect(session.getText()).toBe("check parser");

    // Arrow key escape sequence must NOT cancel the prompt
    fakeIn.emit("data", Buffer.from("\x1b[A"));
    expect(session.isOpen()).toBe(true);
    expect(session.getText()).toBe("check parser");

    // New turn line arrives while composing -> prompt clears, output prints, prompt immediately repaints with text intact!
    writes.length = 0;
    session.withOutput(() => {
      writes.push("  ↳ read  src/foo.ts\n");
    });
    expect(writes[0]).toBe("\r\x1b[J");
    expect(writes[1]).toBe("  ↳ read  src/foo.ts\n");
    expect(writes[2]).toContain("steer (+queue, ;btw, Esc cancel)> ");
    expect(writes[2]).toContain("check parser");

    // Long wrapped text (>50 cols) moves cursor up before clearing on next output
    fakeIn.emit("data", Buffer.from(" and also verify edge cases in daemon"));
    writes.length = 0;
    session.withOutput(() => {
      writes.push("Assistant line\n");
    });
    expect(writes[0]).toMatch(/^\x1b\[\d+A$/);
    expect(writes[1]).toBe("\r\x1b[J");
    expect(writes[2]).toBe("Assistant line\n");
    expect(writes[3]).toContain("check parser and also verify edge cases in daemon");

    // Submit with Enter
    fakeIn.emit("data", Buffer.from("\r"));
    const res = await session.promise;
    expect(res).toEqual({ mode: "steer", text: "check parser and also verify edge cases in daemon" });
    expect(session.isOpen()).toBe(false);
    expect(fakeIn.rawModes).toEqual([true, false]);

    // Cancel mid-typing (e.g. when turn_ended arrives) clears cleanly and resolves null
    const s2 = new InlinePromptSession({ ttyIn: fakeIn, ttyOut: fakeOut });
    fakeIn.emit("data", Buffer.from("+ queued msg"));
    expect(s2.getText()).toBe("+ queued msg");
    s2.cancel();
    expect(await s2.promise).toBeNull();
    expect(s2.isOpen()).toBe(false);
  });
});
