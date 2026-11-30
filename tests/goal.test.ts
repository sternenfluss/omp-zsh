import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  test(":info displays goal status/objective/usage after todos, and omits goal when absent or dropped", () => {
    const dir = makeTempDir("omp-zsh-goal-info-");
    const sessFile = join(dir, "2026-11-29T00-00-00-000Z_01a2info-0000-4000-8000-000000000001.jsonl");
    writeFileSync(
      sessFile,
      [
        { type: "session", version: 3, id: "01a2info-0000-4000-8000-000000000001", cwd: dir },
        { type: "model_change", model: "openai/gpt-5" },
        { type: "custom", customType: "user_todo_edit", data: { phases: [{ name: "P", tasks: [{ content: "T", status: "pending" }] }] } },
        {
          type: "mode_change",
          mode: "goal_paused",
          data: {
            goal: {
              id: "g1",
              objective: "Ship goal info & shortcuts",
              status: "paused",
              tokensUsed: 12500,
              tokenBudget: 50000,
              timeUsedSeconds: 90,
            },
          },
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );
    const pluginPath = resolve(import.meta.dir, "../omp-zsh.plugin.zsh");
    const run = Bun.spawnSync(
      [
        "zsh",
        "-fc",
        `source ${JSON.stringify(pluginPath)}
export OMP_ZSH_SESSION_ID="01a2info-0000-4000-8000-000000000001"
export OMP_ZSH_SESSION_FILE=${JSON.stringify(sessFile)}
_omp_zsh_dispatch ":info"
`,
      ],
      { env: { ...process.env, TMPDIR: dir, PI_CODING_AGENT_DIR: dir }, stdout: "pipe", stderr: "pipe" },
    );
    expect(run.exitCode).toBe(0);
    const out = run.stdout.toString();
    expect(out).toContain("todos:    ☐ 0/1");
    expect(out).toContain("goal:     paused · Ship goal info & shortcuts (12.5k / 50.0k tokens, 25%, 1m 30s)");
    expect(out.indexOf("todos:")).toBeLessThan(out.indexOf("goal:"));

    // After dropping the goal, goal: line disappears from :info
    writeFileSync(sessFile, JSON.stringify({ type: "mode_change", mode: "none" }) + "\n", { flag: "a" });
    const run2 = Bun.spawnSync(
      [
        "zsh",
        "-fc",
        `source ${JSON.stringify(pluginPath)}
export OMP_ZSH_SESSION_ID="01a2info-0000-4000-8000-000000000001"
export OMP_ZSH_SESSION_FILE=${JSON.stringify(sessFile)}
_omp_zsh_dispatch ":session info"
`,
      ],
      { env: { ...process.env, TMPDIR: dir, PI_CODING_AGENT_DIR: dir }, stdout: "pipe", stderr: "pipe" },
    );
    expect(run2.exitCode).toBe(0);
    expect(run2.stdout.toString()).not.toContain("goal:");
  });

  test("symbol aliases (:>, :;, :?, :+) work with or without whitespace and with :/ prefix", () => {
    const dir = makeTempDir("omp-zsh-sym-alias-");
    const logFile = join(dir, "dispatch.log");
    const pluginPath = resolve(import.meta.dir, "../omp-zsh.plugin.zsh");
    const sessFile = join(dir, "sess.jsonl");
    writeFileSync(sessFile, JSON.stringify({ type: "session", version: 3, id: "sess-sym-1", cwd: dir }) + "\n");

    const script = `
source ${JSON.stringify(pluginPath)}
export OMP_ZSH_SESSION_ID="sess-sym-1"
export OMP_ZSH_SESSION_FILE=${JSON.stringify(sessFile)}
bun() {
  print -r -- "BUN:$*" >> ${JSON.stringify(logFile)}
  return 0
}
_omp_zsh_run_omp_interactive() {
  print -r -- "TUI:$*" >> ${JSON.stringify(logFile)}
  return 0
}
_omp_zsh_dispatch ":>Example goal."
_omp_zsh_dispatch ":> Example goal."
_omp_zsh_dispatch ":/>--budget 50k Example goal."
_omp_zsh_dispatch ":;what's the diff?"
_omp_zsh_dispatch ":; + follow up"
_omp_zsh_dispatch ":/;list"
_omp_zsh_dispatch ":?list large files"
_omp_zsh_dispatch ":? list large files"
_omp_zsh_dispatch ":/?disk usage"
_omp_zsh_dispatch ":+"
_omp_zsh_dispatch ":+fix the build"
_omp_zsh_dispatch ":+ fix the build"
_omp_zsh_dispatch ":/+check @src/goal.ts"
_omp_zsh_dispatch ":tui review this"
`;
    const res = Bun.spawnSync(["zsh", "-fc", script], { stdout: "pipe", stderr: "pipe" });
    expect(res.exitCode).toBe(0);
    expect(res.stderr.toString()).toContain("Deprecated: ':/>' will be removed in v1.0.0; use ':>' instead.");
    const lines = readFileSync(logFile, "utf8").trim().split("\n");
    expect(lines).toHaveLength(14);

    // :> / :/> -> src/goal.ts
    expect(lines[0]).toContain("src/goal.ts");
    expect(lines[0]).toEndWith("-- Example goal.");
    expect(lines[1]).toContain("src/goal.ts");
    expect(lines[1]).toEndWith("-- Example goal.");
    expect(lines[2]).toContain("src/goal.ts");
    expect(lines[2]).toEndWith("-- --budget 50k Example goal.");

    // :; / :/; -> src/rpc-cmd.ts btw (apostrophe preserved!)
    expect(lines[3]).toContain("src/rpc-cmd.ts btw");
    expect(lines[3]).toEndWith("-- what's the diff?");
    expect(lines[4]).toContain("src/rpc-cmd.ts btw");
    expect(lines[4]).toEndWith("-- + follow up");
    expect(lines[5]).toContain("src/rpc-cmd.ts btw");
    expect(lines[5]).toEndWith("-- list");

    // :? / :/? -> src/suggest.ts
    expect(lines[6]).toContain("src/suggest.ts");
    expect(lines[6]).toEndWith("-- list large files");
    expect(lines[7]).toContain("src/suggest.ts");
    expect(lines[7]).toEndWith("-- list large files");
    expect(lines[8]).toContain("src/suggest.ts");
    expect(lines[8]).toEndWith("-- disk usage");

    // :+ / :/+ / :tui -> _omp_zsh_run_omp_interactive (with `-- <prompt>` only when prompt given)
    expect(lines[9]).toBe("TUI:1 --resume sess-sym-1");
    expect(lines[10]).toBe("TUI:1 --resume sess-sym-1 -- fix the build");
    expect(lines[11]).toBe("TUI:1 --resume sess-sym-1 -- fix the build");
    expect(lines[12]).toBe("TUI:1 --resume sess-sym-1 -- check @src/goal.ts");
    expect(lines[13]).toBe("TUI:1 --resume sess-sym-1 -- review this");
  });

  test("syntax highlighter highlights symbol shortcuts with and without whitespace", () => {
    const pluginPath = resolve(import.meta.dir, "../omp-zsh.plugin.zsh");
    const script = `
source ${JSON.stringify(pluginPath)}
typeset -gA ZSH_HIGHLIGHT_STYLES=(
  omp-prefix PREFIX
  omp-command CMD
  omp-command-unknown UNK
  omp-subcommand SUB
  omp-flag FLAG
  omp-arg ARG
  omp-prompt PROMPT
  omp-file-ref FILE
  omp-inline-code CODE
  omp-model MODEL
)
check_hl() {
  BUFFER="$1"
  region_highlight=()
  _omp_zsh_highlight_paint
  local -a cleaned=("\${region_highlight[@]//, memo=zsh-syntax-highlighting/}")
  print -r -- "$1 => \${(j:, :)cleaned}"
}
check_hl ":>Example goal."
check_hl ":>status"
check_hl ":>--budget 50k fix"
check_hl ":/>Example"
check_hl ":;what is X?"
check_hl ":;list"
check_hl ":?list files"
check_hl ":+fix @src/a.ts"
check_hl ":+@src/a.ts fix"
`;
    const res = Bun.spawnSync(["zsh", "-fc", script], { stdout: "pipe", stderr: "pipe" });
    expect(res.exitCode).toBe(0);
    const out = res.stdout.toString().trim().split("\n");
    expect(out[0]).toBe(":>Example goal. => 0 1 PREFIX, 1 2 CMD, 2 9 ARG, 10 15 ARG");
    expect(out[1]).toBe(":>status => 0 1 PREFIX, 1 2 CMD, 2 8 SUB");
    expect(out[2]).toBe(":>--budget 50k fix => 0 1 PREFIX, 1 2 CMD, 2 10 FLAG, 11 14 ARG, 15 18 ARG");
    expect(out[3]).toBe(":/>Example => 0 1 PREFIX, 1 3 CMD, 3 10 ARG");
    expect(out[4]).toBe(":;what is X? => 0 1 PREFIX, 1 2 CMD, 2 6 ARG, 7 9 ARG, 10 12 ARG");
    expect(out[5]).toBe(":;list => 0 1 PREFIX, 1 2 CMD, 2 6 SUB");
    expect(out[6]).toBe(":?list files => 0 1 PREFIX, 1 2 CMD, 2 12 PROMPT");
    expect(out[7]).toBe(":+fix @src/a.ts => 0 1 PREFIX, 1 2 CMD, 2 15 PROMPT, 6 15 FILE");
    expect(out[8]).toBe(":+@src/a.ts fix => 0 1 PREFIX, 1 2 CMD, 2 15 PROMPT, 2 11 FILE");
  });

  test(":agents, :cleanse, :ps CLI passthroughs and :autoresearch prompt passthrough dispatch & highlight", () => {
    const dir = makeTempDir("omp-zsh-agent-pass-");
    const logFile = join(dir, "pass.log");
    const fakeBin = join(dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    const fakeOmp = join(fakeBin, "omp");
    writeFileSync(
      fakeOmp,
      `#!/bin/sh\nprintf 'OMP:' >> ${JSON.stringify(logFile)}\nfor a in "$@"; do printf '[%s]' "$a" >> ${JSON.stringify(logFile)}; done\nprintf '\\n' >> ${JSON.stringify(logFile)}\n`,
      { mode: 0o755 },
    );
    const pluginPath = resolve(import.meta.dir, "../omp-zsh.plugin.zsh");
    const script = `
export PATH=${JSON.stringify(fakeBin)}:"$PATH"
source ${JSON.stringify(pluginPath)}
_omp_zsh_run_prompt() {
  print -r -- "PROMPT:$*" >> ${JSON.stringify(logFile)}
  return 0
}
_omp_zsh_dispatch ":agents --help"
_omp_zsh_dispatch ":agents unpack --project --force"
_omp_zsh_dispatch ':cleanse "ts errors" -n 4 --tests'
_omp_zsh_dispatch ":ps logs web --follow"
_omp_zsh_dispatch ":autoresearch"
_omp_zsh_dispatch ":autoresearch optimize parser"
_omp_zsh_dispatch ":autoresearch off"

typeset -gA ZSH_HIGHLIGHT_STYLES=(
  omp-prefix PREFIX
  omp-command CMD
  omp-command-unknown UNK
  omp-subcommand SUB
  omp-flag FLAG
  omp-arg ARG
  omp-prompt PROMPT
  omp-file-ref FILE
  omp-inline-code CODE
  omp-model MODEL
)
check_hl() {
  BUFFER="$1"
  region_highlight=()
  _omp_zsh_highlight_paint
  local -a cleaned=("\${region_highlight[@]//, memo=zsh-syntax-highlighting/}")
  print -r -- "$1 => \${(j:, :)cleaned}"
}
check_hl ":agents unpack --project"
check_hl ":cleanse --all fix"
check_hl ":ps logs web -f"
check_hl ":autoresearch optimize @src/a.ts"
`;
    const res = Bun.spawnSync(["zsh", "-fc", script], { stdout: "pipe", stderr: "pipe" });
    expect(res.exitCode).toBe(0);
    const logLines = readFileSync(logFile, "utf8").trim().split("\n");
    expect(logLines).toEqual([
      "OMP:[agents][--help]",
      "OMP:[agents][unpack][--project][--force]",
      "OMP:[cleanse][ts errors][-n][4][--tests]",
      "OMP:[ps][logs][web][--follow]",
      "PROMPT:-- /autoresearch",
      "PROMPT:-- /autoresearch optimize parser",
      "PROMPT:-- /autoresearch off",
    ]);
    const hlLines = res.stdout.toString().trim().split("\n");
    expect(hlLines).toEqual([
      ":agents unpack --project => 0 1 PREFIX, 1 7 CMD, 8 14 SUB, 15 24 FLAG",
      ":cleanse --all fix => 0 1 PREFIX, 1 8 CMD, 9 14 FLAG, 15 18 ARG",
      ":ps logs web -f => 0 1 PREFIX, 1 3 CMD, 4 8 SUB, 9 12 ARG, 13 15 FLAG",
      ":autoresearch optimize @src/a.ts => 0 1 PREFIX, 1 13 CMD, 13 32 PROMPT, 23 32 FILE",
    ]);
  });
});
