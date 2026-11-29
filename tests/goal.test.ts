import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildGoalConfigYaml,
  buildGoalOmpArgs,
  formatGoalCompletionBanner,
  formatGoalDuration,
  formatGoalStatus,
  formatGoalTokens,
  formatGoalTurnBanner,
  parseGoalArgs,
  parseTokenBudget,
} from "../src/goal.ts";
import { ENV_TERM_COMMANDS } from "../src/term-context.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase-1 foreground :goal helpers and RPC lifecycle", () => {
  test("parseTokenBudget supports integers, separators, and k/m suffixes", () => {
    expect(parseTokenBudget("50000")).toBe(50000);
    expect(parseTokenBudget("50_000")).toBe(50000);
    expect(parseTokenBudget("50,000")).toBe(50000);
    expect(parseTokenBudget("50k")).toBe(50000);
    expect(parseTokenBudget("2.5K")).toBe(2500);
    expect(parseTokenBudget("1m")).toBe(1_000_000);
    expect(parseTokenBudget("1.5M")).toBe(1_500_000);

    expect(parseTokenBudget("0")).toBeNull();
    expect(parseTokenBudget("-100")).toBeNull();
    expect(parseTokenBudget("abc")).toBeNull();
    expect(parseTokenBudget("")).toBeNull();
  });

  test("parseGoalArgs handles subcommands, budgets, apostrophes, and errors", () => {
    expect(parseGoalArgs(["--session", "sess-1"]).op).toBe("get");
    expect(parseGoalArgs(["--", "status"]).op).toBe("get");
    expect(parseGoalArgs(["--", "resume"]).op).toBe("resume");
    expect(parseGoalArgs(["--", "pause"]).op).toBe("pause");
    expect(parseGoalArgs(["--", "drop", "-y"])).toMatchObject({ op: "drop", yes: true });
    expect(parseGoalArgs(["--", "help"]).op).toBe("help");
    expect(parseGoalArgs(["--", "--help"]).op).toBe("help");

    const create1 = parseGoalArgs([
      "--session",
      "sess-1",
      "--model",
      "anthropic/claude-sonnet-4:high",
      "--",
      "--budget",
      "50k",
      "don't",
      "break",
      "auth",
      "tests",
    ]);
    expect(create1).toMatchObject({
      op: "create",
      sessionId: "sess-1",
      model: "anthropic/claude-sonnet-4:high",
      tokenBudget: 50000,
      objective: "don't break auth tests",
    });

    const create2 = parseGoalArgs(["--", "start", "fix", "lint", "-b", "1.5m"]);
    expect(create2).toMatchObject({
      op: "create",
      objective: "fix lint",
      tokenBudget: 1_500_000,
    });

    const create3 = parseGoalArgs(["--", "--budget=25k", "investigate", "memory", "leak"]);
    expect(create3).toMatchObject({
      op: "create",
      objective: "investigate memory leak",
      tokenBudget: 25000,
    });

    expect(parseGoalArgs(["--", "--budget", "bogus", "task"]).op).toBe("error");
    expect(parseGoalArgs(["--", "--budget"]).op).toBe("error");
    expect(parseGoalArgs(["--", "start"]).op).toBe("error");
  });

  test("buildGoalOmpArgs injects --config overlay and forwards session/model/tier/dirs/ext flags", () => {
    const inv = parseGoalArgs([
      "--session",
      "abc123",
      "--model",
      "openai/gpt-5:medium",
      "--service-tier",
      "priority",
      "--approval-mode",
      "write",
      "--add-dir",
      "/extra/one",
      "--allow-home",
      "--",
      "ship",
      "it",
    ]);
    const cmd = buildGoalOmpArgs(inv, "/tmp/goal-rpc.yml", {
      [ENV_TERM_COMMANDS]: "echo hi",
    });
    expect(cmd).toContain("--mode");
    expect(cmd).toContain("rpc");
    expect(cmd).toContain("--config");
    expect(cmd).toContain("/tmp/goal-rpc.yml");
    expect(cmd).toContain("--resume");
    expect(cmd).toContain("abc123");
    expect(cmd).toContain("--model");
    expect(cmd).toContain("openai/gpt-5");
    expect(cmd).toContain("--thinking");
    expect(cmd).toContain("medium");
    expect(cmd).toContain("--service-tier");
    expect(cmd).toContain("priority");
    expect(cmd).toContain("--approval-mode");
    expect(cmd).toContain("write");
    expect(cmd).toContain("--add-dir");
    expect(cmd).toContain("/extra/one");
    expect(cmd).toContain("--allow-home");
    expect(cmd).toContain("-e");

    // Control op `get` does NOT attach term-context extension
    const getInv = parseGoalArgs(["--session", "abc123", "--", "status"]);
    const getCmd = buildGoalOmpArgs(getInv, undefined, { [ENV_TERM_COMMANDS]: "echo hi" });
    expect(getCmd).not.toContain("-e");
    expect(getCmd).not.toContain("--config");

    expect(buildGoalConfigYaml()).toContain("continuationModes:");
    expect(buildGoalConfigYaml()).toContain("- rpc");
  });

  test("status, turn, and completion formatters display usage, remaining budget, and duration", () => {
    expect(formatGoalTokens(950)).toBe("950");
    expect(formatGoalTokens(12400)).toBe("12.4k");
    expect(formatGoalTokens(1_250_000)).toBe("1.25M");
    expect(formatGoalDuration(45)).toBe("45s");
    expect(formatGoalDuration(125)).toBe("2m 5s");
    expect(formatGoalDuration(3660)).toBe("1h 1m");

    expect(formatGoalStatus(null, null, false)).toContain("No goal in the current session");

    const pausedOut = formatGoalStatus(
      {
        objective: "Fix all tests",
        status: "paused",
        tokensUsed: 12500,
        tokenBudget: 50000,
        timeUsedSeconds: 90,
      },
      { enabled: false, mode: "paused" },
      false,
    );
    expect(pausedOut).toContain("Goal: Fix all tests");
    expect(pausedOut).toContain("[paused]");
    expect(pausedOut).toContain("12.5k / 50.0k tokens (25%)");
    expect(pausedOut).toContain("Remaining: 37.5k tokens");
    expect(pausedOut).toContain(":goal resume");

    expect(formatGoalTurnBanner(2, { objective: "x", status: "active", tokensUsed: 8000, tokenBudget: 40000 }, false)).toContain(
      "Goal turn 2 · 8.0k / 40.0k tokens (20%)",
    );
    expect(formatGoalCompletionBanner({ objective: "Fix tests", status: "complete", tokensUsed: 20000 }, false, false)).toContain(
      "✓ Goal completed: Fix tests (20.0k tokens)",
    );
    expect(formatGoalCompletionBanner({ objective: "Fix tests", status: "paused", tokensUsed: 5000 }, true, false)).toContain(
      "⏸ Goal paused",
    );
    expect(formatGoalCompletionBanner({ objective: "Fix tests", status: "budget-limited", tokensUsed: 50000, tokenBudget: 50000 }, false, false)).toContain(
      "token budget reached",
    );
  });

  test("foreground :goal streams multi-turn autonomous completion, injects --config rpc overlay, and persists state-file", async () => {
    const dir = makeTempDir("omp-zsh-goal-e2e-");
    const stateFile = join(dir, "goal.state");
    const logFile = join(dir, "mock-rpc.log");
    const mockBin = join(dir, "mock-omp");

    // Mock omp --mode rpc script that verifies --config YAML and runs a 2-turn autonomous goal
    writeFileSync(
      mockBin,
      `#!/usr/bin/env bun
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const cfgIdx = args.indexOf("--config");
const cfgPath = cfgIdx !== -1 ? args[cfgIdx + 1] : "";
const cfgContent = cfgPath ? readFileSync(cfgPath, "utf8") : "";
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: "boot", args, cfgContent }) + "\\n");

const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
send({ type: "ready", supportedProtocolVersions: [1, 2] });

const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: "req", req }) + "\\n");
    if (req.type === "negotiate_protocol") {
      send({ id: req.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
    } else if (req.type === "goal" && req.op === "create") {
      const g = { id: "g1", objective: req.objective, status: "active", tokensUsed: 0, tokenBudget: req.token_budget };
      send({ id: req.id, type: "response", command: "goal", success: true, data: { goal: g, state: { enabled: true, mode: "active", goal: g } } });
      // Turn 1
      send({ type: "agent_start" });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Turn 1 progress.\\n" } });
      send({ type: "goal_updated", goal: { ...g, tokensUsed: 12000 }, state: { enabled: true, mode: "active", goal: { ...g, tokensUsed: 12000 } } });
      send({ type: "agent_end", messages: [] });
      // Autonomous Turn 2
      send({ type: "agent_start" });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Turn 2 complete.\\n" } });
      const doneGoal = { ...g, status: "complete", tokensUsed: 25000, timeUsedSeconds: 18 };
      send({ type: "goal_updated", goal: doneGoal, state: { enabled: false, mode: "exiting", goal: doneGoal } });
      send({ type: "agent_end", messages: [] });
      send({ type: "session_settled" });
    } else if (req.type === "goal" && req.op === "get") {
      const doneGoal = { id: "g1", objective: "Ship Phase 1", status: "complete", tokensUsed: 25000, tokenBudget: 50000, timeUsedSeconds: 18 };
      send({ id: req.id, type: "response", command: "goal", success: true, data: { goal: doneGoal, state: { enabled: false, goal: doneGoal } } });
    } else if (req.type === "get_state") {
      send({
        id: req.id,
        type: "response",
        command: "get_state",
        success: true,
        data: {
          sessionId: "01a2goal-0000-4000-8000-000000000001",
          sessionFile: "/tmp/01a2goal.jsonl",
          model: { provider: "anthropic", id: "claude-sonnet-4" },
          thinkingLevel: "high",
        },
      });
    }
  }
}
`,
      "utf8",
    );
    chmodSync(mockBin, 0o755);

    const goalScript = resolve(import.meta.dir, "../src/goal.ts");
    const proc = Bun.spawnSync(
      ["bun", goalScript, "--omp-bin", mockBin, "--state-file", stateFile, "--", "--budget", "50k", "Ship", "Phase", "1"],
      { stdout: "pipe", stderr: "pipe" },
    );

    expect(proc.exitCode).toBe(0);
    const stdout = proc.stdout.toString();
    const stderr = proc.stderr.toString();
    expect(stdout).toContain("Turn 1 progress.");
    expect(stdout).toContain("Turn 2 complete.");
    expect(stderr).toContain("✓ Goal completed: Ship Phase 1");
    expect(stderr).toContain("25.0k / 50.0k tokens (50%)");

    // Verify state file persisted session & model
    expect(existsSync(stateFile)).toBe(true);
    const stateContent = readFileSync(stateFile, "utf8");
    expect(stateContent).toContain("OMP_ZSH_SESSION_ID='01a2goal-0000-4000-8000-000000000001'");
    expect(stateContent).toContain("OMP_ZSH_MODEL='anthropic/claude-sonnet-4:high'");

    // Verify mock saw the --config overlay with `rpc` and exact goal create payload, and temp config was cleaned up
    const logs = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, any>);
    const boot = logs.find((l) => l.event === "boot")!;
    expect(boot.cfgContent).toContain("continuationModes:");
    expect(boot.cfgContent).toContain("- rpc");
    const cfgIdx = boot.args.indexOf("--config");
    expect(existsSync(boot.args[cfgIdx + 1])).toBe(false);

    const createReq = logs.find((l) => l.event === "req" && l.req.type === "goal" && l.req.op === "create")!;
    expect(createReq.req).toMatchObject({
      type: "goal",
      op: "create",
      objective: "Ship Phase 1",
      token_budget: 50000,
    });
  });

  test("SIGINT during foreground :goal aborts turn, sends goal pause, persists state, and exits 130", async () => {
    const dir = makeTempDir("omp-zsh-goal-sigint-");
    const stateFile = join(dir, "goal.state");
    const logFile = join(dir, "mock-rpc.log");
    const mockBin = join(dir, "mock-omp");

    writeFileSync(
      mockBin,
      `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
send({ type: "ready", supportedProtocolVersions: [2] });

const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(req) + "\\n");
    if (req.type === "negotiate_protocol") {
      send({ id: req.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
    } else if (req.type === "goal" && req.op === "create") {
      const g = { id: "g2", objective: req.objective, status: "active", tokensUsed: 1000 };
      send({ id: req.id, type: "response", command: "goal", success: true, data: { goal: g, state: { enabled: true, goal: g } } });
      send({ type: "agent_start" });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "WORKING_SIGNAL\\n" } });
    } else if (req.type === "abort") {
      send({ id: req.id, type: "response", command: "abort", success: true });
    } else if (req.type === "goal" && req.op === "pause") {
      const g = { id: "g2", objective: "Long task", status: "paused", tokensUsed: 3200 };
      send({ id: req.id, type: "response", command: "goal", success: true, data: { goal: g, state: { enabled: false, goal: g } } });
    } else if (req.type === "get_state") {
      send({
        id: req.id,
        type: "response",
        command: "get_state",
        success: true,
        data: { sessionId: "01a2paus-0000-4000-8000-000000000002", sessionFile: "/tmp/01a2paus.jsonl" },
      });
    }
  }
}
`,
      "utf8",
    );
    chmodSync(mockBin, 0o755);

    const goalScript = resolve(import.meta.dir, "../src/goal.ts");
    const proc = Bun.spawn(
      ["bun", goalScript, "--omp-bin", mockBin, "--state-file", stateFile, "--", "Long", "task"],
      { stdout: "pipe", stderr: "pipe" },
    );

    // Wait until turn 1 starts streaming, then send SIGINT
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    let stdout = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      stdout += dec.decode(value, { stream: true });
      if (stdout.includes("WORKING_SIGNAL")) {
        proc.kill("SIGINT");
        break;
      }
    }
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      stdout += dec.decode(value, { stream: true });
    }
    const exitCode = await proc.exited;
    const stderr = await new Response(proc.stderr).text();

    expect(exitCode).toBe(130);
    expect(stderr).toContain("⏸ Goal paused");
    expect(stderr).toContain(":goal resume");
    expect(readFileSync(stateFile, "utf8")).toContain("OMP_ZSH_SESSION_ID='01a2paus-0000-4000-8000-000000000002'");

    const reqs = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, any>);
    expect(reqs.some((r) => r.type === "abort")).toBe(true);
    expect(reqs.some((r) => r.type === "goal" && r.op === "pause")).toBe(true);
  });

  test("control ops (status, drop -y) and missing-session guards behave cleanly", () => {
    const goalScript = resolve(import.meta.dir, "../src/goal.ts");

    // No session + status -> friendly message, exit 0
    const noSessStatus = Bun.spawnSync(["bun", goalScript, "--", "status"], { stdout: "pipe", stderr: "pipe" });
    expect(noSessStatus.exitCode).toBe(0);
    expect(noSessStatus.stdout.toString()).toContain("No goal in the current session");

    // No session + resume -> error, exit 1
    const noSessResume = Bun.spawnSync(["bun", goalScript, "--", "resume"], { stdout: "pipe", stderr: "pipe" });
    expect(noSessResume.exitCode).toBe(1);
    expect(noSessResume.stderr.toString()).toContain("No active session");

    // Help -> exit 0
    const helpRes = Bun.spawnSync(["bun", goalScript, "--", "help"], { stdout: "pipe", stderr: "pipe" });
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout.toString()).toContain(":goal resume");
  });
});
