#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import {
  appendLedgerEntry,
  appendNotepadEntry,
  readBoulderState,
  readPlan,
  resolveWorkspaceRoot,
} from "./orch-state.ts";
import { executeRpcTurn, type TurnExecutor } from "./rpc-turn.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";
const CYAN = "\x1b[36m";

export type GateVerdictKind = "APPROVE" | "REJECT" | "REVISE";

export interface ParsedVerdict {
  verdict: GateVerdictKind;
  summary: string;
  findings: string[];
  raw: string;
}

export interface LocalCheckReceipt {
  command: string;
  exitCode: number;
  passed: boolean;
  outputTail: string;
  durationMs: number;
}

export interface VerifyGateStageResult {
  role: "code-reviewer" | "qa-executor" | "gate-reviewer";
  verdict: GateVerdictKind;
  summary: string;
  findings: string[];
  raw: string;
}

export interface VerifyGateResult {
  approved: boolean;
  verdict: GateVerdictKind;
  summary: string;
  findings: string[];
  gitDiffStat: string;
  localChecks: LocalCheckReceipt[];
  stages: VerifyGateStageResult[];
}

export interface VerifyGateOptions {
  cwd: string;
  objective: string;
  planSlug?: string;
  taskIndex?: number;
  taskTitle?: string;
  checkCommands?: string[];
  /** Which reviewer stages to run. Default: ["code-reviewer", "gate-reviewer"] (plus "qa-executor" when `includeQa` is true). */
  stages?: Array<"code-reviewer" | "qa-executor" | "gate-reviewer">;
  includeQa?: boolean;
  model?: string;
  streamOutput?: boolean;
  turnExecutor?: TurnExecutor;
  signal?: AbortSignal;
}

const READONLY_REVIEW_TOOLS = "read,grep,glob,lsp";
const QA_TOOLS = "read,grep,glob,bash";

/**
 * Parses a structured `VERDICT: APPROVE|REJECT|REVISE` block emitted by a reviewer.
 * Defaults conservatively to `REJECT` when a reviewer fails to emit a valid verdict.
 */
export function parseStructuredVerdict(raw: string): ParsedVerdict {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  const verdictMatch = /^\s*(?:\*\*)?VERDICT(?:\*\*)?\s*:\s*(APPROVE|APPROVED|PASS|REJECT|REJECTED|FAIL|REVISE|CHANGES_REQUESTED)\b/im.exec(
    normalized,
  );
  let verdict: GateVerdictKind = "REJECT";
  if (verdictMatch) {
    const token = verdictMatch[1]!.toUpperCase();
    if (token === "APPROVE" || token === "APPROVED" || token === "PASS") {
      verdict = "APPROVE";
    } else if (token === "REVISE" || token === "CHANGES_REQUESTED") {
      verdict = "REVISE";
    } else {
      verdict = "REJECT";
    }
  }

  const summaryMatch = /^\s*(?:\*\*)?SUMMARY(?:\*\*)?\s*:\s*(.+)$/im.exec(normalized);
  const findings: string[] = [];
  let inFindings = false;
  for (const line of normalized.split("\n")) {
    if (/^\s*(?:\*\*)?(?:FINDINGS|BLOCKERS|ISSUES)(?:\*\*)?\s*:/i.test(line)) {
      inFindings = true;
      const inline = line.replace(/^\s*(?:\*\*)?(?:FINDINGS|BLOCKERS|ISSUES)(?:\*\*)?\s*:\s*/i, "").trim();
      if (inline && !/^none$/i.test(inline)) findings.push(inline);
      continue;
    }
    if (inFindings) {
      const bullet = /^\s*(?:[-*]|\d+\.)\s+(.+)$/.exec(line);
      if (bullet) {
        const text = bullet[1]!.trim();
        if (text && !/^none$/i.test(text)) findings.push(text);
      } else if (/^\s*[A-Z_]{3,}\s*:/.test(line)) {
        inFindings = false;
      }
    }
  }

  const fallbackSummary =
    summaryMatch?.[1]?.trim() ||
    findings[0] ||
    normalized.split("\n").find((l) => l.trim().length > 0)?.slice(0, 200) ||
    (verdict === "APPROVE" ? "Approved." : "Verification gate did not emit an explicit APPROVE verdict.");

  return {
    verdict,
    summary: fallbackSummary,
    findings,
    raw: normalized,
  };
}

export function collectGitEvidence(cwd: string): { stat: string; diffExcerpt: string; statusShort: string } {
  const statusRes = spawnSync("git", ["-C", cwd, "status", "--short"], { encoding: "utf8", timeout: 4000 });
  const statRes = spawnSync("git", ["-C", cwd, "diff", "--stat", "HEAD"], { encoding: "utf8", timeout: 4000 });
  const diffRes = spawnSync("git", ["-C", cwd, "diff", "HEAD"], { encoding: "utf8", timeout: 5000, maxBuffer: 512 * 1024 });
  const statusShort = statusRes.status === 0 ? (statusRes.stdout || "").trim() : "";
  const stat = statRes.status === 0 ? (statRes.stdout || "").trim() : "";
  const rawDiff = diffRes.status === 0 ? (diffRes.stdout || "") : "";
  const diffExcerpt = rawDiff.length > 10000 ? `${rawDiff.slice(0, 10000)}\n...[diff truncated]` : rawDiff;
  return { stat, diffExcerpt, statusShort };
}

export function runLocalCheckCommands(cwd: string, commands: readonly string[]): LocalCheckReceipt[] {
  const receipts: LocalCheckReceipt[] = [];
  for (const command of commands) {
    const trimmed = command.trim();
    if (!trimmed) continue;
    const t0 = Date.now();
    const res = spawnSync("sh", ["-c", trimmed], {
      cwd,
      encoding: "utf8",
      timeout: 120000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const combined = `${res.stdout || ""}${res.stderr ? `\n${res.stderr}` : ""}`.trim();
    const lines = combined.split("\n");
    const tail = lines.slice(-30).join("\n").slice(-3000);
    const exitCode = typeof res.status === "number" ? res.status : 1;
    receipts.push({
      command: trimmed,
      exitCode,
      passed: exitCode === 0,
      outputTail: tail,
      durationMs: Date.now() - t0,
    });
  }
  return receipts;
}

/**
 * Executes the independent evidence-audited verification gate:
 *   Gate 0: Deterministic Git diff + optional local verification commands
 *   Stage 1: `code-reviewer` (read-only diff & invariant audit)
 *   Stage 2 (optional): `qa-executor` (live command/surface verification)
 *   Stage 3: `gate-reviewer` (approval-biased final judge citing concrete failures)
 */
export async function runVerificationGate(opts: VerifyGateOptions): Promise<VerifyGateResult> {
  const root = resolveWorkspaceRoot(opts.cwd);
  const executor = opts.turnExecutor || executeRpcTurn;
  const gitEv = collectGitEvidence(opts.cwd);
  const localChecks = runLocalCheckCommands(opts.cwd, opts.checkCommands || []);

  // Deterministic fail-fast: if explicit local check commands failed, reject immediately with real receipts.
  const failedLocal = localChecks.filter((c) => !c.passed);
  if (failedLocal.length > 0) {
    const findings = failedLocal.map(
      (c) => `Check failed (exit ${c.exitCode}): ${c.command}${c.outputTail ? ` — ${c.outputTail.split("\n").slice(-2).join(" | ")}` : ""}`,
    );
    const summary = `${failedLocal.length}/${localChecks.length} local verification check(s) failed.`;
    recordVerificationReceipts(root, opts, {
      approved: false,
      verdict: "REJECT",
      summary,
      findings,
      gitDiffStat: gitEv.stat,
      localChecks,
      stages: [],
    });
    return {
      approved: false,
      verdict: "REJECT",
      summary,
      findings,
      gitDiffStat: gitEv.stat,
      localChecks,
      stages: [],
    };
  }

  const stageList: Array<"code-reviewer" | "qa-executor" | "gate-reviewer"> =
    opts.stages ||
    (opts.includeQa
      ? ["code-reviewer", "qa-executor", "gate-reviewer"]
      : ["code-reviewer", "gate-reviewer"]);

  const stageResults: VerifyGateStageResult[] = [];
  const checkSummaryBlock =
    localChecks.length > 0
      ? localChecks
          .map((c) => `- \`${c.command}\` → exit ${c.exitCode} (${c.durationMs}ms)\n${c.outputTail ? `  tail: ${c.outputTail.slice(0, 600)}` : ""}`)
          .join("\n")
      : "(none configured)";

  for (const role of stageList) {
    if (opts.signal?.aborted) break;

    let stagePrompt = "";
    let tools = READONLY_REVIEW_TOOLS;
    let sysPrompt = "";

    if (role === "code-reviewer") {
      sysPrompt =
        "You are an independent read-only CODE REVIEWER. Inspect the actual diff and affected files for correctness bugs, broken callers, security issues, stubs/placeholders, and deadweight. Do NOT modify files.";
      stagePrompt = [
        `Objective: ${opts.objective}`,
        opts.taskTitle ? `Current Plan Task (#${opts.taskIndex}): ${opts.taskTitle}` : "",
        `\nGit status:\n${gitEv.statusShort || "(clean)"}`,
        `\nGit diff --stat:\n${gitEv.stat || "(no diff against HEAD)"}`,
        gitEv.diffExcerpt ? `\nGit diff excerpt:\n\`\`\`diff\n${gitEv.diffExcerpt}\n\`\`\`` : "",
        `\nLocal check receipts:\n${checkSummaryBlock}`,
        "\nRespond STRICTLY in this format:",
        "VERDICT: APPROVE | REJECT",
        "SUMMARY: <one concise sentence>",
        "FINDINGS:",
        "- <concrete file:line issue or 'None'>",
      ]
        .filter(Boolean)
        .join("\n");
    } else if (role === "qa-executor") {
      tools = QA_TOOLS;
      sysPrompt =
        "You are an independent QA EXECUTOR. Run targeted, fast verification commands (tests, typecheck, CLI smoke) covering the objective and report observed exit codes and output. Do NOT modify source files.";
      stagePrompt = [
        `Objective: ${opts.objective}`,
        opts.taskTitle ? `Current Plan Task (#${opts.taskIndex}): ${opts.taskTitle}` : "",
        `\nGit status:\n${gitEv.statusShort || "(clean)"}`,
        `\nAlready run local checks:\n${checkSummaryBlock}`,
        "\nRun the cheapest authoritative checks that verify the changed surface, then respond STRICTLY in this format:",
        "VERDICT: APPROVE | REJECT",
        "SUMMARY: <checks run and observed pass/fail counts>",
        "FINDINGS:",
        "- <failing check or 'None'>",
      ]
        .filter(Boolean)
        .join("\n");
    } else {
      sysPrompt =
        "You are the final GATE REVIEWER. Approve unless you can cite a concrete failed acceptance criterion, failing test/check, or blocking correctness bug from the evidence below. Never reject on style trivia.";
      const priorText = stageResults
        .map(
          (s) =>
            `### ${s.role}: ${s.verdict}\nSummary: ${s.summary}\nFindings:\n${s.findings.length ? s.findings.map((f) => `- ${f}`).join("\n") : "- None"}`,
        )
        .join("\n\n");
      stagePrompt = [
        `Objective: ${opts.objective}`,
        opts.taskTitle ? `Current Plan Task (#${opts.taskIndex}): ${opts.taskTitle}` : "",
        `\nGit diff --stat:\n${gitEv.stat || "(no diff against HEAD)"}`,
        `\nLocal check receipts:\n${checkSummaryBlock}`,
        priorText ? `\nPrior reviewer evidence:\n${priorText}` : "",
        "\nDecide whether the work satisfies the objective with observed evidence. Respond STRICTLY in this format:",
        "VERDICT: APPROVE | REJECT",
        "SUMMARY: <one concise sentence>",
        "FINDINGS:",
        "- <blocking failed criterion or 'None'>",
      ]
        .filter(Boolean)
        .join("\n");
    }

    const res = await executor({
      prompt: stagePrompt,
      cwd: opts.cwd,
      noSession: true,
      model: opts.model,
      tools,
      appendSystemPrompt: sysPrompt,
      streamOutput: false,
      signal: opts.signal,
    });

    const parsed = res.ok
      ? parseStructuredVerdict(res.text)
      : {
          verdict: "REJECT" as GateVerdictKind,
          summary: res.error || `${role} execution failed`,
          findings: [res.error || `${role} failed to complete`],
          raw: res.text,
        };

    stageResults.push({
      role,
      verdict: parsed.verdict,
      summary: parsed.summary,
      findings: parsed.findings,
      raw: parsed.raw,
    });
  }

  const gateStage = stageResults.find((s) => s.role === "gate-reviewer") || stageResults[stageResults.length - 1];
  const approved = Boolean(gateStage && gateStage.verdict === "APPROVE");
  const allFindings = stageResults.flatMap((s) =>
    s.verdict === "APPROVE" ? [] : s.findings.map((f) => `[${s.role}] ${f}`),
  );
  const verdict: GateVerdictKind = approved ? "APPROVE" : gateStage?.verdict || "REJECT";
  const summary = gateStage?.summary || (approved ? "Verification gate approved." : "Verification gate rejected.");

  const finalResult: VerifyGateResult = {
    approved,
    verdict,
    summary,
    findings: allFindings,
    gitDiffStat: gitEv.stat,
    localChecks,
    stages: stageResults,
  };

  recordVerificationReceipts(root, opts, finalResult);
  return finalResult;
}

function recordVerificationReceipts(root: string, opts: VerifyGateOptions, result: VerifyGateResult): void {
  appendLedgerEntry(root, {
    kind: "verify_gate",
    slug: opts.planSlug,
    taskIndex: opts.taskIndex,
    taskTitle: opts.taskTitle,
    verdict: result.approved ? "APPROVE" : "REJECT",
    summary: result.summary,
    details: {
      objective: opts.objective.slice(0, 240),
      localChecks: result.localChecks.map((c) => ({ command: c.command, exitCode: c.exitCode })),
      stages: result.stages.map((s) => ({ role: s.role, verdict: s.verdict, summary: s.summary })),
      findings: result.findings.slice(0, 12),
    },
  });

  if (opts.planSlug) {
    const lines = [
      `Verdict: **${result.verdict}** — ${result.summary}`,
      ...result.localChecks.map((c) => `- Check \`${c.command}\`: ${c.passed ? "PASS" : `FAIL (exit ${c.exitCode})`}`),
      ...result.stages.map((s) => `- ${s.role}: ${s.verdict} — ${s.summary}`),
      ...result.findings.map((f) => `- Finding: ${f}`),
    ];
    appendNotepadEntry(root, opts.planSlug, "verification", lines.join("\n"), {
      taskIndex: opts.taskIndex,
      source: "verify-gate",
    });
  }
}

export function formatVerifyGateReport(result: VerifyGateResult, useColor = true): string {
  const badge = result.approved
    ? useColor
      ? `${GREEN}${BOLD}✓ VERIFY GATE: APPROVE${RESET}`
      : "✓ VERIFY GATE: APPROVE"
    : useColor
      ? `${RED}${BOLD}✗ VERIFY GATE: ${result.verdict}${RESET}`
      : `✗ VERIFY GATE: ${result.verdict}`;
  const lines = [badge, result.summary];
  if (result.localChecks.length > 0) {
    for (const c of result.localChecks) {
      const st = c.passed ? (useColor ? `${GREEN}PASS${RESET}` : "PASS") : useColor ? `${RED}FAIL${RESET}` : "FAIL";
      lines.push(`  [${st}] ${c.command} (${c.durationMs}ms)`);
    }
  }
  for (const s of result.stages) {
    const color = s.verdict === "APPROVE" ? GREEN : YELLOW;
    const tag = useColor ? `${color}${s.verdict}${RESET}` : s.verdict;
    lines.push(`  ${useColor ? CYAN : ""}${s.role}${useColor ? RESET : ""}: ${tag} — ${s.summary}`);
  }
  if (result.findings.length > 0) {
    lines.push(useColor ? `${DIM}Findings:${RESET}` : "Findings:");
    for (const f of result.findings) {
      lines.push(`  - ${f}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

// CLI entrypoint:
//   bun src/next/verify-gate.ts [--cwd DIR] [--plan SLUG] [--qa] [--check CMD]... [-m MODEL] [--json] [-- OBJECTIVE]
if (import.meta.main) {
  const argv = process.argv.slice(2);
  let cwd = process.cwd();
  let planSlug: string | undefined;
  let includeQa = false;
  let model: string | undefined;
  let jsonOut = false;
  const checkCommands: string[] = [];
  const pos: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    } else if (a === "--cwd" && i + 1 < argv.length) {
      cwd = argv[++i]!;
    } else if (a === "--plan" && i + 1 < argv.length) {
      planSlug = argv[++i]!;
    } else if (a === "--qa") {
      includeQa = true;
    } else if ((a === "--check" || a === "-c") && i + 1 < argv.length) {
      checkCommands.push(argv[++i]!);
    } else if ((a === "-m" || a === "--model") && i + 1 < argv.length) {
      model = argv[++i]!;
    } else if (a === "--json") {
      jsonOut = true;
    } else if (a === "--help" || a === "-h") {
      process.stdout.write(
        "Usage: :verify [--plan <slug>] [--qa] [--check <cmd>] [-m <model>] [--json] [objective]\n",
      );
      process.exit(0);
    } else {
      pos.push(a);
    }
  }

  const boulder = readBoulderState(cwd);
  if (!planSlug && boulder?.activePlan) planSlug = boulder.activePlan;
  const plan = planSlug ? readPlan(cwd, planSlug) : null;
  const objective =
    pos.join(" ").trim() ||
    (plan ? `Verify plan '${plan.slug}': ${plan.topic}` : "Verify current working tree changes against correctness and tests.");

  const res = await runVerificationGate({
    cwd,
    objective,
    planSlug: plan?.slug || planSlug,
    checkCommands,
    includeQa,
    model,
  });

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(formatVerifyGateReport(res, Boolean(process.stdout.isTTY)));
  }
  process.exit(res.approved ? 0 : 1);
}
