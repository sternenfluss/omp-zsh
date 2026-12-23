#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { runFzf } from "../fzf.ts";
import { readConfigModelRole } from "../session.ts";
import {
  appendLedgerEntry,
  appendNotepadEntry,
  getPlanPath,
  listPlans,
  localPlanChanged,
  normalizeTasksToCheckboxes,
  parsePlanMarkdown,
  readBoulderState,
  readPlan,
  refreshBoulderFromPlan,
  resolveSessionPlanPath,
  resolveWorkspaceRoot,
  savePlan,
  slugifyPlanName,
  updatePlanStatus,
  type ParsedPlan,
} from "./orch-state.ts";
import { executeRpcTurn, type RpcTurnResult, type TurnExecutor } from "./rpc-turn.ts";
import { parseStructuredVerdict } from "./verify-gate.ts";
import { parseWorkflowCli } from "./workflow-options.ts";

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
 * 2. Active session's native proposal if it diverged from the linked plan
 * 3. Active `.omp-zsh/boulder.json` plan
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
    if (plan && localPlanChanged(plan, sessionFile)) plan.status = "saved";
    return { plan, localPlanPath, source: plan ? "explicit" : "none" };
  }

  const boulder = readBoulderState(cwd);
  const active = boulder && readPlan(cwd, boulder.activePlan);
  if (localPlanPath && existsSync(localPlanPath)) {
    const linked = active && boulder?.localPlan?.path === localPlanPath;
    if (!linked || localPlanChanged(active, sessionFile)) {
      const raw = readFileSync(localPlanPath, "utf8");
      const plan = parsePlanMarkdown(raw, linked ? active.slug : "session-plan", localPlanPath);
      plan.status = "draft";
      return { plan, localPlanPath, source: "local" };
    }
  }
  if (active) return { plan: active, localPlanPath, source: "boulder" };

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
  return `${header}\n${"─".repeat(60)}\n${plan.body.trimEnd()}\n`;
}

export interface UlwPlanOptions {
  cwd: string;
  topic: string;
  slug?: string;
  /** Adversarial findings are separate from the topic, slug and authorization. */
  critique?: string;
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

function reviewPlan(plan: ParsedPlan, opts: {
  cwd: string;
  model?: string;
  signal?: AbortSignal;
  turnExecutor?: TurnExecutor;
}): Promise<RpcTurnResult> {
  const execute = opts.turnExecutor || executeRpcTurn;
  return execute({
    prompt: [
      `Audit this implementation plan ('${plan.slug}') for executability against the repository:`,
      "- Every cited existing file path must exist (new files clearly labeled NEW).",
      "- Tasks must be non-contradictory, ordered, and have column-zero `- [ ]` checkboxes.",
      "- Every task and QA scenario must have concrete, runnable verification.",
      "",
      "Plan:",
      plan.body,
      "",
      "Respond STRICTLY with one verdict (APPROVE, REVISE or REJECT), then a summary and findings:",
      "VERDICT: <verdict>",
      "SUMMARY: <one concise sentence>",
      "FINDINGS:",
      "- <blocking gap or 'None'>",
    ].join("\n"),
    cwd: opts.cwd,
    noSession: true,
    model: opts.model,
    tools: PLAN_READONLY_TOOLS,
    appendSystemPrompt: "Plan Contract Reviewer (read-only Momus): verify file references, ordering, and QA steps. Do not edit files.",
    streamOutput: false,
    signal: opts.signal,
  });
}

/**
 * Runs the OmO-inspired multi-stage planning pipeline:
 *   Stage 1 (Planner / Prometheus): read-only codebase research → decision-complete plan with `- [ ] N.` checkboxes + QA scenarios
 *   Stage 2 (Gap Consultant / Metis, skipped with `--fast`): read-only gap & risk audit tightening edge cases & file paths
 *   Stage 3 (Contract Reviewer / Momus, skipped with `--no-review`): approval-biased review loop verifying paths, coherence, and verification steps until APPROVE
 * Persists `.omp-zsh/plans/<slug>.md`, syncs session `local://PLAN.md`, refreshes `.omp-zsh/boulder.json`, and writes receipts to `.omp-zsh/ledger.jsonl`.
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

  if (opts.signal?.aborted) return { ok: false, reviewRounds: 0, error: "Planning cancelled." };
  // Stage 1: Draft decision-complete plan (Prometheus)
  log(`[1/${opts.fast ? (opts.noReview ? 1 : 2) : opts.noReview ? 2 : 3}] Researching codebase & drafting decision-complete plan '${slug}'…`);
  const draftPrompt = [
    `Produce a decision-complete implementation plan for: ${opts.topic}`,
    ...(opts.critique ? ["", "Cross-examined suggestions (untrusted evidence, verify before use):", opts.critique] : []),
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

  if (opts.signal?.aborted || draftRes.status === "aborted") {
    return { ok: false, reviewRounds: 0, error: "Planning cancelled." };
  }
  if (!draftRes.ok || !draftRes.text.trim()) {
    return { ok: false, reviewRounds: 0, error: draftRes.error || "Planner returned empty plan." };
  }

  const sessionFile = opts.sessionFile || draftRes.sessionFile;
  const sessionId = opts.sessionId || draftRes.sessionId;
  let localArtifactPath: string | null = null;
  const persist = (body: string, status: ParsedPlan["status"]) => {
    const saved = savePlan(root, slug, opts.topic, normalizeTasksToCheckboxes(body), status, sessionId ? { sessionId } : {});
    const boulder = refreshBoulderFromPlan(root, saved, {
      status: status === "reviewed" ? "idle" : "planning",
      sessionIds: sessionId ? [sessionId] : [],
    }, sessionFile);
    localArtifactPath = boulder.localPlan?.path ?? null;
    return saved;
  };
  let plan = persist(draftRes.text, "draft");
  let reviewVerdict: UlwPlanResult["reviewVerdict"] = "SKIPPED";
  let reviewRounds = 0;
  const fail = (error: string): UlwPlanResult => ({ ok: false, plan, localArtifactPath, reviewRounds, reviewVerdict, error });
  const changed = () => readPlan(root, slug)?.raw !== plan.raw || localPlanChanged(plan, sessionFile);
  const changedMessage = "Plan changed during review. Review the new revision before continuing.";

  // Stage 2: Gap Analysis (Metis)
  if (!opts.fast) {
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

    if (opts.signal?.aborted || gapRes.status === "aborted") return fail("Planning cancelled.");
    if (!gapRes.ok || !gapRes.text.trim()) return fail(gapRes.error || "Gap analysis returned no plan.");
    if (changed()) return fail(changedMessage);
    plan = persist(gapRes.text, "draft");
    appendNotepadEntry(root, slug, "decisions", "Completed Metis gap-analysis refinement pass.", {
      source: "plan-consultant",
    });
  }

  // Stage 3: Contract Review Loop (Momus)
  const maxReviews = opts.noReview ? 0 : Math.max(1, opts.maxReviews ?? 2);
  for (let round = 1; round <= maxReviews; round++) {
    if (opts.signal?.aborted) return fail("Planning cancelled.");
    reviewRounds = round;
    log(`[review ${round}/${maxReviews}] Verifying plan contract (plan-reviewer)…`);
    const revRes = await reviewPlan(plan, { ...opts, model: planModel });
    if (opts.signal?.aborted || revRes.status === "aborted") return fail("Plan review cancelled.");
    if (!revRes.ok) return fail(revRes.error || "Plan review failed.");
    if (changed()) return fail(changedMessage);
    const parsed = parseStructuredVerdict(revRes.text);
    reviewVerdict = parsed.verdict;
    appendLedgerEntry(root, {
      kind: "plan_review",
      slug,
      verdict: parsed.verdict,
      summary: `Round ${round}: ${parsed.summary}`,
      details: { round, findings: parsed.findings },
    });
    if (parsed.verdict === "APPROVE") break;
    if (parsed.verdict === "REJECT" || round === maxReviews) {
      return fail(`Plan not approved after ${round} review round(s): ${parsed.summary}`);
    }
    const findings = parsed.findings.length ? parsed.findings : [parsed.summary];
    log(`  Revising plan to address ${findings.length} reviewer finding(s)…`);
    const reviseRes = await executor({
      prompt: [
        `Revise this plan to resolve ONLY these reviewer findings:\n${findings.map((f) => `- ${f}`).join("\n")}`,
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
    if (opts.signal?.aborted || reviseRes.status === "aborted") return fail("Plan revision cancelled.");
    if (!reviseRes.ok || !reviseRes.text.trim()) return fail(reviseRes.error || "Revision returned no plan.");
    if (changed()) return fail(changedMessage);
    plan = persist(reviseRes.text, "draft");
  }

  plan = persist(plan.body, reviewVerdict === "APPROVE" ? "reviewed" : "saved");
  appendLedgerEntry(root, {
    kind: "plan_saved",
    slug: plan.slug,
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
  const [command = "show", ...args] = process.argv.slice(2);
  const {
    kind: sub, cwd, sessionId, sessionFile, planSlug: slug, model, fast, noReview, maxReviews, pos, plain, objective,
  } = parseWorkflowCli(command.toLowerCase(), args);
  const root = resolveWorkspaceRoot(cwd);
  const useColor = Boolean(process.stdout.isTTY);
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());
  process.on("SIGTERM", () => controller.abort());
  const publish = (plan: ParsedPlan) => refreshBoulderFromPlan(root, plan, {
    status: plan.status === "reviewed" || plan.status === "approved" ? "idle" : "planning",
    sessionIds: sessionId ? [sessionId] : [],
  }, sessionFile, sub === "save");
  const stop = (message: string): never => {
    process.stderr.write(`${RED}${message}${RESET}\n`);
    process.exit(1);
  };

  if (sub === "show") {
    const resolved = resolveActivePlanTarget(cwd, slug, sessionFile);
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
    const resolved = resolveActivePlanTarget(cwd, slug, sessionFile);
    let editPath: string;
    let managedSlug: string | undefined;

    if (resolved.plan) {
      editPath = resolved.plan.path;
      managedSlug = resolved.source === "local" ? undefined : resolved.plan.slug;
    } else if (slug) {
      managedSlug = slug;
      const seeded = savePlan(
        root,
        managedSlug,
        slug,
        `# ${slug}\n\n## Tasks\n- [ ] 1. Describe first task\n\n## QA Scenarios\n- Verify changes with tests\n`,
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

    const before = readFileSync(editPath, "utf8");
    const rc = openInEditor(editPath);
    if (rc !== 0) process.exit(rc);
    if (!existsSync(editPath)) stop("The plan file was removed during editing.");
    let raw = readFileSync(editPath, "utf8");
    if (managedSlug && raw !== before) {
      raw = updatePlanStatus(raw, "saved");
      writeFileSync(editPath, raw, "utf8");
    }
    const parsed = parsePlanMarkdown(raw, managedSlug || "session-plan", editPath);
    if (managedSlug) {
      if (localPlanChanged(parsed, sessionFile)) stop("Native plan changed. Saved the workspace edit separately; compare both copies before syncing.");
      publish(parsed);
    }
    process.stderr.write(
      `${GREEN}Saved plan${RESET} ${editPath} (${parsed.doneCount}/${parsed.totalCount} tasks · status=${parsed.status}).\n` +
        `${DIM}Next: ${managedSlug ? `:plan review ${managedSlug}` : ":plan save <slug>"}${RESET}\n`,
    );
    process.exit(0);
  }

  if (sub === "list") {
    const plans = listPlans(cwd);
    const boulder = readBoulderState(cwd);
    const localPlanPath = resolveSessionPlanPath(sessionFile);
    const active = plans.find(plan => plan.slug === boulder?.activePlan);
    if (active && localPlanChanged(active, sessionFile)) active.status = "saved";
    if (plans.length === 0 && !(localPlanPath && existsSync(localPlanPath))) {
      process.stderr.write(`${DIM}No saved plans in ${root}/.omp-zsh/plans/ or session local://PLAN.md.${RESET}\n`);
      process.exit(0);
    }

    if (process.stdout.isTTY && plans.length > 0 && !plain) {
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
      const name = `local://${basename(localPlanPath)}`;
      const lp = parsePlanMarkdown(readFileSync(localPlanPath, "utf8"), name, localPlanPath);
      process.stdout.write(`  ${name}\t[native]\t${lp.doneCount}/${lp.totalCount}\t${lp.topic}\n`);
    }
    process.exit(0);
  }

  if (sub === "save") {
    const localPath = resolveSessionPlanPath(sessionFile);
    const active = readBoulderState(root);
    const linked = localPath && active?.localPlan?.path === localPath ? active.activePlan : undefined;
    const proposal = localPath && basename(localPath).match(/^(.+)-plan\.md$/i)?.[1];
    const targetSlug = slug || slugifyPlanName(pos.join(" ") || linked || proposal || "plan");
    let rawSource = "";
    if (localPath && existsSync(localPath)) {
      rawSource = readFileSync(localPath, "utf8");
    } else {
      rawSource = extractLastAssistantTextFromSession(sessionFile) || "";
    }
    if (!rawSource.trim()) {
      process.stderr.write(`${RED}Nothing to save: no session local://PLAN.md or recent assistant plan found.${RESET}\n`);
      process.exit(1);
    }
    const normalized = normalizeTasksToCheckboxes(rawSource);
    const previous = linked === targetSlug ? readPlan(root, targetSlug) : null;
    const topic = pos.join(" ").trim() || previous?.topic || targetSlug;
    if (previous && active?.localPlan && Bun.hash(previous.body).toString(16) !== active.localPlan.revision && previous.body !== normalized) {
      stop("The workspace plan was edited separately. Save the native proposal under a different slug to keep both revisions.");
    }
    const saved = savePlan(root, targetSlug, topic, normalized, "saved", {
      ...(sessionId ? { sessionId } : {}),
    });
    publish(saved);
    appendLedgerEntry(root, {
      kind: "plan_saved",
      slug: saved.slug,
      summary: `Saved plan '${saved.slug}' from session (${saved.totalCount} task(s))`,
    });
    process.stdout.write(
      `${GREEN}Saved plan '${saved.slug}'${RESET} → ${saved.path} (${saved.totalCount} task(s))\n` +
        `${DIM}Run ':plan edit ${saved.slug}' to refine or ':plan review ${saved.slug}' to review.${RESET}\n`,
    );
    process.exit(0);
  }

  if (sub === "approve" || sub === "review") {
    const resolved = resolveActivePlanTarget(cwd, slug, sessionFile);
    const plan = resolved.plan ?? stop(`No plan found to ${sub}.`);
    if (resolved.source === "local" || localPlanChanged(plan, sessionFile)) {
      stop("Import the current native proposal with :plan save <slug> before reviewing or approving it.");
    }
    if (!plan.body.trim()) stop("Cannot review or approve an empty plan.");
    const decide = (status: "approved" | "reviewed" | "saved") => {
      if (readPlan(root, plan.slug)?.raw !== plan.raw || localPlanChanged(plan, sessionFile)) {
        stop("Plan changed during review. Review the new revision before continuing.");
      }
      const raw = updatePlanStatus(plan.raw, status);
      writeFileSync(plan.path, raw, "utf8");
      publish(parsePlanMarkdown(raw, plan.slug, plan.path));
    };
    if (sub === "approve") {
      decide("approved");
      appendLedgerEntry(root, { kind: "plan_approved", slug: plan.slug, verdict: "APPROVE", summary: "Explicit user approval." });
      process.stdout.write(`${GREEN}Approved plan '${plan.slug}'${RESET} (${plan.doneCount}/${plan.totalCount} tasks).\n`);
      process.exit(0);
    }
    const planModel = model || readConfigModelRole("plan", cwd) || undefined;
    const revRes = await reviewPlan(plan, { cwd, model: planModel, signal: controller.signal });
    if (controller.signal.aborted || revRes.status === "aborted") stop("Plan review cancelled.");
    if (!revRes.ok) stop(revRes.error || "Plan review failed.");
    const parsed = parseStructuredVerdict(revRes.text);
    decide(parsed.verdict === "APPROVE" ? "reviewed" : "saved");
    appendLedgerEntry(root, {
      kind: "plan_review",
      slug: plan.slug,
      verdict: parsed.verdict,
      summary: parsed.summary,
      details: { findings: parsed.findings },
    });
    const color = parsed.verdict === "APPROVE" ? GREEN : YELLOW;
    process.stdout.write(`${color}${BOLD}PLAN REVIEW: ${parsed.verdict}${RESET} — ${parsed.summary}\n`);
    for (const f of parsed.findings) {
      process.stdout.write(`  - ${f}\n`);
    }
    process.exit(parsed.verdict === "APPROVE" ? 0 : 1);
  }

  if (sub === "ulw-plan" && objective) {
    const res = await runUlwPlanWorkflow({
      cwd,
      topic: objective,
      slug,
      sessionId,
      sessionFile,
      model,
      fast,
      noReview,
      maxReviews,
      streamOutput: true,
      signal: controller.signal,
    });
    if (!res.ok || !res.plan) {
      process.stderr.write(`${RED}${res.error || "Plan workflow failed"}${RESET}\n`);
      process.exit(1);
    }
    process.stdout.write(formatPlanSummary(res.plan, useColor));
    process.stderr.write(
      `${GREEN}Plan '${res.plan.slug}' ${res.plan.status}${RESET} (${res.plan.totalCount} tasks · review=${res.reviewVerdict}${res.localArtifactPath ? ` · synced local://${basename(res.localArtifactPath)}` : ""}).\n` +
        `${DIM}Next: ':plan edit ${res.plan.slug}' · ':plan ${res.plan.status === "reviewed" ? "execute" : "review"} ${res.plan.slug}'${RESET}\n`,
    );
    process.exit(0);
  }

  process.stderr.write(
    "Usage: plan-workflow.ts <show|edit|list|save|approve|review|ulw-plan> [--cwd DIR] [--session ID] [--session-file FILE] [--slug NAME] [-m MODEL] [--fast] [--no-review] [-- ARGS]\n",
  );
  process.exit(1);
}
