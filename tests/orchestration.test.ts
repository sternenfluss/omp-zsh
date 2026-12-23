import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DaemonConnection } from "../src/daemon/client.ts";
import { formatStatusFile, type DaemonSnapshot } from "../src/daemon/protocol.ts";
import { OmpZshDaemon } from "../src/daemon/server.ts";
import { renderHudLines } from "../src/hud/render.ts";
import {
  evaluateIntentGate,
  expandLineRangeRefs,
} from "../src/next/intent-gate.ts";
import { stripQuotedAndFenced } from "../src/next/magic-keywords.ts";
import { buildOscNotification } from "../src/next/notify.ts";
import {
  discoverWorkspaceRules,
  matchSimpleGlob,
  registerOrchestrationExtensions,
  selectMatchingRules,
} from "../src/next/orch-ext.ts";
import {
  appendLedgerEntry,
  appendNotepadEntry,
  clearStopFlag,
  extractAndRecordNotepadBlocks,
  hasStopFlag,
  listPlans,
  markPlanCheckbox,
  normalizeTasksToCheckboxes,
  parsePlanMarkdown,
  readBoulderState,
  readLedgerEntries,
  readNotepadDigest,
  readPlan,
  refreshBoulderFromPlan,
  resolveSessionPlanPath,
  savePlan,
  stopAllOrchestration,
  syncPlanWithLocalArtifact,
  writeLoopRecord,
} from "../src/next/orch-state.ts";
import {
  matchesCompletionPromise,
  runBoulderExecute,
  runRalphLoop,
} from "../src/next/orchestrator.ts";
import {
  extractLastAssistantTextFromSession,
  resolveActivePlanTarget,
  runUlwPlanWorkflow,
} from "../src/next/plan-workflow.ts";
import type { RpcTurnOptions, RpcTurnResult } from "../src/next/rpc-turn.ts";
import {
  parseStructuredVerdict,
  runVerificationGate,
} from "../src/next/verify-gate.ts";
import type { OmpExtensionAPI, OmpExtensionToolDefinition } from "../src/term-context-ext.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const tempDirs: string[] = [];

function makeTempDir(prefix = "omp-zsh-orch-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("orch-state: plans, boulder, notepads, ledger, local://PLAN.md & kill-switch", () => {
  test("parses checkboxes outside fences, marks checkboxes, and syncs local://PLAN.md", () => {
    const dir = makeTempDir();
    const sessionFile = join(dir, "2026-12-03_sess-abc.jsonl");
    writeFileSync(sessionFile, '{"type":"session","id":"sess-abc"}\n', "utf8");

    const rawBody = [
      "# Auth Migration",
      "",
      "```md",
      "- [ ] 0. Not a real task inside code fence",
      "```",
      "",
      "## Tasks",
      "- [ ] 1. Add token validator",
      "- [ ] 2. Wire middleware",
    ].join("\n");

    const saved = savePlan(dir, "auth-migration", "Auth Migration", rawBody, "approved");
    expect(saved.slug).toBe("auth-migration");
    expect(saved.status).toBe("approved");
    expect(saved.totalCount).toBe(2);
    expect(saved.doneCount).toBe(0);
    expect(saved.checkboxes[0]!.title).toBe("1. Add token validator");

    const marked = markPlanCheckbox(saved.raw, 1, true);
    expect(marked.changed).toBe(true);
    writeFileSync(saved.path, marked.updated, "utf8");

    const reread = readPlan(dir, "auth-migration")!;
    expect(reread.doneCount).toBe(1);
    expect(reread.checkboxes[0]!.checked).toBe(true);
    expect(reread.checkboxes[1]!.checked).toBe(false);
    // Code fence line untouched
    expect(reread.raw).toContain("- [ ] 0. Not a real task inside code fence");

    const localPath = syncPlanWithLocalArtifact(reread.path, sessionFile, "to-local");
    expect(localPath).toBe(join(dir, "2026-12-03_sess-abc", "local", "PLAN.md"));
    expect(existsSync(localPath!)).toBe(true);
    expect(readFileSync(localPath!, "utf8")).toContain("- [x] 1. Add token validator");
    expect(readFileSync(localPath!, "utf8")).not.toContain("status: approved");

    const boulder = refreshBoulderFromPlan(dir, reread, { status: "executing", sessionIds: ["sess-abc"] });
    expect(boulder.activePlan).toBe("auth-migration");
    expect(boulder.completedCount).toBe(1);
    expect(boulder.totalCount).toBe(2);
    expect(boulder.currentTask).toBe("2. Wire middleware");
    expect(listPlans(dir).length).toBe(1);
  });

  test("normalizes numbered steps into column-zero checkboxes when none exist", () => {
    const md = "# Plan\n1. Read config\n2. Patch parser\n```\n3. Inside fence\n```";
    const norm = normalizeTasksToCheckboxes(md);
    expect(norm).toContain("- [ ] 1. Read config");
    expect(norm).toContain("- [ ] 2. Patch parser");
    expect(norm).toContain("3. Inside fence");
    expect(norm).not.toContain("- [ ] 3. Inside fence");
  });

  test("extracts notepad tags and stops all active loops + boulder atomically", () => {
    const dir = makeTempDir();
    const plan = savePlan(dir, "demo", "Demo", "- [ ] 1. Step one\n", "executing");
    refreshBoulderFromPlan(dir, plan, { status: "executing" });
    writeLoopRecord(dir, {
      id: "ralph-1",
      kind: "ralph",
      objective: "Fix parser",
      status: "running",
      iteration: 1,
      maxIterations: 5,
      verifyGate: false,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    });

    const recorded = extractAndRecordNotepadBlocks(
      dir,
      "demo",
      "Done.\n<learning>Never use awk -v for arbitrary user strings.</learning>\n<decision>Use atomic temp rename.</decision>",
      1,
    );
    expect(recorded).toBe(2);
    const digest = readNotepadDigest(dir, "demo");
    expect(digest).toContain("Never use awk -v");
    expect(digest).toContain("Use atomic temp rename.");

    const stopped = stopAllOrchestration(dir, "unit_test");
    expect(stopped.stoppedLoops).toEqual(["ralph-1"]);
    expect(stopped.stoppedBoulder).toBe("demo");
    expect(hasStopFlag(dir)).toBe(true);
    expect(readBoulderState(dir)?.status).toBe("stopped");
    const ledger = readLedgerEntries(dir, 10);
    expect(ledger.some((e) => e.kind === "stop" && e.verdict === "STOPPED")).toBe(true);

    clearStopFlag(dir);
    expect(hasStopFlag(dir)).toBe(false);
  });
});

describe("intent-gate: keyword detection, effort bump, and @path#start-end expansion", () => {
  test("ignores keywords inside code fences and quoted strings", () => {
    const stripped = stripQuotedAndFenced('Fix bug ```\nultrawork ultrathink\n``` and "ulw"');
    expect(stripped).not.toContain("ultrawork");
    expect(stripped).not.toContain("ulw");

    const res = evaluateIntentGate('Check `"ulw"` and ```\nultrathink\n```', {
      intentGateEnabled: true,
    });
    expect(res.ultrawork).toBe(false);
    expect(res.effortBump).toBeUndefined();
  });

  test("triggers ultrawork & effort bump when enabled and respects explicit effort override", () => {
    const res1 = evaluateIntentGate("ulw refactor parser cleanly", {
      intentGateEnabled: true,
    });
    expect(res1.ultrawork).toBe(true);
    expect(res1.effortBump).toBe("high");
    expect(res1.appendSystemPrompt).toContain("[ULTRAWORK MODE ACTIVE]");

    const res2 = evaluateIntentGate("ultrathink about lock ordering", {
      intentGateEnabled: true,
    });
    expect(res2.ultrawork).toBe(false);
    expect(res2.effortBump).toBeUndefined();
    expect(res2.matchedKeywords).not.toContain("ultrathink");

    const res3 = evaluateIntentGate("think hard about lock ordering", {
      intentGateEnabled: true,
      hasExplicitEffort: true,
    });
    expect(res3.effortBump).toBeUndefined();
  });

  test("never applies an unconfirmed smart modifier, or enables the gate by confirming alone", () => {
    const cwd = makeTempDir();
    const prompt = "Discuss ULW, ultrawork, and think hard";
    const opts = { policy: "smart", intentGateEnabled: true, cwd } as const;
    const pending = evaluateIntentGate(prompt, opts);
    expect(pending.appendSystemPrompt).toBeUndefined();
    expect(pending.effortBump).toBeUndefined();
    const accepted = evaluateIntentGate(prompt, { ...opts, confirmedPlugin: true });
    expect(accepted.matchedKeywords).toEqual(["ulw", "think-hard"]);
    expect(accepted.appendSystemPrompt?.match(/\[ULTRAWORK MODE ACTIVE\]/g)).toHaveLength(1);
    expect(accepted.effortBump).toBe("high");
    expect(accepted.prompt).toBe(prompt);
    expect(evaluateIntentGate(prompt, { confirmedPlugin: true, policy: "smart" }).ultrawork).toBe(false);
    expect(evaluateIntentGate(prompt, { ...opts, policy: "explicit", confirmedPlugin: true }).ultrawork).toBe(false);
  });

  test("only accepts the CLI confirmation before -- and uses the selected agent settings", () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "config.yml"), "magicKeywords:\n  chillax: false\n");
    const args = [
      join(REPO_ROOT, "src/next/intent-gate.ts"), "evaluate", "--enabled", "--policy", "smart",
      "--cwd", cwd, "--agent-dir", cwd,
    ];
    const prompt = "describe ulw, chillax and --confirmed-plugin";
    const literal = spawnSync(process.execPath, [...args, "--", prompt], { encoding: "utf8" });
    expect(literal.status).toBe(0);
    expect(JSON.parse(literal.stdout)).toMatchObject({ prompt, ultrawork: false });
    const accepted = spawnSync(process.execPath, [...args, "--confirmed-plugin", "--", prompt], { encoding: "utf8" });
    expect(accepted.status).toBe(0);
    expect(JSON.parse(accepted.stdout)).toMatchObject({ prompt, ultrawork: true, effortBump: "high" });
  });

  test("keeps the direct directive once, without fighting native effort or the actor", () => {
    const cwd = makeTempDir();
    const opts = { policy: "smart", intentGateEnabled: true, explicitUltrawork: true, cwd } as const;
    const result = evaluateIntentGate("ulw orchestrate chillax; chillax and ultrathink", opts);
    expect(result.matchedKeywords).toEqual(["ulw"]);
    expect(result.effortBump).toBeUndefined();
    expect(result.appendSystemPrompt?.match(/\[ULTRAWORK MODE ACTIVE\]/g)).toHaveLength(1);
    expect(evaluateIntentGate("chillax", { ...opts, settings: { chillax: false } }).effortBump).toBe("high");
    expect(evaluateIntentGate("ulw", { ...opts, allowPlugin: false }).appendSystemPrompt).toBeUndefined();
    expect(evaluateIntentGate("Ultrathink", { intentGateEnabled: true }).effortBump).toBeUndefined();
    expect(evaluateIntentGate("ulw-plan a migration", { intentGateEnabled: true }).ultrawork).toBe(false);
  });

  test("expands once after review, never interpreting the contents of a range as modifiers", () => {
    const cwd = makeTempDir();
    writeFileSync(join(cwd, "log file"), "ulw chillax @nested#1\n");
    writeFileSync(join(cwd, "nested"), "generated text\n");
    const res = evaluateIntentGate('think hard @"log file"#1 `@nested#1`', { cwd, intentGateEnabled: true });
    expect(res.ultrawork).toBe(false);
    expect(res.effortBump).toBe("high");
    expect(res.expandedRefs.map(ref => ref.path)).toEqual(["log file"]);
    expect(res.prompt).toContain("1: ulw chillax @nested#1");
    expect(res.prompt).not.toContain("generated text");
  });

  test("expands @path#start-end and @path#Lstart-Lend into bounded <file_excerpt> blocks", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "sample.ts"), "line1\nline2\nline3\nline4\nline5\n", "utf8");

    const expanded = expandLineRangeRefs("Explain @sample.ts#L2-L4 and ignore https://x.com/#1-2", dir);
    expect(expanded.expandedRefs.length).toBe(1);
    expect(expanded.expandedRefs[0]!.start).toBe(2);
    expect(expanded.expandedRefs[0]!.end).toBe(4);
    expect(expanded.prompt).toContain('<file_excerpt path="sample.ts" lines="2-4">');
    expect(expanded.prompt).toContain("2: line2\n3: line3\n4: line4");
    expect(expanded.prompt).not.toContain("1: line1");
  });
});

describe("notify: OSC 777 / OSC 9 / tmux passthrough", () => {
  test("formats OSC sequences safely and wraps inside tmux", () => {
    const osc777 = buildOscNotification("omp-zsh", "Done; ok\nnow", { TERM_PROGRAM: "ghostty" });
    expect(osc777).toBe("\x1b]777;notify;omp-zsh;Done ok now\x07");

    const osc9 = buildOscNotification("omp-zsh", "Approval needed", { TERM_PROGRAM: "iTerm.app" });
    expect(osc9).toBe("\x1b]9;omp-zsh: Approval needed\x07");

    const tmuxWrapped = buildOscNotification("omp-zsh", "Done", { TMUX: "/tmp/tmux-1000/default,1,0" });
    expect(tmuxWrapped.startsWith("\x1bPtmux;\x1b\x1b]777;")).toBe(true);
    expect(tmuxWrapped.endsWith("\x1b\\")).toBe(true);
  });
});

describe("verify-gate: verdict parser, deterministic fail-fast, and reviewer trio", () => {
  test("parses structured verdicts and defaults conservatively to REJECT on unformatted prose", () => {
    const ok = parseStructuredVerdict("VERDICT: APPROVE\nSUMMARY: All checks passed.\nFINDINGS:\n- None");
    expect(ok.verdict).toBe("APPROVE");
    expect(ok.findings).toEqual([]);

    const rej = parseStructuredVerdict("VERDICT: REJECT\nSUMMARY: Test broke\nFINDINGS:\n- src/foo.ts:12 missing null check\n- tests/foo.test.ts fails");
    expect(rej.verdict).toBe("REJECT");
    expect(rej.findings.length).toBe(2);

    const vague = parseStructuredVerdict("Looks pretty good overall!");
    expect(vague.verdict).toBe("REJECT");
  });

  test("fails fast on failing local check without invoking LLM reviewers and records ledger", async () => {
    const dir = makeTempDir();
    let llmCalls = 0;
    const res = await runVerificationGate({
      cwd: dir,
      objective: "Fix build",
      planSlug: "fix-build",
      checkCommands: ["echo boom >&2; exit 2"],
      turnExecutor: async () => {
        llmCalls++;
        return { ok: true, status: "completed", text: "VERDICT: APPROVE", toolCalls: 0 };
      },
    });
    expect(res.approved).toBe(false);
    expect(llmCalls).toBe(0);
    expect(res.localChecks[0]!.exitCode).toBe(2);
    expect(readLedgerEntries(dir, 5).some((e) => e.kind === "verify_gate" && e.verdict === "REJECT")).toBe(true);
    expect(readNotepadDigest(dir, "fix-build")).toContain("FAIL (exit 2)");
  });

  test("runs code-reviewer + qa-executor + gate-reviewer and approves with receipts", async () => {
    const dir = makeTempDir();
    const rolesSeen: string[] = [];
    const res = await runVerificationGate({
      cwd: dir,
      objective: "Add helper",
      planSlug: "add-helper",
      includeQa: true,
      checkCommands: ["true"],
      turnExecutor: async (opts: RpcTurnOptions): Promise<RpcTurnResult> => {
        if (opts.appendSystemPrompt?.includes("CODE REVIEWER")) rolesSeen.push("code-reviewer");
        else if (opts.appendSystemPrompt?.includes("QA EXECUTOR")) rolesSeen.push("qa-executor");
        else if (opts.appendSystemPrompt?.includes("GATE REVIEWER")) rolesSeen.push("gate-reviewer");
        return {
          ok: true,
          status: "completed",
          text: "VERDICT: APPROVE\nSUMMARY: Verified clean.\nFINDINGS:\n- None",
          toolCalls: 1,
        };
      },
    });
    expect(res.approved).toBe(true);
    expect(rolesSeen).toEqual(["code-reviewer", "qa-executor", "gate-reviewer"]);
    expect(readLedgerEntries(dir, 5).some((e) => e.kind === "verify_gate" && e.verdict === "APPROVE")).toBe(true);
  });
});

describe("plan-workflow: multi-stage Prometheus -> Metis -> Momus pipeline & session artifact bridge", () => {
  test("drafts, refines, loops on Momus REVISE -> APPROVE, and syncs local://PLAN.md + boulder.json", async () => {
    const dir = makeTempDir();
    const sessionFile = join(dir, "2026-12-03_sess-plan.jsonl");
    writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", id: "sess-plan" })}\n${JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "# Draft\n1. First step" }] },
      })}\n`,
      "utf8",
    );
    expect(extractLastAssistantTextFromSession(sessionFile)).toContain("# Draft");

    let call = 0;
    const res = await runUlwPlanWorkflow({
      cwd: dir,
      topic: "Add caching layer",
      slug: "caching-layer",
      sessionId: "sess-plan",
      sessionFile,
      streamOutput: false,
      turnExecutor: async (): Promise<RpcTurnResult> => {
        call++;
        if (call === 1) {
          // Prometheus draft
          return {
            ok: true,
            status: "completed",
            text: "# Caching Layer\n\n## Tasks\n- [ ] 1. Create cache store\n- [ ] 2. Add tests\n",
            toolCalls: 2,
          };
        }
        if (call === 2) {
          // Metis gap refinement
          return {
            ok: true,
            status: "completed",
            text: "# Caching Layer\n\n## Tasks\n- [ ] 1. Create cache store with TTL\n- [ ] 2. Add eviction tests\n",
            toolCalls: 1,
          };
        }
        if (call === 3) {
          // Momus round 1 -> REVISE
          return {
            ok: true,
            status: "completed",
            text: "VERDICT: REVISE\nSUMMARY: Missing QA command\nFINDINGS:\n- Add runnable bun test command",
            toolCalls: 1,
          };
        }
        if (call === 4) {
          // Revision pass
          return {
            ok: true,
            status: "completed",
            text: "# Caching Layer\n\n## Tasks\n- [ ] 1. Create cache store with TTL\n- [ ] 2. Add eviction tests\n\n## QA Scenarios\n- Run `bun test`\n",
            toolCalls: 0,
          };
        }
        // Momus round 2 -> APPROVE
        return {
          ok: true,
          status: "completed",
          text: "VERDICT: APPROVE\nSUMMARY: Complete and verifiable.\nFINDINGS:\n- None",
          toolCalls: 1,
        };
      },
    });

    expect(res.ok).toBe(true);
    expect(res.reviewVerdict).toBe("APPROVE");
    expect(res.reviewRounds).toBe(2);
    expect(res.plan?.status).toBe("reviewed");
    expect(res.plan?.totalCount).toBe(2);
    expect(res.localArtifactPath).toBe(join(dir, "2026-12-03_sess-plan", "local", "PLAN.md"));
    expect(existsSync(res.localArtifactPath!)).toBe(true);
    expect(readBoulderState(dir)?.activePlan).toBe("caching-layer");
    expect(resolveActivePlanTarget(dir, undefined, sessionFile).source).toBe("boulder");
  });

  test("native import, explicit approval, edit and reverse sync preserve ownership of each revision", async () => {
    const dir = makeTempDir();
    const sessionFile = join(dir, "s.jsonl");
    writeFileSync(sessionFile, '{"type":"session","id":"s"}\n');
    const native = join(dir, "s/local/PLAN.md");
    mkdirSync(join(dir, "s/local"), { recursive: true });
    writeFileSync(native, "# Proposal\n1. First task\n");
    const editor = join(dir, "editor");
    writeFileSync(editor, '#!/bin/sh\necho "- [ ] 2. Edit locally" >> "$1"\n', { mode: 0o755 });
    const cli = (action: string, ...rest: string[]) => Bun.spawnSync([
      process.execPath, join(REPO_ROOT, "src/next/plan-workflow.ts"), action,
      "--cwd", dir, "--session", "s", "--session-file", sessionFile, ...rest,
    ], { cwd: dir, env: { ...process.env, VISUAL: editor }, stdout: "pipe", stderr: "pipe" });
    expect(cli("save", "demo").exitCode).toBe(0);
    expect(readPlan(dir, "demo")).toMatchObject({ status: "saved", totalCount: 1 });
    expect(readLedgerEntries(dir, 1)[0]?.verdict).toBeUndefined();
    expect(cli("approve").exitCode).toBe(0);
    const approved = readPlan(dir, "demo")!;
    expect(approved.status).toBe("approved");
    expect(readFileSync(native, "utf8")).toBe("# Proposal\n- [ ] 1. First task\n");
    expect(cli("edit").exitCode).toBe(0);
    expect(readPlan(dir, "demo")).toMatchObject({ status: "saved", totalCount: 2 });
    expect(readFileSync(native, "utf8")).toContain("2. Edit locally");
    expect(cli("approve").exitCode).toBe(0);
    writeFileSync(native, "# Revised\n- [ ] 1. A different task\n");
    expect(cli("show").stdout.toString()).toContain("A different task");
    expect(cli("show", "demo").stdout.toString()).not.toContain("[approved]");
    const stale = await runBoulderExecute({ cwd: dir, sessionFile, streamOutput: false });
    expect(stale.error).toContain("Native plan changed");
    expect(cli("approve", "demo").exitCode).toBe(1);
    expect(cli("save").exitCode).toBe(0);
    expect(readPlan(dir, "demo")).toMatchObject({ status: "saved", body: "# Revised\n- [ ] 1. A different task\n" });
    expect(cli("approve", "demo").exitCode).toBe(0);
    writeFileSync(approved.path, readFileSync(approved.path, "utf8") + "external edit\n");
    expect(readPlan(dir, "demo")?.status).toBe("saved");
    expect(cli("save").exitCode).toBe(1);
    expect(readFileSync(approved.path, "utf8")).toContain("external edit");
    writeFileSync(native, "1. Another revision\n");
    syncPlanWithLocalArtifact(approved.path, sessionFile, "from-local");
    expect(readPlan(dir, "demo")).toMatchObject({ status: "saved", body: "- [ ] 1. Another revision\n" });
  });

  test("named native proposals survive a second deep plan in the same session", async () => {
    const cwd = makeTempDir();
    const sessionFile = join(cwd, "session.jsonl");
    const dir = join(cwd, "session/local");
    mkdirSync(dir, { recursive: true });
    const first = join(dir, "first-plan.md");
    writeFileSync(first, "# First\n- [ ] Start here\n");
    writeFileSync(join(dir, "scratch.md"), "unrelated");
    expect(resolveActivePlanTarget(cwd, undefined, sessionFile).plan?.path).toBe(first);
    const result = await runUlwPlanWorkflow({
      cwd, topic: "Second", sessionFile, noReview: true, fast: true, streamOutput: false,
      turnExecutor: async () => ({ ok: true, status: "completed", text: "- [ ] Second task", toolCalls: 0 }),
    });
    expect(result.localArtifactPath).toBe(join(dir, "second-plan.md"));
    expect(readFileSync(first, "utf8")).toBe("# First\n- [ ] Start here\n");
    expect(readFileSync(result.localArtifactPath!, "utf8")).toBe("- [ ] Second task\n");
  });

  test("skipped, cancelled, failed, exhausted and ambiguous reviews cannot authorize execution", async () => {
    for (const scenario of ["skipped", "cancelled", "failed", "exhausted", "rejected", "ambiguous", "replaced", "gap-abort"]) {
      const cwd = makeTempDir();
      const controller = new AbortController();
      const sessionFile = join(cwd, "session.jsonl");
      const draft = "# Tasks\n- [ ] 1. Original task\n";
      let turns = 0;
      const result = await runUlwPlanWorkflow({
        cwd, topic: "demo", sessionFile, fast: scenario !== "gap-abort", streamOutput: false,
        maxReviews: 1, noReview: scenario === "skipped", signal: controller.signal,
        turnExecutor: async () => {
          const ok = (text: string): RpcTurnResult => ({ ok: true, status: "completed", toolCalls: 0, text });
          if (++turns === 1) return ok(draft);
          if (scenario === "cancelled" || scenario === "gap-abort") controller.abort();
          if (scenario === "failed") return { ...ok("VERDICT: APPROVE"), ok: false, status: "error", error: "provider failed" };
          if (scenario === "exhausted") return ok("VERDICT: REVISE\nFINDINGS:\n- Add QA");
          if (scenario === "rejected") return ok("VERDICT: REJECT");
          if (scenario === "ambiguous") return ok("VERDICT: APPROVE | REVISE");
          if (scenario === "replaced") writeFileSync(resolveSessionPlanPath(sessionFile)!, "# Unrelated proposal\n");
          return ok("VERDICT: APPROVE");
        },
      });
      expect(result.ok).toBe(scenario === "skipped");
      expect(turns).toBe(scenario === "skipped" ? 1 : 2);
      expect(readPlan(cwd, "demo")?.status).toBe(scenario === "skipped" ? "saved" : "draft");
      expect(readBoulderState(cwd)?.status).toBe("planning");
      expect(readLedgerEntries(cwd, 10).some(entry => entry.verdict === "APPROVE")).toBe(false);
      if (scenario === "replaced") expect(readFileSync(resolveSessionPlanPath(sessionFile)!, "utf8")).toContain("Unrelated proposal");
      const attempt = await runBoulderExecute({ cwd, sessionFile, turnExecutor: async () => { throw new Error("unexpected execution"); } });
      expect(attempt.ok).toBe(false);
      expect(attempt.error).toContain(":plan");
    }
  });

  test("a passing verification cannot mark a replacement task done", async () => {
    const cwd = makeTempDir();
    const plan = savePlan(cwd, "demo", "Demo", "- [ ] Original\n", "reviewed");
    const result = await runBoulderExecute({
      cwd, planSlug: "demo", streamOutput: false,
      turnExecutor: async () => ({ ok: true, status: "completed", text: "done", toolCalls: 0 }),
      verifyRunner: async () => {
        writeFileSync(plan.path, readFileSync(plan.path, "utf8").replace("Original", "Replacement"));
        return { approved: true, verdict: "APPROVE", summary: "ok", findings: [], gitDiffStat: "", localChecks: [], stages: [] };
      },
    });
    expect(result.error).toContain("changed during execution");
    expect(readPlan(cwd, "demo")).toMatchObject({ status: "saved", body: "- [ ] Replacement\n" });
    expect(readBoulderState(cwd)?.status).toBe("paused");
  });
});

describe("orchestrator: Ralph loop & Boulder task-by-task execution", () => {
  test("matches completion promises outside code fences", () => {
    expect(matchesCompletionPromise("All done <promise>SHIP_IT</promise>", "SHIP_IT")).toBe(true);
    expect(matchesCompletionPromise("```\nSHIP_IT\n```", "SHIP_IT")).toBe(false);
    expect(matchesCompletionPromise("Done.\nSHIP_IT\n", "SHIP_IT")).toBe(true);
  });

  test("Ralph loop feeds verify-gate rejection back into next iteration before approving", async () => {
    const dir = makeTempDir();
    let iterCalls = 0;
    let verifyCalls = 0;
    const promptsSeen: string[] = [];

    const res = await runRalphLoop({
      cwd: dir,
      objective: "Implement feature X",
      completionPromise: "DONE_X",
      maxIterations: 4,
      verifyGate: true,
      streamOutput: false,
      turnExecutor: async (opts): Promise<RpcTurnResult> => {
        iterCalls++;
        promptsSeen.push(opts.prompt);
        return {
          ok: true,
          status: "completed",
          text: iterCalls === 1 ? "Working..." : "Fixed! <promise>DONE_X</promise>",
          sessionId: "sess-ralph",
          toolCalls: 1,
        };
      },
      verifyRunner: async () => {
        verifyCalls++;
        if (verifyCalls === 1) {
          return {
            approved: false,
            verdict: "REJECT",
            summary: "Missing edge-case test",
            findings: ["[code-reviewer] Missing null input test"],
            gitDiffStat: "",
            localChecks: [],
            stages: [],
          };
        }
        return {
          approved: true,
          verdict: "APPROVE",
          summary: "All tests pass",
          findings: [],
          gitDiffStat: "",
          localChecks: [],
          stages: [],
        };
      },
    });

    expect(res.ok).toBe(true);
    expect(iterCalls).toBe(3); // iter 1 no promise -> iter 2 promise + reject -> iter 3 promise + approve
    expect(verifyCalls).toBe(2);
    expect(promptsSeen[2]).toContain("Missing null input test");
    expect(res.record.status).toBe("completed");
  });

  test("Boulder execute flips checkboxes ONLY after verify-gate approves and persists notepad wisdom", async () => {
    const dir = makeTempDir();
    const plan = savePlan(
      dir,
      "ship-auth",
      "Ship Auth",
      "# Ship Auth\n\n## Tasks\n- [ ] 1. Add validator\n- [ ] 2. Add endpoint\n",
      "approved",
    );
    refreshBoulderFromPlan(dir, plan, { status: "idle" });

    let turnNum = 0;
    let verifyNum = 0;
    const prompts: string[] = [];

    const res = await runBoulderExecute({
      cwd: dir,
      planSlug: "ship-auth",
      verifyGate: true,
      streamOutput: false,
      turnExecutor: async (opts): Promise<RpcTurnResult> => {
        turnNum++;
        prompts.push(opts.prompt);
        if (turnNum === 1) {
          return {
            ok: true,
            status: "completed",
            text: "Implemented validator.\n<learning>Use constant-time token compare.</learning>",
            sessionId: "sess-b1",
            toolCalls: 2,
          };
        }
        return {
          ok: true,
          status: "completed",
          text: "Implemented cleanly.",
          sessionId: "sess-b1",
          toolCalls: 2,
        };
      },
      verifyRunner: async () => {
        verifyNum++;
        // Reject task #1 first time, approve next two
        if (verifyNum === 1) {
          return {
            approved: false,
            verdict: "REJECT",
            summary: "Export missing",
            findings: ["Export validateToken from index.ts"],
            gitDiffStat: "",
            localChecks: [],
            stages: [],
          };
        }
        return {
          approved: true,
          verdict: "APPROVE",
          summary: "Verified",
          findings: [],
          gitDiffStat: "",
          localChecks: [],
          stages: [],
        };
      },
    });

    expect(res.ok).toBe(true);
    expect(turnNum).toBe(3);
    // Task #2 prompt received learning from Task #1 notepad!
    expect(prompts[2]).toContain("Use constant-time token compare.");
    const finalPlan = readPlan(dir, "ship-auth")!;
    expect(finalPlan.doneCount).toBe(2);
    expect(finalPlan.status).toBe("completed");
    expect(readBoulderState(dir)?.status).toBe("completed");
  });
});

describe("orch-ext: tools, write-existing-file-guard, and glob rules-injector", () => {
  test("registers boulder_status & notepad_append, guards unread writes, and injects matching .omp/rules/*.md", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "existing.ts"), "export const x = 1;\n", "utf8");
    mkdirSync(join(dir, ".omp", "rules"), { recursive: true });
    writeFileSync(
      join(dir, ".omp", "rules", "ts-only.md"),
      "---\nglobs: [\"src/**/*.ts\"]\n---\nAlways use strict return types.\n",
      "utf8",
    );
    writeFileSync(
      join(dir, ".omp", "rules", "global.md"),
      "---\nalwaysApply: true\n---\nNever commit secrets.\n",
      "utf8",
    );

    expect(matchSimpleGlob("src/**/*.ts", "src/next/orch.ts")).toBe(true);
    expect(matchSimpleGlob("src/**/*.ts", "docs/readme.md")).toBe(false);
    const rules = discoverWorkspaceRules(dir);
    expect(rules.length).toBe(2);
    expect(selectMatchingRules(rules, ["docs/readme.md"]).map((r) => r.name)).toEqual(["global"]);
    expect(selectMatchingRules(rules, ["src/next/orch.ts"]).map((r) => r.name).sort()).toEqual(["global", "ts-only"]);

    const tools = new Map<string, OmpExtensionToolDefinition>();
    const handlers = new Map<string, Array<(ev: unknown, ctx: unknown) => unknown>>();
    const mockPi: OmpExtensionAPI = {
      registerTool(t) {
        tools.set(t.name, t);
      },
      on(event: string, fn: (ev: unknown, ctx: unknown) => unknown) {
        const list = handlers.get(event) || [];
        list.push(fn);
        handlers.set(event, list);
      },
    };

    const reg = registerOrchestrationExtensions(
      mockPi,
      { OMP_ZSH_ORCH: "1", OMP_ZSH_WRITE_GUARD: "1", OMP_ZSH_RULES_INJECTOR: "1" },
      dir,
    );
    expect(reg.toolsRegistered).toBe(true);
    expect(tools.has("boulder_status")).toBe(true);
    expect(tools.has("notepad_append")).toBe(true);

    // Execute notepad_append + boulder_status
    const plan = savePlan(dir, "ext-test", "Ext Test", "- [ ] 1. Check ext\n", "executing");
    refreshBoulderFromPlan(dir, plan, { status: "executing" });
    const appRes = await tools.get("notepad_append")!.execute("c1", {
      kind: "learnings",
      content: "Recorded via extension tool",
    });
    expect(appRes.isError).toBeFalsy();
    const stRes = await tools.get("boulder_status")!.execute("c2", {});
    expect(stRes.content[0]!.text).toContain("ext-test");
    expect(stRes.content[0]!.text).toContain("Recorded via extension tool");

    // write-existing-file-guard blocks blind write to existing.ts until read
    const toolCallFn = handlers.get("tool_call")![0]!;
    const blocked = toolCallFn({ toolName: "write", input: { path: "existing.ts" } }, { cwd: dir }) as {
      block?: boolean;
      reason?: string;
    };
    expect(blocked?.block).toBe(true);
    // New file write allowed
    expect(toolCallFn({ toolName: "write", input: { path: "brand-new.ts" } }, { cwd: dir })).toBeUndefined();
    // After reading existing.ts, write is permitted
    toolCallFn({ toolName: "read", input: { path: "existing.ts:1-10" } }, { cwd: dir });
    expect(toolCallFn({ toolName: "write", input: { path: "existing.ts" } }, { cwd: dir })).toBeUndefined();

    // rules-injector injects matching rules on before_agent_start
    const beforeFn = handlers.get("before_agent_start")![0]!;
    const injected = beforeFn({ prompt: "Edit src/next/foo.ts cleanly" }, { cwd: dir }) as {
      message?: { content: string };
    };
    expect(injected?.message?.content).toContain("Always use strict return types.");
    expect(injected?.message?.content).toContain("Never commit secrets.");
  });
});

describe("daemon + HUD + Starship orchestration integration (:tan, orch_stop, badges)", () => {
  test("spawns :tan worker over Unix socket, reads output, renders HUD + Starship badges, and halts via orch_stop", async () => {
    const dir = makeTempDir();
    const mockOmp = join(dir, "mock-omp.sh");
    writeFileSync(
      mockOmp,
      `#!/usr/bin/env bash
printf '{"type":"ready","supportedProtocolVersions":[2]}\\n'
while IFS= read -r line; do
  if [[ "$line" == *'"type":"prompt"'* ]]; then
    printf '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Tan worker analysis complete."}}\\n'
    printf '{"type":"prompt_result","id":"tan-1-p1","status":"completed","sessionSettled":true}\\n'
    exit 0
  fi
done
`,
      "utf8",
    );
    chmodSync(mockOmp, 0o755);

    const sock = join(dir, "shell.sock");
    const statusFile = join(dir, "shell.status");
    const daemon = new OmpZshDaemon({
      shellPid: process.pid,
      cwd: dir,
      socketPath: sock,
      statusPath: statusFile,
      ompBin: mockOmp,
      reapIntervalMs: 0,
    });
    await daemon.start();

    try {
      const conn = await DaemonConnection.connect(sock);
      try {
        const spawnRes = await conn.request({ type: "tan_spawn", prompt: "Audit cache keys", cwd: dir });
        expect(spawnRes.ok).toBe(true);
        const workerId = (spawnRes.data?.worker as { id: string }).id;
        expect(workerId).toBe("tan-1");

        // Poll briefly for mock worker completion
        let output = "";
        for (let i = 0; i < 40; i++) {
          const showRes = await conn.request({ type: "tan_show", workerId });
          if (showRes.ok && (showRes.data?.worker as { status: string }).status === "completed") {
            output = String(showRes.data?.output || "");
            break;
          }
          await Bun.sleep(25);
        }
        expect(output).toContain("Tan worker analysis complete.");

        // Create persisted boulder and verify orch_stop halts it cleanly
        const plan = savePlan(dir, "live-plan", "Live Plan", "- [ ] 1. Do work\n", "executing");
        refreshBoulderFromPlan(dir, plan, { status: "executing" });
        const stopRes = await conn.request({ type: "orch_stop", reason: "test_stop" });
        expect(stopRes.ok).toBe(true);
        expect(stopRes.data?.stoppedBoulder).toBe("live-plan");
        expect(readBoulderState(dir)?.status).toBe("stopped");
      } finally {
        conn.close();
      }
    } finally {
      await daemon.shutdown("test_done");
    }

    // Verify status file + HUD + Starship badge rendering for active orchestration + tan workers
    const snap: DaemonSnapshot = {
      daemonPid: process.pid,
      shellPid: process.pid,
      status: "running",
      cwd: dir,
      activityLabel: "Working...",
      activityItalic: false,
      todoPhases: [],
      todoDone: 0,
      todoTotal: 0,
      queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
      subagents: [],
      pendingApprovals: [],
      recentActivity: [],
      streamTail: [],
      tanWorkers: [
        { id: "tan-1", prompt: "Inspect logs", status: "running", startedAt: Date.now(), outputTail: "" },
      ],
      orchestration: {
        kind: "ulw-execute",
        id: "ulw-1",
        status: "running",
        objective: "Ship Auth",
        iteration: 2,
        maxIterations: 6,
        planSlug: "ship-auth",
        planDone: 3,
        planTotal: 8,
      },
      updatedAt: Date.now(),
    };

    const statusContent = formatStatusFile(snap);
    expect(statusContent).toContain("tan_running=1");
    expect(statusContent).toContain("orch_kind=ulw-execute");
    expect(statusContent).toContain("orch_label=ship-auth 3/8");

    const hudLines = renderHudLines({
      snapshot: snap,
      width: 80,
      height: 16,
      spinnerFrame: 0,
      expandedTodos: false,
      streamMode: false,
      composerMode: "steer",
      composerText: "",
      composerCursor: 0,
      focused: false,
    });
    const hudText = hudLines.join("\n");
    expect(hudText).toContain("3/8");
    expect(hudText).toContain("tan:1");
    expect(hudText).toContain("Orch");

    const badgeStatusPath = join(dir, "badge.status");
    writeFileSync(badgeStatusPath, statusContent, "utf8");
    const starship = spawnSync(join(REPO_ROOT, "bin/omp-starship-model"), [], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        NO_COLOR: "1",
        OMP_ZSH_DAEMON_STATUS_FILE: badgeStatusPath,
        OMP_ZSH_SESSION_ID: "",
        OMP_ZSH_SESSION_FILE: "",
        OMP_ZSH_MODEL_OVERRIDE: "openai/gpt-5.4:high",
      },
    });
    expect(starship.status).toBe(0);
    expect(starship.stdout).toContain("🪨 ship-auth 3/8");
    expect(starship.stdout).toContain("⚡ tan 1");
  });
});
