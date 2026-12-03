#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { writeStateFile } from "../session.ts";
import { buildUltraworkDirective } from "./intent-gate.ts";
import { sendOrchestrationNotification } from "./notify.ts";
import {
  NOTEPAD_KINDS,
  appendLedgerEntry,
  appendNotepadEntry,
  clearBoulderState,
  clearStopFlag,
  extractAndRecordNotepadBlocks,
  generateLoopId,
  getActiveLoopRecord,
  getNotepadFilePath,
  hasStopFlag,
  listLoopRecords,
  markPlanCheckbox,
  parsePlanMarkdown,
  readBoulderState,
  readLedgerEntries,
  readNotepadDigest,
  readPlan,
  refreshBoulderFromPlan,
  resolveWorkspaceRoot,
  stopAllOrchestration,
  syncPlanWithLocalArtifact,
  updatePlanStatus,
  writeBoulderState,
  writeLoopRecord,
  type NotepadKind,
  type OrchLoopRecord,
  type ParsedPlan,
} from "./orch-state.ts";
import { executeRpcTurn, type TurnExecutor } from "./rpc-turn.ts";
import {
  formatVerifyGateReport,
  runVerificationGate,
  type VerifyGateResult,
} from "./verify-gate.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";

/**
 * Checks whether assistant output satisfies an explicit Ralph completion promise.
 * Matches `<promise>TEXT</promise>` (case-insensitive tag, exact trimmed text)
 * or a standalone line matching `TEXT` outside fenced code blocks.
 */
export function matchesCompletionPromise(assistantText: string, promise: string): boolean {
  const target = promise.trim();
  if (!target) return false;
  const tagRe = /<promise>([\s\S]*?)<\/promise>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(assistantText)) !== null) {
    if ((m[1] || "").trim() === target) return true;
  }
  const withoutFences = assistantText.replace(/```[\s\S]*?```/g, "");
  for (const line of withoutFences.split("\n")) {
    if (line.trim() === target) return true;
  }
  return false;
}

export interface RalphLoopOptions {
  cwd: string;
  objective: string;
  completionPromise?: string;
  maxIterations?: number;
  verifyGate?: boolean;
  includeQa?: boolean;
  checkCommands?: string[];
  model?: string;
  sessionId?: string;
  stateFile?: string;
  streamOutput?: boolean;
  turnExecutor?: TurnExecutor;
  verifyRunner?: typeof runVerificationGate;
  signal?: AbortSignal;
  onProgress?: (record: OrchLoopRecord) => void;
}

export interface RalphLoopResult {
  ok: boolean;
  record: OrchLoopRecord;
  sessionId?: string;
  sessionFile?: string;
  model?: string;
  lastVerdict?: VerifyGateResult;
  error?: string;
}

/**
 * Runs an evidence-audited Ralph / Goal autonomous loop:
 * iterates until completion promise (or clean task finish) AND optional
 * independent verification gate approves, or hits `maxIterations` / `:stop`.
 */
export async function runRalphLoop(opts: RalphLoopOptions): Promise<RalphLoopResult> {
  const root = resolveWorkspaceRoot(opts.cwd);
  clearStopFlag(root);

  const executor = opts.turnExecutor || executeRpcTurn;
  const verifier = opts.verifyRunner || runVerificationGate;
  const maxIterations = Math.max(1, opts.maxIterations ?? 5);
  const useColor = Boolean(process.stderr.isTTY);
  const log = (msg: string) => {
    if (opts.streamOutput !== false) {
      process.stderr.write(`${useColor ? DIM : ""}${msg}${useColor ? RESET : ""}\n`);
    }
  };

  let record: OrchLoopRecord = writeLoopRecord(root, {
    id: generateLoopId("ralph"),
    kind: "ralph",
    objective: opts.objective,
    status: "running",
    iteration: 0,
    maxIterations,
    completionPromise: opts.completionPromise,
    verifyGate: Boolean(opts.verifyGate),
    sessionId: opts.sessionId,
    startedAt: Date.now(),
    updatedAt: Date.now(),
  });
  opts.onProgress?.(record);

  let sessionId = opts.sessionId;
  let sessionFile: string | undefined;
  let model = opts.model;
  let lastFindings: string[] = [];
  let lastVerdict: VerifyGateResult | undefined;

  for (let iter = 1; iter <= maxIterations; iter++) {
    if (opts.signal?.aborted || hasStopFlag(root)) {
      record = writeLoopRecord(root, { ...record, status: "stopped", lastSummary: "Stopped by user" });
      opts.onProgress?.(record);
      return { ok: false, record, sessionId, sessionFile, model, error: "Loop stopped." };
    }

    record = writeLoopRecord(root, { ...record, status: "running", iteration: iter, sessionId });
    opts.onProgress?.(record);
    log(`── [ralph ${iter}/${maxIterations}] ${opts.objective}`);

    const promptLines: string[] = [];
    if (iter === 1) {
      promptLines.push(`Autonomous Loop Objective (iteration ${iter}/${maxIterations}):`, opts.objective);
    } else {
      promptLines.push(`Continue Autonomous Loop (iteration ${iter}/${maxIterations}) for:`, opts.objective);
      if (lastFindings.length > 0) {
        promptLines.push(
          "\nPrevious verification gate REJECTED completion with these concrete findings (resolve every one before claiming completion):",
          ...lastFindings.map((f) => `- ${f}`),
        );
      } else {
        promptLines.push("\nCompletion criteria not yet met. Inspect remaining work, fix gaps, verify with real checks, and finish cleanly.");
      }
    }
    if (opts.completionPromise) {
      promptLines.push(
        `\nONLY when the entire objective is implemented AND verified with real evidence, include <promise>${opts.completionPromise}</promise> at the end of your reply.`,
      );
    }

    const turnRes = await executor({
      prompt: promptLines.join("\n"),
      cwd: opts.cwd,
      sessionId,
      model: opts.model,
      appendSystemPrompt: buildUltraworkDirective(root),
      streamOutput: opts.streamOutput !== false,
      signal: opts.signal,
      env: { ...process.env, OMP_ZSH_ORCH: "1" },
    });

    if (turnRes.sessionId) sessionId = turnRes.sessionId;
    if (turnRes.sessionFile) sessionFile = turnRes.sessionFile;
    if (turnRes.model) model = turnRes.model;
    if (opts.stateFile && sessionId) {
      writeStateFile(opts.stateFile, { sessionId, sessionFile, model });
    }

    if (turnRes.status === "aborted" || opts.signal?.aborted || hasStopFlag(root)) {
      record = writeLoopRecord(root, { ...record, status: "stopped", sessionId, lastSummary: "Aborted" });
      opts.onProgress?.(record);
      return { ok: false, record, sessionId, sessionFile, model, error: "Loop aborted." };
    }

    if (!turnRes.ok) {
      record = writeLoopRecord(root, {
        ...record,
        status: "failed",
        sessionId,
        lastSummary: turnRes.error || "Turn failed",
      });
      opts.onProgress?.(record);
      appendLedgerEntry(root, {
        kind: "loop_end",
        loopId: record.id,
        verdict: "FAIL",
        summary: `Iteration ${iter} failed: ${turnRes.error || "unknown error"}`,
      });
      return { ok: false, record, sessionId, sessionFile, model, error: turnRes.error };
    }

    const promiseSatisfied = opts.completionPromise
      ? matchesCompletionPromise(turnRes.text, opts.completionPromise)
      : true;

    appendLedgerEntry(root, {
      kind: "loop_iter",
      loopId: record.id,
      verdict: promiseSatisfied ? "PASS" : "REVISE",
      summary: `Iteration ${iter}/${maxIterations}: promise=${promiseSatisfied ? "matched" : "pending"} (${turnRes.toolCalls} tool calls)`,
    });

    if (!promiseSatisfied) {
      lastFindings = [];
      continue;
    }

    if (opts.verifyGate) {
      record = writeLoopRecord(root, { ...record, status: "verifying", sessionId });
      opts.onProgress?.(record);
      log(`[verify-gate] Auditing iteration ${iter}/${maxIterations}…`);
      lastVerdict = await verifier({
        cwd: opts.cwd,
        objective: opts.objective,
        checkCommands: opts.checkCommands,
        includeQa: opts.includeQa,
        model: opts.model,
        signal: opts.signal,
      });
      if (opts.streamOutput !== false) {
        process.stderr.write(formatVerifyGateReport(lastVerdict, useColor));
      }
      if (!lastVerdict.approved) {
        lastFindings = lastVerdict.findings.length > 0 ? lastVerdict.findings : [lastVerdict.summary];
        record = writeLoopRecord(root, {
          ...record,
          status: "running",
          lastVerdict: lastVerdict.verdict,
          lastSummary: lastVerdict.summary,
        });
        opts.onProgress?.(record);
        continue;
      }
    }

    record = writeLoopRecord(root, {
      ...record,
      status: "completed",
      sessionId,
      lastVerdict: lastVerdict?.verdict || "APPROVE",
      lastSummary: lastVerdict?.summary || `Completed in ${iter} iteration(s).`,
    });
    opts.onProgress?.(record);
    appendLedgerEntry(root, {
      kind: "loop_end",
      loopId: record.id,
      verdict: "APPROVE",
      summary: `Ralph loop completed in ${iter}/${maxIterations} iteration(s).`,
    });
    sendOrchestrationNotification("omp-zsh ralph complete", `${opts.objective.slice(0, 80)} (${iter}/${maxIterations})`);
    return { ok: true, record, sessionId, sessionFile, model, lastVerdict };
  }

  record = writeLoopRecord(root, {
    ...record,
    status: "max_iterations",
    sessionId,
    lastSummary: `Reached max iterations (${maxIterations}) without verified completion.`,
  });
  opts.onProgress?.(record);
  appendLedgerEntry(root, {
    kind: "loop_end",
    loopId: record.id,
    verdict: "FAIL",
    summary: `Reached max iterations (${maxIterations}).`,
  });
  sendOrchestrationNotification("omp-zsh ralph stopped", `Max iterations (${maxIterations}) reached`);
  return {
    ok: false,
    record,
    sessionId,
    sessionFile,
    model,
    lastVerdict,
    error: `Reached max iterations (${maxIterations}) without verified completion.`,
  };
}

export interface BoulderExecuteOptions {
  cwd: string;
  planSlug?: string;
  worktreePath?: string | boolean;
  verifyGate?: boolean;
  includeQa?: boolean;
  checkCommands?: string[];
  makePr?: boolean;
  ship?: boolean;
  maxIterations?: number;
  model?: string;
  sessionId?: string;
  sessionFile?: string;
  stateFile?: string;
  streamOutput?: boolean;
  turnExecutor?: TurnExecutor;
  verifyRunner?: typeof runVerificationGate;
  signal?: AbortSignal;
  onProgress?: (record: OrchLoopRecord) => void;
}

export interface BoulderExecuteResult {
  ok: boolean;
  plan?: ParsedPlan;
  record?: OrchLoopRecord;
  sessionId?: string;
  sessionFile?: string;
  model?: string;
  worktreePath?: string;
  prUrl?: string;
  error?: string;
}

function ensurePlanWorktree(root: string, slug: string, requested: string | boolean): { path: string; branch: string } | { error: string } {
  const branch = `feat/${slug}`;
  const targetDir =
    typeof requested === "string" && requested.trim()
      ? resolve(root, requested.trim())
      : resolve(dirname(root), `${basename(root)}-${slug}`);
  if (existsSync(targetDir)) {
    return { path: targetDir, branch };
  }
  // Try creating branch first; if branch already exists, attach it
  let res = spawnSync("git", ["-C", root, "worktree", "add", "-b", branch, targetDir], {
    encoding: "utf8",
    timeout: 15000,
  });
  if (res.status !== 0) {
    res = spawnSync("git", ["-C", root, "worktree", "add", targetDir, branch], {
      encoding: "utf8",
      timeout: 15000,
    });
  }
  if (res.status !== 0) {
    return { error: (res.stderr || res.stdout || "git worktree add failed").trim() };
  }
  return { path: targetDir, branch };
}

function maybeCreateOrCheckPr(
  cwd: string,
  plan: ParsedPlan,
  ship: boolean,
): { ok: boolean; url?: string; message: string } {
  const which = spawnSync("gh", ["--version"], { encoding: "utf8", timeout: 3000 });
  if (which.status !== 0) {
    return { ok: false, message: "gh CLI not found; skipping PR creation." };
  }
  const existing = spawnSync("gh", ["pr", "view", "--json", "url", "--jq", ".url"], {
    cwd,
    encoding: "utf8",
    timeout: 10000,
  });
  let prUrl = existing.status === 0 ? (existing.stdout || "").trim() : "";
  if (!prUrl) {
    const body = `Automated execution of plan \`${plan.slug}\` (${plan.doneCount}/${plan.totalCount} tasks verified).\n\nTopic: ${plan.topic}`;
    const create = spawnSync(
      "gh",
      ["pr", "create", "--title", plan.topic.slice(0, 72), "--body", body],
      { cwd, encoding: "utf8", timeout: 20000 },
    );
    if (create.status !== 0) {
      return { ok: false, message: (create.stderr || create.stdout || "gh pr create failed").trim() };
    }
    prUrl = (create.stdout || "").trim().split("\n").pop()?.trim() || "";
  }
  if (ship && prUrl) {
    const checks = spawnSync("gh", ["pr", "checks", "--watch=false"], {
      cwd,
      encoding: "utf8",
      timeout: 15000,
    });
    const checkSummary = (checks.stdout || checks.stderr || "").trim().slice(0, 240);
    return { ok: true, url: prUrl, message: `PR ready: ${prUrl}${checkSummary ? `\n${checkSummary}` : ""}` };
  }
  return { ok: true, url: prUrl || undefined, message: prUrl ? `PR created: ${prUrl}` : "PR step completed." };
}

/**
 * Executes a Boulder-tracked plan task-by-task (`:ulw-execute` / `:boulder resume`),
 * accumulating wisdom in `.omp-zsh/notepads/<slug>/`, verifying each task via the
 * verification gate before flipping `- [ ]` → `- [x]`, and logging receipts to
 * `.omp-zsh/ledger.jsonl`.
 */
export async function runBoulderExecute(opts: BoulderExecuteOptions): Promise<BoulderExecuteResult> {
  const root = resolveWorkspaceRoot(opts.cwd);
  clearStopFlag(root);

  const existingBoulder = readBoulderState(root);
  const slug = opts.planSlug || existingBoulder?.activePlan;
  if (!slug) {
    return { ok: false, error: "No active boulder plan. Create one with ':ulw-plan <topic>' or ':plan save <slug>'." };
  }

  let plan = readPlan(root, slug);
  if (!plan) {
    return { ok: false, error: `Plan '${slug}' not found under ${root}/.omp-zsh/plans/.` };
  }

  let execCwd = opts.cwd;
  let worktreePath = existingBoulder?.activePlan === plan.slug ? existingBoulder.worktreePath : undefined;
  let branch = existingBoulder?.activePlan === plan.slug ? existingBoulder.branch : undefined;

  if (opts.worktreePath) {
    const wt = ensurePlanWorktree(root, plan.slug, opts.worktreePath);
    if ("error" in wt) {
      return { ok: false, plan, error: `Worktree setup failed: ${wt.error}` };
    }
    worktreePath = wt.path;
    branch = wt.branch;
    execCwd = wt.path;
  } else if (worktreePath && existsSync(worktreePath)) {
    execCwd = worktreePath;
  }

  const verifyGate = opts.verifyGate !== false;
  const executor = opts.turnExecutor || executeRpcTurn;
  const verifier = opts.verifyRunner || runVerificationGate;
  const remainingInitial = plan.checkboxes.filter((c) => !c.checked).length;
  const maxIterations = Math.max(1, opts.maxIterations ?? Math.max(remainingInitial * 2, 4));
  const useColor = Boolean(process.stderr.isTTY);
  const log = (msg: string) => {
    if (opts.streamOutput !== false) {
      process.stderr.write(`${useColor ? DIM : ""}${msg}${useColor ? RESET : ""}\n`);
    }
  };

  // Update plan & boulder status to executing
  const executingRaw = updatePlanStatus(plan.raw, "executing");
  writeFileSync(plan.path, executingRaw, "utf8");
  plan = parsePlanMarkdown(executingRaw, plan.slug, plan.path);
  syncPlanWithLocalArtifact(plan.path, opts.sessionFile, "to-local");
  refreshBoulderFromPlan(root, plan, {
    status: "executing",
    worktreePath,
    branch,
    makePr: opts.makePr || opts.ship || undefined,
    ship: opts.ship || undefined,
    sessionIds: opts.sessionId ? [opts.sessionId] : [],
  });

  let record: OrchLoopRecord = writeLoopRecord(root, {
    id: generateLoopId("ulw-execute"),
    kind: "ulw-execute",
    objective: `${plan.slug}: ${plan.topic}`,
    status: "running",
    iteration: 0,
    maxIterations,
    verifyGate,
    planSlug: plan.slug,
    sessionId: opts.sessionId,
    worktreePath,
    startedAt: Date.now(),
    updatedAt: Date.now(),
  });
  opts.onProgress?.(record);

  let sessionId = opts.sessionId;
  let sessionFile = opts.sessionFile;
  let model = opts.model;
  let retryFindings: string[] = [];

  for (let iter = 1; iter <= maxIterations; iter++) {
    if (opts.signal?.aborted || hasStopFlag(root)) {
      refreshBoulderFromPlan(root, plan, { status: "stopped" });
      record = writeLoopRecord(root, { ...record, status: "stopped", sessionId, lastSummary: "Stopped by user" });
      opts.onProgress?.(record);
      return { ok: false, plan, record, sessionId, sessionFile, model, worktreePath, error: "Execution stopped." };
    }

    // Re-read plan on every iteration so external edits (`:plan edit`) take effect immediately
    plan = readPlan(root, plan.slug) || plan;
    const nextTask = plan.checkboxes.find((c) => !c.checked);
    if (!nextTask) break;

    record = writeLoopRecord(root, {
      ...record,
      status: "running",
      iteration: iter,
      sessionId,
      lastSummary: `Task #${nextTask.index}: ${nextTask.title}`,
    });
    refreshBoulderFromPlan(root, plan, {
      status: "executing",
      currentTask: nextTask.title,
      sessionIds: sessionId ? [sessionId] : [],
    });
    opts.onProgress?.(record);
    log(`── [boulder ${plan.slug} · ${plan.doneCount}/${plan.totalCount} done · iter ${iter}/${maxIterations}] Task #${nextTask.index}: ${nextTask.title}`);

    const notepadDigest = readNotepadDigest(root, plan.slug, 4096);
    const taskPromptParts = [
      `Executing Boulder plan '${plan.slug}' (${plan.doneCount}/${plan.totalCount} tasks complete).`,
      `Current Target Task (#${nextTask.index}): ${nextTask.title}`,
      "",
      "Full Plan Reference:",
      plan.body,
    ];
    if (notepadDigest) {
      taskPromptParts.push("", "Accumulated Wisdom Notepads (do NOT repeat past mistakes):", notepadDigest);
    }
    if (retryFindings.length > 0) {
      taskPromptParts.push(
        "",
        "Previous verification gate REJECTED this task with concrete findings (fix ALL of them):",
        ...retryFindings.map((f) => `- ${f}`),
      );
    }
    taskPromptParts.push(
      "",
      `Implement ONLY Task #${nextTask.index} cleanly and verify it with concrete commands/tests.`,
      "Optional: record reusable insights using `<learning>...</learning>`, `<decision>...</decision>`, or `<issue>...</issue>` tags so subsequent tasks inherit them.",
    );

    const turnRes = await executor({
      prompt: taskPromptParts.join("\n"),
      cwd: execCwd,
      sessionId,
      model: opts.model,
      appendSystemPrompt: buildUltraworkDirective(root, plan.slug),
      streamOutput: opts.streamOutput !== false,
      signal: opts.signal,
      env: { ...process.env, OMP_ZSH_ORCH: "1" },
    });

    if (turnRes.sessionId) sessionId = turnRes.sessionId;
    if (turnRes.sessionFile) sessionFile = turnRes.sessionFile;
    if (turnRes.model) model = turnRes.model;
    if (opts.stateFile && sessionId) {
      writeStateFile(opts.stateFile, { sessionId, sessionFile, model });
    }

    if (turnRes.status === "aborted" || opts.signal?.aborted || hasStopFlag(root)) {
      refreshBoulderFromPlan(root, plan, { status: "stopped" });
      record = writeLoopRecord(root, { ...record, status: "stopped", sessionId, lastSummary: "Aborted" });
      opts.onProgress?.(record);
      return { ok: false, plan, record, sessionId, sessionFile, model, worktreePath, error: "Execution aborted." };
    }

    if (!turnRes.ok) {
      refreshBoulderFromPlan(root, plan, { status: "paused" });
      record = writeLoopRecord(root, { ...record, status: "failed", sessionId, lastSummary: turnRes.error || "Turn failed" });
      opts.onProgress?.(record);
      return { ok: false, plan, record, sessionId, sessionFile, model, worktreePath, error: turnRes.error };
    }

    // Record any emitted wisdom blocks automatically
    extractAndRecordNotepadBlocks(root, plan.slug, turnRes.text, nextTask.index);

    // Gate verification before flipping `- [ ]` -> `- [x]`
    if (verifyGate) {
      refreshBoulderFromPlan(root, plan, { status: "verifying", currentTask: nextTask.title });
      record = writeLoopRecord(root, { ...record, status: "verifying", sessionId });
      opts.onProgress?.(record);
      log(`[verify-gate] Auditing Task #${nextTask.index}: ${nextTask.title}…`);

      const verdict = await verifier({
        cwd: execCwd,
        objective: `Plan '${plan.slug}': ${plan.topic}`,
        planSlug: plan.slug,
        taskIndex: nextTask.index,
        taskTitle: nextTask.title,
        checkCommands: opts.checkCommands,
        includeQa: opts.includeQa,
        model: opts.model,
        signal: opts.signal,
      });

      if (opts.streamOutput !== false) {
        process.stderr.write(formatVerifyGateReport(verdict, useColor));
      }

      if (!verdict.approved) {
        retryFindings = verdict.findings.length > 0 ? verdict.findings : [verdict.summary];
        appendNotepadEntry(root, plan.slug, "issues", `Task #${nextTask.index} rejected by verify-gate:\n${retryFindings.map((f) => `- ${f}`).join("\n")}`, {
          taskIndex: nextTask.index,
          source: "verify-gate",
        });
        continue;
      }
    }

    // Verified! Flip checkbox `- [ ]` -> `- [x]`
    retryFindings = [];
    const currentRaw = readFileSync(plan.path, "utf8");
    const marked = markPlanCheckbox(currentRaw, nextTask.index, true);
    if (marked.changed) {
      writeFileSync(plan.path, marked.updated, "utf8");
      plan = parsePlanMarkdown(marked.updated, plan.slug, plan.path);
      syncPlanWithLocalArtifact(plan.path, sessionFile, "to-local");
      appendLedgerEntry(root, {
        kind: "checkbox_done",
        slug: plan.slug,
        loopId: record.id,
        taskIndex: nextTask.index,
        taskTitle: nextTask.title,
        verdict: "PASS",
        summary: `Verified & checked off task #${nextTask.index}: ${nextTask.title}`,
      });
    }
    refreshBoulderFromPlan(root, plan, {
      status: plan.doneCount >= plan.totalCount ? "completed" : "executing",
      sessionIds: sessionId ? [sessionId] : [],
    });
  }

  plan = readPlan(root, plan.slug) || plan;
  const allDone = plan.totalCount === 0 || plan.doneCount >= plan.totalCount;
  if (allDone) {
    const doneRaw = updatePlanStatus(plan.raw, "completed");
    writeFileSync(plan.path, doneRaw, "utf8");
    plan = parsePlanMarkdown(doneRaw, plan.slug, plan.path);
    syncPlanWithLocalArtifact(plan.path, sessionFile, "to-local");
    refreshBoulderFromPlan(root, plan, { status: "completed", currentTask: undefined });
    record = writeLoopRecord(root, {
      ...record,
      status: "completed",
      sessionId,
      lastSummary: `All ${plan.totalCount} task(s) verified and complete.`,
    });
    opts.onProgress?.(record);
    appendLedgerEntry(root, {
      kind: "loop_end",
      slug: plan.slug,
      loopId: record.id,
      verdict: "APPROVE",
      summary: `Boulder execution completed (${plan.doneCount}/${plan.totalCount} tasks).`,
    });

    let prUrl: string | undefined;
    if (opts.makePr || opts.ship) {
      const pr = maybeCreateOrCheckPr(execCwd, plan, Boolean(opts.ship));
      prUrl = pr.url;
      if (opts.streamOutput !== false) {
        process.stderr.write(`${pr.ok ? GREEN : YELLOW}${pr.message}${RESET}\n`);
      }
    }

    sendOrchestrationNotification("omp-zsh boulder complete", `${plan.slug} (${plan.doneCount}/${plan.totalCount} tasks)`);
    return { ok: true, plan, record, sessionId, sessionFile, model, worktreePath, prUrl };
  }

  refreshBoulderFromPlan(root, plan, { status: "paused" });
  record = writeLoopRecord(root, {
    ...record,
    status: "max_iterations",
    sessionId,
    lastSummary: `Paused at ${plan.doneCount}/${plan.totalCount} tasks after ${maxIterations} iteration(s).`,
  });
  opts.onProgress?.(record);
  sendOrchestrationNotification("omp-zsh boulder paused", `${plan.slug} (${plan.doneCount}/${plan.totalCount} tasks)`);
  return {
    ok: false,
    plan,
    record,
    sessionId,
    sessionFile,
    model,
    worktreePath,
    error: `Reached max iterations (${maxIterations}); ${plan.doneCount}/${plan.totalCount} tasks complete. Resume with ':boulder resume'.`,
  };
}

export function formatBoulderStatus(cwd: string, useColor = true): string {
  const root = resolveWorkspaceRoot(cwd);
  const boulder = readBoulderState(root);
  const activeLoop = getActiveLoopRecord(root);
  const lines: string[] = [];

  if (!boulder) {
    lines.push(useColor ? `${DIM}No active boulder plan in ${root}.${RESET}` : `No active boulder plan in ${root}.`);
  } else {
    const plan = readPlan(root, boulder.activePlan);
    const done = plan ? plan.doneCount : boulder.completedCount;
    const total = plan ? plan.totalCount : boulder.totalCount;
    const statusColor =
      boulder.status === "completed"
        ? GREEN
        : boulder.status === "executing" || boulder.status === "verifying"
          ? CYAN
          : boulder.status === "stopped"
            ? RED
            : YELLOW;
    lines.push(
      useColor
        ? `${BOLD}Boulder:${RESET} ${CYAN}${boulder.activePlan}${RESET} [${statusColor}${boulder.status}${RESET}] ${done}/${total} tasks`
        : `Boulder: ${boulder.activePlan} [${boulder.status}] ${done}/${total} tasks`,
    );
    lines.push(`  plan:     ${boulder.planPath}`);
    if (boulder.currentTask) lines.push(`  next:     ${boulder.currentTask}`);
    if (boulder.worktreePath) lines.push(`  worktree: ${boulder.worktreePath}${boulder.branch ? ` (${boulder.branch})` : ""}`);
    if (boulder.sessionIds.length > 0) lines.push(`  sessions: ${boulder.sessionIds.slice(-3).join(", ")}`);
    if (plan && plan.checkboxes.length > 0) {
      lines.push("  tasks:");
      for (const cb of plan.checkboxes) {
        const mark = cb.checked ? (useColor ? `${GREEN}✓${RESET}` : "x") : useColor ? `${DIM}☐${RESET}` : " ";
        lines.push(`    ${mark} ${cb.index}. ${cb.title}`);
      }
    }
  }

  if (activeLoop) {
    lines.push(
      useColor
        ? `${BOLD}Active loop:${RESET} ${CYAN}${activeLoop.kind}${RESET} (${activeLoop.id}) [${activeLoop.status}] iter ${activeLoop.iteration}/${activeLoop.maxIterations} — ${activeLoop.objective}`
        : `Active loop: ${activeLoop.kind} (${activeLoop.id}) [${activeLoop.status}] iter ${activeLoop.iteration}/${activeLoop.maxIterations} — ${activeLoop.objective}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

// CLI entrypoint
if (import.meta.main) {
  const argv = process.argv.slice(2);
  const sub = (argv[0] || "boulder").toLowerCase();
  let cwd = process.cwd();
  let sessionId: string | undefined;
  let sessionFile: string | undefined;
  let stateFile: string | undefined;
  let model: string | undefined;
  let promise: string | undefined;
  let maxIterations: number | undefined;
  let verifyGate: boolean | undefined;
  let includeQa = false;
  let worktreePath: string | boolean = false;
  let makePr = false;
  let ship = false;
  let jsonOut = false;
  const checkCommands: string[] = [];
  const pos: string[] = [];

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    } else if (a === "--cwd" && i + 1 < argv.length) {
      cwd = argv[++i]!;
    } else if (a === "--session" && i + 1 < argv.length) {
      sessionId = argv[++i]!;
    } else if (a === "--session-file" && i + 1 < argv.length) {
      sessionFile = argv[++i]!;
    } else if (a === "--state-file" && i + 1 < argv.length) {
      stateFile = argv[++i]!;
    } else if ((a === "-m" || a === "--model") && i + 1 < argv.length) {
      model = argv[++i]!;
    } else if ((a === "--promise" || a === "--completion-promise") && i + 1 < argv.length) {
      promise = argv[++i]!;
    } else if (a.startsWith("--completion-promise=")) {
      promise = a.slice("--completion-promise=".length);
    } else if (a.startsWith("--promise=")) {
      promise = a.slice("--promise=".length);
    } else if ((a === "--max" || a === "--max-iterations") && i + 1 < argv.length) {
      maxIterations = Number.parseInt(argv[++i]!, 10) || undefined;
    } else if (a.startsWith("--max-iterations=")) {
      maxIterations = Number.parseInt(a.slice("--max-iterations=".length), 10) || undefined;
    } else if (a === "--verify-gate" || a === "--verify") {
      verifyGate = true;
    } else if (a === "--no-verify-gate" || a === "--no-verify") {
      verifyGate = false;
    } else if (a === "--qa") {
      includeQa = true;
    } else if ((a === "--check" || a === "-c") && i + 1 < argv.length) {
      checkCommands.push(argv[++i]!);
    } else if (a === "--worktree") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        worktreePath = argv[++i]!;
      } else {
        worktreePath = true;
      }
    } else if (a === "--make-pr") {
      makePr = true;
    } else if (a === "--ship") {
      ship = true;
      makePr = true;
    } else if (a === "--json") {
      jsonOut = true;
    } else {
      pos.push(a);
    }
  }

  const useColor = Boolean(process.stdout.isTTY);
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());
  process.on("SIGTERM", () => controller.abort());

  if (sub === "ralph") {
    const objective = pos.join(" ").trim();
    if (!objective) {
      process.stderr.write(
        `${RED}Usage: :ralph [--promise <TEXT>] [--max <N>] [--verify-gate] [--qa] [--check <cmd>] [--bg] [-m <model>] <task>${RESET}\n`,
      );
      process.exit(1);
    }
    const res = await runRalphLoop({
      cwd,
      objective,
      completionPromise: promise,
      maxIterations,
      verifyGate: verifyGate ?? process.env.OMP_ZSH_VERIFY_GATE === "1",
      includeQa,
      checkCommands,
      model,
      sessionId,
      stateFile,
      streamOutput: !jsonOut,
      signal: controller.signal,
    });
    if (jsonOut) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (!res.ok && res.error) {
      process.stderr.write(`${YELLOW}${res.error}${RESET}\n`);
    }
    process.exit(res.ok ? 0 : 1);
  }

  if (sub === "execute" || sub === "ulw-execute") {
    const planSlug = pos[0];
    const res = await runBoulderExecute({
      cwd,
      planSlug,
      worktreePath,
      verifyGate: verifyGate ?? true,
      includeQa,
      checkCommands,
      makePr,
      ship,
      maxIterations,
      model,
      sessionId,
      sessionFile,
      stateFile,
      streamOutput: !jsonOut,
      signal: controller.signal,
    });
    if (jsonOut) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (!res.ok && res.error) {
      process.stderr.write(`${YELLOW}${res.error}${RESET}\n`);
    } else if (res.ok && res.plan) {
      process.stderr.write(
        `${GREEN}${BOLD}✓ Plan '${res.plan.slug}' complete${RESET} (${res.plan.doneCount}/${res.plan.totalCount} verified).\n`,
      );
    }
    process.exit(res.ok ? 0 : 1);
  }

  if (sub === "stop") {
    const stopped = stopAllOrchestration(cwd, pos.join(" ") || "stop_command");
    if (jsonOut) {
      process.stdout.write(`${JSON.stringify(stopped)}\n`);
    } else if (stopped.stoppedLoops.length > 0 || stopped.stoppedBoulder) {
      const parts: string[] = [];
      if (stopped.stoppedLoops.length > 0) parts.push(`${stopped.stoppedLoops.length} loop(s)`);
      if (stopped.stoppedBoulder) parts.push(`boulder '${stopped.stoppedBoulder}'`);
      process.stderr.write(`${YELLOW}Stopped orchestration:${RESET} ${parts.join(", ")}\n`);
    }
    process.exit(0);
  }

  if (sub === "boulder") {
    const action = (pos[0] || "status").toLowerCase();
    const rest = pos.slice(1);
    const root = resolveWorkspaceRoot(cwd);

    if (action === "status" || action === "show") {
      if (jsonOut) {
        process.stdout.write(`${JSON.stringify({ boulder: readBoulderState(root), loops: listLoopRecords(root) }, null, 2)}\n`);
      } else {
        process.stdout.write(formatBoulderStatus(root, useColor));
      }
      process.exit(0);
    }

    if (action === "resume") {
      const res = await runBoulderExecute({
        cwd,
        planSlug: rest[0],
        worktreePath,
        verifyGate: verifyGate ?? true,
        includeQa,
        checkCommands,
        makePr,
        ship,
        maxIterations,
        model,
        sessionId,
        sessionFile,
        stateFile,
        streamOutput: true,
        signal: controller.signal,
      });
      if (!res.ok && res.error) process.stderr.write(`${YELLOW}${res.error}${RESET}\n`);
      process.exit(res.ok ? 0 : 1);
    }

    if (action === "pause" || action === "stop") {
      const stopped = stopAllOrchestration(root, `boulder_${action}`);
      const b = readBoulderState(root);
      if (b && action === "pause") {
        writeBoulderState(root, { ...b, status: "paused" });
      }
      process.stdout.write(
        `${YELLOW}Boulder ${action}d${RESET}${stopped.stoppedBoulder ? ` (${stopped.stoppedBoulder})` : ""}.\n`,
      );
      process.exit(0);
    }

    if (action === "clear") {
      const removed = clearBoulderState(root);
      clearStopFlag(root);
      process.stdout.write(removed ? `${DIM}Cleared active boulder state.${RESET}\n` : `${DIM}No boulder state to clear.${RESET}\n`);
      process.exit(0);
    }

    if (action === "notepad" || action === "notes") {
      const boulder = readBoulderState(root);
      const targetSlug = rest[0] && !NOTEPAD_KINDS.includes(rest[0] as NotepadKind) ? rest[0] : boulder?.activePlan;
      const kindArg = (rest[0] && NOTEPAD_KINDS.includes(rest[0] as NotepadKind) ? rest[0] : rest[1]) as NotepadKind | undefined;
      if (!targetSlug) {
        process.stderr.write(`${RED}No active boulder plan. Specify slug: :boulder notepad <slug> [kind]${RESET}\n`);
        process.exit(1);
      }
      if (kindArg && NOTEPAD_KINDS.includes(kindArg)) {
        const p = getNotepadFilePath(root, targetSlug, kindArg);
        if (!existsSync(p)) {
          process.stderr.write(`${DIM}No ${kindArg} notepad entries for '${targetSlug}' yet.${RESET}\n`);
          process.exit(0);
        }
        process.stdout.write(readFileSync(p, "utf8"));
      } else {
        const digest = readNotepadDigest(root, targetSlug, 16384);
        if (!digest) {
          process.stderr.write(`${DIM}No notepad entries for '${targetSlug}' yet.${RESET}\n`);
          process.exit(0);
        }
        process.stdout.write(`${digest}\n`);
      }
      process.exit(0);
    }

    if (action === "ledger" || action === "audit") {
      const limit = Math.max(1, Number.parseInt(rest[0] || "20", 10) || 20);
      const entries = readLedgerEntries(root, limit);
      if (entries.length === 0) {
        process.stderr.write(`${DIM}No ledger entries recorded in ${root}/.omp-zsh/ledger.jsonl.${RESET}\n`);
        process.exit(0);
      }
      for (const e of entries) {
        const vColor =
          e.verdict === "APPROVE" || e.verdict === "PASS"
            ? GREEN
            : e.verdict === "REJECT" || e.verdict === "FAIL"
              ? RED
              : YELLOW;
        const vTag = e.verdict ? (useColor ? `[${vColor}${e.verdict}${RESET}]` : `[${e.verdict}]`) : "";
        const sha = e.gitHead ? ` (${e.gitHead})` : "";
        process.stdout.write(`${e.ts.slice(0, 19)} ${e.kind} ${vTag}${sha} ${e.summary}\n`);
      }
      process.exit(0);
    }

    process.stderr.write("Usage: :boulder [status|resume|pause|stop|notepad [slug] [kind]|ledger [N]|clear]\n");
    process.exit(1);
  }

  process.stderr.write("Usage: orchestrator.ts <ralph|execute|boulder|stop> [options]\n");
  process.exit(1);
}
