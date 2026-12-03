#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { runFzf } from "../fzf.ts";
import { readConfigModelRole } from "../session.ts";
import {
  appendLedgerEntry,
  appendNotepadEntry,
  getPlanPath,
  listPlans,
  normalizeTasksToCheckboxes,
  parsePlanMarkdown,
  readBoulderState,
  readPlan,
  refreshBoulderFromPlan,
  renderPlanMarkdown,
  resolveSessionPlanPath,
  resolveWorkspaceRoot,
  savePlan,
  slugifyPlanName,
  syncPlanWithLocalArtifact,
  updatePlanStatus,
  type ParsedPlan,
} from "./orch-state.ts";
import { executeRpcTurn, type TurnExecutor } from "./rpc-turn.ts";
import { parseStructuredVerdict } from "./verify-gate.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";

const PLAN_READONLY_TOOLS = "read,grep,glob,web_search,lsp,todo";

/**
 * Extracts the latest assistant text message from a session JSONL file so `:plan save`
 * or `:plan edit` can seed a plan artifact from an earlier `:plan <prompt>` turn.
 */
export function extractLastAssistantTextFromSession(sessionFile?: string): string | null {
  if (!sessionFile || !existsSync(sessionFile)) return null;
  try {
    const lines = readFileSync(sessionFile, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim();
      if (!line || !line.startsWith("{")) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (obj.type !== "message" || !obj.message || typeof obj.message !== "object") continue;
      const msg = obj.message as Record<string, unknown>;
      if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
      const text = msg.content
        .filter((b): b is { type: string; text: string } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"))
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (text) return text;
    }
  } catch {
    // ignore unreadable session file
  }
  return null;
}

/**
 * Resolves the target plan file for `:plan show` / `:plan edit` / `:plan approve`:
 * 1. Explicit slug → `.omp-zsh/plans/<slug>.md`
 * 2. Active `.omp-zsh/boulder.json` plan (if present)
 * 3. Active session's `local://plan.md` (§2.5 native OMP plan artifact)
 * 4. Most recently modified `.omp-zsh/plans/*.md`
 */
export function resolveActivePlanTarget(
  cwd: string,
  explicitSlug?: string,
  sessionFile?: string,
): { plan: ParsedPlan | null; localPlanPath: string | null; source: "explicit" | "boulder" | "local" | "latest" | "none" } {
  const localPlanPath = resolveSessionPlanPath(sessionFile);

  if (explicitSlug) {
    const plan = readPlan(cwd, explicitSlug);
    return { plan, localPlanPath, source: plan ? "explicit" : "none" };
  }

  const boulder = readBoulderState(cwd);
  if (boulder) {
    const plan = readPlan(cwd, boulder.activePlan);
    if (plan) return { plan, localPlanPath, source: "boulder" };
  }

  if (localPlanPath && existsSync(localPlanPath)) {
    try {
      const raw = readFileSync(localPlanPath, "utf8");
      const plan = parsePlanMarkdown(raw, "session-plan", localPlanPath);
      return { plan, localPlanPath, source: "local" };
    } catch {
      // fall through
    }
  }

  const all = listPlans(cwd);
  if (all.length > 0) {
    return { plan: all[0]!, localPlanPath, source: "latest" };
  }
  return { plan: null, localPlanPath, source: "none" };
}

export function formatPlanSummary(plan: ParsedPlan, useColor = true): string {
  const statusColor =
    plan.status === "approved" || plan.status === "completed"
      ? GREEN
      : plan.status === "executing"
        ? CYAN
        : YELLOW;
  const st = useColor ? `${statusColor}${plan.status}${RESET}` : plan.status;
  const progress = plan.totalCount > 0 ? `${plan.doneCount}/${plan.totalCount} tasks` : "no checkboxes";
  const header = useColor
    ? `${BOLD}${plan.slug}${RESET}  [${st}]  ${DIM}${progress} · ${plan.path}${RESET}`
    : `${plan.slug}  [${plan.status}]  ${progress} · ${plan.path}`;
  return `${header}\n${"─".repeat(60)}\n${plan.raw.trimEnd()}\n`;
}

export interface UlwPlanOptions {
  cwd: string;
  topic: string;
  slug?: string;
  sessionId?: string;
  sessionFile?: string;
  model?: string;
  fast?: boolean;
  noReview?: boolean;
  maxReviews?: number;
  streamOutput?: boolean;
  turnExecutor?: TurnExecutor;
  signal?: AbortSignal;
}

export interface UlwPlanResult {
  ok: boolean;
  plan?: ParsedPlan;
  localArtifactPath?: string | null;
  reviewVerdict?: "APPROVE" | "REVISE" | "REJECT" | "SKIPPED";
  reviewRounds: number;
  error?: string;
}

/**
 * Runs the OmO-inspired multi-stage planning pipeline:
 *   Stage 1 (Planner / Prometheus): read-only codebase research → decision-complete plan with `- [ ] N.` checkboxes + QA scenarios
 *   Stage 2 (Gap Consultant / Metis, skipped with `--fast`): read-only gap & risk audit tightening edge cases & file paths
 *   Stage 3 (Contract Reviewer / Momus, skipped with `--no-review`): approval-biased review loop verifying paths, coherence, and verification steps until APPROVE
 * Persists `.omp-zsh/plans/<slug>.md`, syncs session `local://plan.md`, refreshes `.omp-zsh/boulder.json`, and writes receipts to `.omp-zsh/ledger.jsonl`.
 */
export async function runUlwPlanWorkflow(opts: UlwPlanOptions): Promise<UlwPlanResult> {
  const root = resolveWorkspaceRoot(opts.cwd);
  const slug = slugifyPlanName(opts.slug || opts.topic);
  const executor = opts.turnExecutor || executeRpcTurn;
  const planModel = opts.model || readConfigModelRole("plan", opts.cwd) || undefined;
  const isTTY = Boolean(process.stderr.isTTY);
  const log = (msg: string) => {
    if (opts.streamOutput !== false) {
      process.stderr.write(isTTY ? `${DIM}${msg}${RESET}\n` : `${msg}\n`);
    }
  };

  // Stage 1: Draft decision-complete plan (Prometheus)
  log(`[1/${opts.fast ? (opts.noReview ? 1 : 2) : opts.noReview ? 2 : 3}] Researching codebase & drafting decision-complete plan '${slug}'…`);
  const draftPrompt = [
    `Produce a decision-complete implementation plan for: ${opts.topic}`,
    "",
    "Requirements for the Markdown plan output:",
    "1. Inspect actual files, symbols, tests, and conventions in this repository first (read-only).",
    "2. Include a concise `# <Title>` heading, Context/Invariants section, and a `## Tasks` section.",
    "3. Under `## Tasks`, list EVERY implementation task as a column-zero checkbox: `- [ ] 1. <actionable title>` followed by indented bullets naming exact target files, interfaces/invariants, and verification command.",
    "4. Include a `## QA Scenarios` section with concrete runnable commands and expected outcomes.",
    "5. Include a `## Open Decisions` section ONLY if genuine ambiguous owner choices remain (else omit).",
    "6. Output ONLY the clean Markdown plan (no meta commentary).",
  ].join("\n");

  const draftRes = await executor({
    prompt: draftPrompt,
    cwd: opts.cwd,
    sessionId: opts.sessionId,
    noSession: !opts.sessionId,
    model: planModel,
    tools: PLAN_READONLY_TOOLS,
    appendSystemPrompt:
      "Planning mode (read-only Prometheus): explore the repo thoroughly, verify every file path you cite exists (or mark clearly as NEW), and emit a decision-complete Markdown plan with column-zero `- [ ] N.` checkboxes. Do NOT edit files.",
    streamOutput: false,
    signal: opts.signal,
  });

  if (!draftRes.ok || !draftRes.text) {
    return {
      ok: false,
      reviewRounds: 0,
      error: draftRes.error || "Planner returned empty plan.",
    };
  }

  let body = normalizeTasksToCheckboxes(draftRes.text);
  let plan = savePlan(root, slug, opts.topic, body, "draft", {
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
  });
  let localArtifactPath = syncPlanWithLocalArtifact(plan.path, opts.sessionFile, "to-local");

  // Stage 2: Gap Analysis (Metis)
  if (!opts.fast && !opts.signal?.aborted) {
    log(`[2/${opts.noReview ? 2 : 3}] Running gap analysis (plan-consultant)…`);
    const gapPrompt = [
      `Review this draft implementation plan for '${opts.topic}' against the live codebase and tighten any gaps, missing edge cases, wrong file paths, missing callers/tests, or ambiguous acceptance criteria.`,
      "",
      "Draft plan:",
      plan.body,
      "",
      "Return the COMPLETE improved Markdown plan preserving column-zero `- [ ] N.` checkboxes. Do NOT edit repo files.",
    ].join("\n");

    const gapRes = await executor({
      prompt: gapPrompt,
      cwd: opts.cwd,
      noSession: true,
      model: planModel,
      tools: PLAN_READONLY_TOOLS,
      appendSystemPrompt:
        "Gap Consultant (read-only Metis): verify referenced files/symbols, identify implicit assumptions, missing edge cases, and test gaps, and output the tightened complete Markdown plan.",
      streamOutput: false,
      signal: opts.signal,
    });

    if (gapRes.ok && gapRes.text.trim()) {
      body = normalizeTasksToCheckboxes(gapRes.text);
      plan = savePlan(root, slug, opts.topic, body, "review");
      localArtifactPath = syncPlanWithLocalArtifact(plan.path, opts.sessionFile, "to-local");
      appendNotepadEntry(root, slug, "decisions", "Completed Metis gap-analysis refinement pass.", {
        source: "plan-consultant",
      });
    }
  }

  // Stage 3: Contract Review Loop (Momus)
  let reviewVerdict: "APPROVE" | "REVISE" | "REJECT" | "SKIPPED" = "SKIPPED";
  let reviewRounds = 0;
  const maxReviews = Math.max(1, opts.maxReviews ?? 2);

  if (!opts.noReview && !opts.signal?.aborted) {
    for (let round = 1; round <= maxReviews; round++) {
      if (opts.signal?.aborted) break;
      reviewRounds = round;
      log(`[review ${round}/${maxReviews}] Verifying plan contract (plan-reviewer)…`);
      const reviewPrompt = [
        `Audit this implementation plan ('${slug}') for executability against the repository:`,
        "- Every cited existing file path must exist (new files clearly labeled NEW).",
        "- Tasks must be non-contradictory, ordered, and have column-zero `- [ ]` checkboxes.",
        "- Every task and QA scenario must have concrete, runnable verification.",
        "",
        "Plan:",
        plan.body,
        "",
        "Respond STRICTLY with:",
        "VERDICT: APPROVE | REVISE",
        "SUMMARY: <one concise sentence>",
        "FINDINGS:",
        "- <blocking gap or 'None'>",
      ].join("\n");

      const revRes = await executor({
        prompt: reviewPrompt,
        cwd: opts.cwd,
        noSession: true,
        model: planModel,
        tools: PLAN_READONLY_TOOLS,
        appendSystemPrompt:
          "Plan Contract Reviewer (read-only Momus): approval-biased unless a cited file is missing, tasks contradict, or verification steps are missing. Never invent style nits.",
        streamOutput: false,
        signal: opts.signal,
      });

      const parsed = revRes.ok
        ? parseStructuredVerdict(revRes.text)
        : { verdict: "REVISE" as const, summary: revRes.error || "Review failed", findings: [], raw: "" };
      reviewVerdict = parsed.verdict;

      appendLedgerEntry(root, {
        kind: "plan_review",
        slug,
        verdict: parsed.verdict,
        summary: `Round ${round}: ${parsed.summary}`,
        details: { round, findings: parsed.findings },
      });

      if (parsed.verdict === "APPROVE") {
        plan = savePlan(root, slug, opts.topic, plan.body, "approved");
        localArtifactPath = syncPlanWithLocalArtifact(plan.path, opts.sessionFile, "to-local");
        break;
      }

      if (round < maxReviews && parsed.findings.length > 0) {
        log(`  Revising plan to address ${parsed.findings.length} reviewer finding(s)…`);
        const reviseRes = await executor({
          prompt: [
            `Revise this plan to resolve ONLY these reviewer findings:\n${parsed.findings.map((f) => `- ${f}`).join("\n")}`,
            "",
            "Current plan:",
            plan.body,
            "",
            "Return the complete updated Markdown plan with column-zero `- [ ]` checkboxes.",
          ].join("\n"),
          cwd: opts.cwd,
          noSession: true,
          model: planModel,
          tools: PLAN_READONLY_TOOLS,
          appendSystemPrompt: "Update the Markdown plan to fix the cited review blockers while keeping all valid tasks intact.",
          streamOutput: false,
          signal: opts.signal,
        });
        if (reviseRes.ok && reviseRes.text.trim()) {
          plan = savePlan(root, slug, opts.topic, normalizeTasksToCheckboxes(reviseRes.text), "review");
          localArtifactPath = syncPlanWithLocalArtifact(plan.path, opts.sessionFile, "to-local");
        }
      }
    }
  } else {
    plan = savePlan(root, slug, opts.topic, plan.body, "approved");
    localArtifactPath = syncPlanWithLocalArtifact(plan.path, opts.sessionFile, "to-local");
  }

  refreshBoulderFromPlan(root, plan, {
    status: plan.status === "approved" ? "idle" : "planning",
    sessionIds: opts.sessionId ? [opts.sessionId] : [],
  });
  appendLedgerEntry(root, {
    kind: "plan_saved",
    slug: plan.slug,
    verdict: plan.status === "approved" ? "APPROVE" : "REVISE",
    summary: `Saved plan '${plan.slug}' (${plan.totalCount} task(s), status=${plan.status})`,
  });

  return {
    ok: true,
    plan,
    localArtifactPath,
    reviewVerdict,
    reviewRounds,
  };
}

function openInEditor(filePath: string): number {
  const editor = process.env.VISUAL || process.env.EDITOR || "vi";
  const parts = editor.trim().split(/\s+/);
  const res = spawnSync(parts[0]!, [...parts.slice(1), filePath], { stdio: "inherit" });
  return typeof res.status === "number" ? res.status : 1;
}

// CLI entrypoint:
//   bun src/next/plan-workflow.ts <show|edit|list|save|approve|review|ulw-plan> [options]
if (import.meta.main) {
  const argv = process.argv.slice(2);
  const sub = (argv[0] || "show").toLowerCase();
  let cwd = process.cwd();
  let sessionId: string | undefined;
  let sessionFile: string | undefined;
  let slug: string | undefined;
  let model: string | undefined;
  let fast = false;
  let noReview = false;
  let maxReviews = 2;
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
    } else if (a === "--slug" && i + 1 < argv.length) {
      slug = argv[++i]!;
    } else if ((a === "-m" || a === "--model") && i + 1 < argv.length) {
      model = argv[++i]!;
    } else if (a === "--fast") {
      fast = true;
    } else if (a === "--no-review") {
      noReview = true;
    } else if (a === "--max-reviews" && i + 1 < argv.length) {
      maxReviews = Math.max(1, Number.parseInt(argv[++i]!, 10) || 2);
    } else {
      pos.push(a);
    }
  }

  const root = resolveWorkspaceRoot(cwd);
  const useColor = Boolean(process.stdout.isTTY);

  if (sub === "show") {
    const targetSlug = slug || pos[0];
    const resolved = resolveActivePlanTarget(cwd, targetSlug, sessionFile);
    if (!resolved.plan) {
      process.stderr.write(
        `${YELLOW}No active plan found.${RESET} Create one with ':ulw-plan <topic>', ':plan <prompt>' + ':plan save', or ':plan edit'.\n`,
      );
      process.exit(1);
    }
    process.stdout.write(formatPlanSummary(resolved.plan, useColor));
    process.exit(0);
  }

  if (sub === "edit") {
    const targetSlug = slug || pos[0];
    const resolved = resolveActivePlanTarget(cwd, targetSlug, sessionFile);
    let editPath: string;
    let managedSlug: string | undefined;

    if (resolved.plan) {
      editPath = resolved.plan.path;
      managedSlug = resolved.source === "local" ? undefined : resolved.plan.slug;
    } else if (targetSlug) {
      managedSlug = slugifyPlanName(targetSlug);
      const seeded = savePlan(
        root,
        managedSlug,
        targetSlug,
        `# ${targetSlug}\n\n## Tasks\n- [ ] 1. Describe first task\n\n## QA Scenarios\n- Verify changes with tests\n`,
        "draft",
      );
      editPath = seeded.path;
    } else if (resolved.localPlanPath) {
      editPath = resolved.localPlanPath;
      mkdirSync(dirname(editPath), { recursive: true });
      const lastReply = extractLastAssistantTextFromSession(sessionFile);
      const seed = lastReply
        ? normalizeTasksToCheckboxes(lastReply)
        : "# Implementation Plan\n\n## Tasks\n- [ ] 1. Describe first task\n\n## QA Scenarios\n- Verify changes with tests\n";
      writeFileSync(editPath, seed.endsWith("\n") ? seed : `${seed}\n`, "utf8");
    } else {
      managedSlug = slugifyPlanName("current-plan");
      const lastReply = extractLastAssistantTextFromSession(sessionFile);
      const body = lastReply
        ? normalizeTasksToCheckboxes(lastReply)
        : "# Implementation Plan\n\n## Tasks\n- [ ] 1. Describe first task\n\n## QA Scenarios\n- Verify changes with tests\n";
      const seeded = savePlan(root, managedSlug, "Implementation Plan", body, "draft");
      editPath = seeded.path;
    }

    const rc = openInEditor(editPath);
    if (rc !== 0) process.exit(rc);

    if (existsSync(editPath)) {
      const updatedRaw = readFileSync(editPath, "utf8");
      const parsed = parsePlanMarkdown(updatedRaw, managedSlug || "session-plan", editPath);
      if (managedSlug) {
        syncPlanWithLocalArtifact(editPath, sessionFile, "to-local");
        refreshBoulderFromPlan(root, parsed, { sessionIds: sessionId ? [sessionId] : [] });
      }
      process.stderr.write(
        `${GREEN}Saved plan${RESET} ${editPath} (${parsed.doneCount}/${parsed.totalCount} tasks · status=${parsed.status}).\n` +
          `${DIM}Next: ':ulw-execute${managedSlug ? ` ${managedSlug}` : ""}' · ':plan review' · ':ok'${RESET}\n`,
      );
    }
    process.exit(0);
  }

  if (sub === "list") {
    const plans = listPlans(cwd);
    const boulder = readBoulderState(cwd);
    const localPlanPath = resolveSessionPlanPath(sessionFile);
    if (plans.length === 0 && !(localPlanPath && existsSync(localPlanPath))) {
      process.stderr.write(`${DIM}No saved plans in ${root}/.omp-zsh/plans/ or session local://plan.md.${RESET}\n`);
      process.exit(0);
    }

    if (process.stdout.isTTY && plans.length > 0 && !pos.includes("--plain")) {
      const rows = plans.map((p) => {
        const star = boulder?.activePlan === p.slug ? "★" : " ";
        return `${p.slug}\t${star} ${p.slug}  [${p.status}]  ${p.doneCount}/${p.totalCount}  ${p.topic}`;
      });
      const picked = runFzf(rows, {
        header: "Plans · Enter: show · Esc: cancel",
        withNth: "2..",
        delimiter: "\t",
        preview: `cat "${getPlanPath(root, "{1}").replace(/\{1\}/g, "{1}")}"`,
        previewWindow: "right:60%:wrap",
      });
      if (picked.status === 0 && picked.selected[0]) {
        const chosenSlug = picked.selected[0].split("\t")[0]!;
        const chosen = readPlan(cwd, chosenSlug);
        if (chosen) process.stdout.write(formatPlanSummary(chosen, true));
      }
      process.exit(0);
    }

    for (const p of plans) {
      const star = boulder?.activePlan === p.slug ? "★" : " ";
      process.stdout.write(`${star} ${p.slug}\t[${p.status}]\t${p.doneCount}/${p.totalCount}\t${p.topic}\n`);
    }
    if (localPlanPath && existsSync(localPlanPath)) {
      const lp = parsePlanMarkdown(readFileSync(localPlanPath, "utf8"), "local://plan.md", localPlanPath);
      process.stdout.write(`  local://plan.md\t[${lp.status}]\t${lp.doneCount}/${lp.totalCount}\t${lp.topic}\n`);
    }
    process.exit(0);
  }

  if (sub === "save") {
    const targetSlug = slug || slugifyPlanName(pos.join(" ") || "plan");
    const localPath = resolveSessionPlanPath(sessionFile);
    let rawSource = "";
    if (localPath && existsSync(localPath)) {
      rawSource = readFileSync(localPath, "utf8");
    } else {
      rawSource = extractLastAssistantTextFromSession(sessionFile) || "";
    }
    if (!rawSource.trim()) {
      process.stderr.write(`${RED}Nothing to save: no session local://plan.md or recent assistant plan found.${RESET}\n`);
      process.exit(1);
    }
    const normalized = normalizeTasksToCheckboxes(rawSource);
    const topic = pos.join(" ").trim() || targetSlug;
    const saved = savePlan(root, targetSlug, topic, normalized, "approved", {
      ...(sessionId ? { sessionId } : {}),
    });
    syncPlanWithLocalArtifact(saved.path, sessionFile, "to-local");
    refreshBoulderFromPlan(root, saved, {
      status: "idle",
      sessionIds: sessionId ? [sessionId] : [],
    });
    appendLedgerEntry(root, {
      kind: "plan_saved",
      slug: saved.slug,
      verdict: "APPROVE",
      summary: `Saved plan '${saved.slug}' from session (${saved.totalCount} task(s))`,
    });
    process.stdout.write(
      `${GREEN}Saved plan '${saved.slug}'${RESET} → ${saved.path} (${saved.totalCount} task(s))\n` +
        `${DIM}Run ':plan edit ${saved.slug}' to refine or ':ulw-execute ${saved.slug}' to execute.${RESET}\n`,
    );
    process.exit(0);
  }

  if (sub === "approve") {
    const targetSlug = slug || pos[0];
    const resolved = resolveActivePlanTarget(cwd, targetSlug, sessionFile);
    if (!resolved.plan) {
      process.stderr.write(`${RED}No plan found to approve.${RESET}\n`);
      process.exit(1);
    }
    const updatedRaw = updatePlanStatus(resolved.plan.raw, "approved");
    writeFileSync(resolved.plan.path, updatedRaw, "utf8");
    const updated = parsePlanMarkdown(updatedRaw, resolved.plan.slug, resolved.plan.path);
    if (resolved.source !== "local") {
      syncPlanWithLocalArtifact(updated.path, sessionFile, "to-local");
      refreshBoulderFromPlan(root, updated, { status: "idle" });
    }
    process.stdout.write(`${GREEN}Approved plan '${updated.slug}'${RESET} (${updated.doneCount}/${updated.totalCount} tasks).\n`);
    process.exit(0);
  }

  if (sub === "review") {
    const targetSlug = slug || pos[0];
    const resolved = resolveActivePlanTarget(cwd, targetSlug, sessionFile);
    if (!resolved.plan) {
      process.stderr.write(`${RED}No plan found to review.${RESET}\n`);
      process.exit(1);
    }
    const planModel = model || readConfigModelRole("plan", cwd) || undefined;
    const revRes = await executeRpcTurn({
      prompt: [
        `Audit this plan ('${resolved.plan.slug}') against the repository for missing file paths, contradictions, and missing verification steps:`,
        "",
        resolved.plan.body,
        "",
        "Respond STRICTLY with:\nVERDICT: APPROVE | REVISE\nSUMMARY: <sentence>\nFINDINGS:\n- <item or None>",
      ].join("\n"),
      cwd,
      noSession: true,
      model: planModel,
      tools: PLAN_READONLY_TOOLS,
      appendSystemPrompt: "Plan Contract Reviewer (read-only Momus): verify file references, ordering, and QA steps.",
    });
    const parsed = revRes.ok
      ? parseStructuredVerdict(revRes.text)
      : { verdict: "REVISE" as const, summary: revRes.error || "Review failed", findings: [], raw: "" };
    appendLedgerEntry(root, {
      kind: "plan_review",
      slug: resolved.plan.slug,
      verdict: parsed.verdict,
      summary: parsed.summary,
      details: { findings: parsed.findings },
    });
    if (parsed.verdict === "APPROVE") {
      const nextRaw = updatePlanStatus(resolved.plan.raw, "approved");
      writeFileSync(resolved.plan.path, nextRaw, "utf8");
      if (resolved.source !== "local") {
        syncPlanWithLocalArtifact(resolved.plan.path, sessionFile, "to-local");
        refreshBoulderFromPlan(root, parsePlanMarkdown(nextRaw, resolved.plan.slug, resolved.plan.path), { status: "idle" });
      }
    }
    const color = parsed.verdict === "APPROVE" ? GREEN : YELLOW;
    process.stdout.write(`${color}${BOLD}PLAN REVIEW: ${parsed.verdict}${RESET} — ${parsed.summary}\n`);
    for (const f of parsed.findings) {
      process.stdout.write(`  - ${f}\n`);
    }
    process.exit(parsed.verdict === "APPROVE" ? 0 : 1);
  }

  if (sub === "ulw-plan") {
    const topic = pos.join(" ").trim();
    if (!topic) {
      process.stderr.write(`${RED}Usage: :ulw-plan [--slug <name>] [-m <model>] [--fast] [--no-review] <topic>${RESET}\n`);
      process.exit(1);
    }
    const res = await runUlwPlanWorkflow({
      cwd,
      topic,
      slug,
      sessionId,
      sessionFile,
      model,
      fast,
      noReview,
      maxReviews,
      streamOutput: true,
    });
    if (!res.ok || !res.plan) {
      process.stderr.write(`${RED}${res.error || "Plan workflow failed"}${RESET}\n`);
      process.exit(1);
    }
    process.stdout.write(formatPlanSummary(res.plan, useColor));
    process.stderr.write(
      `${GREEN}Plan '${res.plan.slug}' ready${RESET} (${res.plan.totalCount} tasks · review=${res.reviewVerdict}${res.localArtifactPath ? " · synced local://plan.md" : ""}).\n` +
        `${DIM}Next: ':plan edit ${res.plan.slug}' · ':ulw-execute ${res.plan.slug}' · ':boulder status'${RESET}\n`,
    );
    process.exit(0);
  }

  process.stderr.write(
    "Usage: plan-workflow.ts <show|edit|list|save|approve|review|ulw-plan> [--cwd DIR] [--session ID] [--session-file FILE] [--slug NAME] [-m MODEL] [--fast] [--no-review] [-- ARGS]\n",
  );
  process.exit(1);
}
