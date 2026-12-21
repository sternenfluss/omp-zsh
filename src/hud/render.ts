import type { DaemonSnapshot, TodoItem } from "../daemon/protocol.ts";
import { isClosedTodo, selectCollapsedTodos, todoMatchesAnyDescription } from "../daemon/state.ts";
import { isLiveWorkLabel, paintWorkingLabel, statusShimmerEnabled, STATUS_SWEEP_STEPS } from "../next/status-shimmer.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2;38;5;245m";
const CYAN = "\x1b[36m";
const BOLD_CYAN = "\x1b[1;36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const BOLD_YELLOW = "\x1b[1;33m";
const MAGENTA = "\x1b[35m";
const BOLD_MAGENTA = "\x1b[1;35m";
const RED = "\x1b[31m";
const BOLD_RED = "\x1b[1;31m";
const STRIKE_DIM = "\x1b[2;9;38;5;245m";
const REVERSE = "\x1b[7m";

export type ComposerMode = "steer" | "queue" | "btw";

export interface HudRenderState {
  snapshot: DaemonSnapshot;
  width: number;
  height: number;
  spinnerFrame: number;
  composerMode: ComposerMode;
  composerText: string;
  composerCursor: number;
  expandedTodos: boolean;
  streamMode: boolean;
  flashMessage?: string;
  nowMs?: number;
  statusShimmer?: boolean;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function toRoman(n: number): string {
  const map: Array<[number, string]> = [
    [10, "X"],
    [9, "IX"],
    [5, "V"],
    [4, "IV"],
    [1, "I"],
  ];
  let rem = Math.max(1, n);
  let out = "";
  for (const [val, sym] of map) {
    while (rem >= val) {
      out += sym;
      rem -= val;
    }
  }
  return out;
}

export function sanitizeSingleLine(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
}

export function truncatePlain(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  const clean = sanitizeSingleLine(text);
  if (clean.length <= maxCols) return clean;
  if (maxCols === 1) return "…";
  return `${clean.slice(0, maxCols - 1)}…`;
}

function formatElapsed(startedAt: number | undefined, nowMs: number): string {
  if (!startedAt || nowMs <= startedAt) return "";
  const secs = Math.floor((nowMs - startedAt) / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m${rem < 10 ? "0" : ""}${rem}s`;
}

function renderTodoRow(
  task: TodoItem,
  subagentMatched: boolean,
  spinnerGlyph: string,
  width: number,
): string {
  const maxText = Math.max(8, width - 5);
  const label = truncatePlain(task.content, maxText);
  if (task.status === "completed") {
    return `  ${GREEN}✓${RESET} ${STRIKE_DIM}${label}${RESET}`;
  }
  if (task.status === "abandoned") {
    return `  ${DIM}✕ ${label}${RESET}`;
  }
  if (task.status === "in_progress") {
    return `  ${BOLD_CYAN}${spinnerGlyph} ${label}${RESET}`;
  }
  if (subagentMatched) {
    return `  ${CYAN}${spinnerGlyph} ${label}${RESET} ${DIM}⚡${RESET}`;
  }
  return `  ${DIM}☐${RESET} ${label}`;
}

/**
 * Pure terminal frame builder for the HUD pane. Produces an array of exact
 * screen rows (<= height) with no side effects so layout and width handling
 * can be tested deterministically.
 */
export function renderHudLines(state: HudRenderState): string[] {
  const width = Math.max(24, state.width);
  const height = Math.max(6, state.height);
  const now = state.nowMs ?? Date.now();
  const snap = state.snapshot;
  const spin = SPINNER[state.spinnerFrame % SPINNER.length];
  const rule = `${DIM}${"─".repeat(width)}${RESET}`;

  const lines: string[] = [];

  // 1. Header row
  const statusPart =
    snap.status === "running"
      ? `${BOLD_CYAN}${spin} Running${RESET}`
      : snap.status === "tui_lease"
        ? `${BOLD_YELLOW}⏸ :tui${RESET}`
        : `${GREEN}● Idle${RESET}`;
  const elapsed = snap.status === "running" ? formatElapsed(snap.turnStartedAt, now) : "";
  const runningSubs = snap.subagents.filter((s) => s.status === "running");
  const runningTans = (snap.tanWorkers || []).filter((w) => w.status === "running");
  const badges: string[] = [];
  if (snap.orchestration && (snap.orchestration.status === "running" || snap.orchestration.status === "verifying")) {
    const orch = snap.orchestration;
    const icon = orch.kind === "ulw-execute" ? "🪨" : orch.kind === "goal" ? "◎" : "♾";
    const lbl =
      orch.kind === "ulw-execute" && typeof orch.planTotal === "number" && orch.planTotal > 0
        ? `${orch.planDone ?? 0}/${orch.planTotal}`
        : orch.maxIterations > 0
          ? `${orch.iteration}/${orch.maxIterations}`
          : orch.kind;
    badges.push(`${BOLD_MAGENTA}${icon} ${lbl}${RESET}`);
  }
  if (snap.todoTotal > 0) {
    const doneAll = snap.todoDone >= snap.todoTotal;
    badges.push(doneAll ? `${GREEN}✓ ${snap.todoDone}/${snap.todoTotal}${RESET}` : `${CYAN}☐ ${snap.todoDone}/${snap.todoTotal}${RESET}`);
  }
  if (runningSubs.length > 0) {
    badges.push(`${MAGENTA}⚡${runningSubs.length}${RESET}`);
  }
  if (runningTans.length > 0) {
    badges.push(`${YELLOW}tan:${runningTans.length}${RESET}`);
  }
  const qTotal = snap.queuedMessages.steering.length + snap.queuedMessages.followUp.length;
  if (qTotal > 0) {
    badges.push(`${YELLOW}Q:${qTotal}${RESET}`);
  }
  if (elapsed) {
    badges.push(`${DIM}${elapsed}${RESET}`);
  }
  const modelShort = snap.model ? snap.model.replace(/^[^/]+\//, "") : "";
  const modelPart = modelShort ? ` ${DIM}${truncatePlain(modelShort, Math.max(10, Math.floor(width / 3)))}${RESET}` : "";
  lines.push(`${statusPart}${modelPart}${badges.length > 0 ? `  ${badges.join(" ")}` : ""}`);
  // Activity sub-header
  const activityLabel = snap.activityLabel || (snap.status === "running" ? "Working..." : "Ready");
  const actText = truncatePlain(activityLabel, width - 2);
  const animateActivity = snap.status === "running" && snap.pendingApprovals.length === 0 &&
    (state.statusShimmer ?? statusShimmerEnabled()) && isLiveWorkLabel(activityLabel);
  const activityLine = animateActivity
    ? paintWorkingLabel(actText, Math.floor(now / 80) % STATUS_SWEEP_STEPS, snap.activityItalic)
    : `${snap.activityItalic ? DIM_ITALIC : DIM}${actText}${RESET}`;
  lines.push(activityLine);
  lines.push(rule);

  // Reserve bottom 3 rows: rule + composer + footer
  const reservedBottom = 3;
  const bodyBudget = Math.max(1, height - lines.length - reservedBottom);
  const body: string[] = [];

  // 2. Pending Approval Alert Banner (highest priority)
  if (snap.pendingApprovals.length > 0) {
    const first = snap.pendingApprovals[0];
    const title = truncatePlain(first.title || first.message || first.method, width - 14);
    body.push(`${BOLD_RED}⚠ APPROVAL (${snap.pendingApprovals.length})${RESET} ${BOLD_YELLOW}${title}${RESET}`);
    body.push(`  ${YELLOW}Press Ctrl-A to respond here, or run :approve in shell${RESET}`);
  }

  // 2b. Active Orchestration Loop / Boulder Banner
  if (snap.orchestration && (snap.orchestration.status === "running" || snap.orchestration.status === "verifying") && body.length < bodyBudget - 1) {
    const orch = snap.orchestration;
    const tag = orch.status === "verifying" ? `${YELLOW}verifying${RESET}` : `${CYAN}${orch.kind}${RESET}`;
    const progress =
      orch.kind === "ulw-execute" && typeof orch.planTotal === "number" && orch.planTotal > 0
        ? ` (${orch.planDone ?? 0}/${orch.planTotal})`
        : orch.maxIterations > 0
          ? ` (${orch.iteration}/${orch.maxIterations})`
          : "";
    body.push(`${BOLD_MAGENTA}Orch${RESET} ${tag}${progress} ${DIM}${truncatePlain(orch.objective, Math.max(10, width - 26))}${RESET}`);
  }

  // 2c. Running Tan Workers summary
  if (runningTans.length > 0 && body.length < bodyBudget - 1) {
    for (const tw of runningTans.slice(0, 2)) {
      if (body.length >= bodyBudget) break;
      body.push(`  ${YELLOW}${spin} ${tw.id}${RESET} ${DIM}${truncatePlain(tw.prompt, width - 12)}${RESET}`);
    }
  }

  // 3. Live Todos section
  const runningDescs = runningSubs
    .map((s) => s.description || s.task || s.agent)
    .filter((v): v is string => Boolean(v));

  if (snap.todoPhases.length > 0) {
    const modeTag = state.expandedTodos ? "all" : "focus";
    body.push(`${BOLD}Todos${RESET} ${DIM}(${snap.todoDone}/${snap.todoTotal} · ${modeTag})${RESET}`);
    const todoRowCap = state.expandedTodos
      ? Math.max(4, bodyBudget - body.length)
      : Math.max(3, Math.min(8, Math.floor(bodyBudget * 0.55)));
    let usedTodoRows = 0;

    for (let pi = 0; pi < snap.todoPhases.length && usedTodoRows < todoRowCap; pi++) {
      const phase = snap.todoPhases[pi];
      if (snap.todoPhases.length > 1) {
        const phaseDone = phase.tasks.filter(isClosedTodo).length;
        const header = truncatePlain(`${toRoman(pi + 1)}. ${phase.name}`, width - 10);
        body.push(`${DIM}${header} (${phaseDone}/${phase.tasks.length})${RESET}`);
        usedTodoRows++;
        if (usedTodoRows >= todoRowCap) break;
      }

      const isMatched = (task: TodoItem) =>
        runningDescs.length > 0 && todoMatchesAnyDescription(task.content, runningDescs);

      const remaining = Math.max(1, todoRowCap - usedTodoRows);
      if (state.expandedTodos) {
        for (const task of phase.tasks) {
          if (usedTodoRows >= todoRowCap) break;
          body.push(renderTodoRow(task, isMatched(task), spin, width));
          usedTodoRows++;
        }
      } else {
        const sel = selectCollapsedTodos(phase.tasks, isMatched, Math.max(1, remaining - 1));
        for (const task of sel.items) {
          if (usedTodoRows >= todoRowCap) break;
          body.push(renderTodoRow(task, isMatched(task), spin, width));
          usedTodoRows++;
        }
        if (sel.summary && usedTodoRows < todoRowCap) {
          body.push(`  ${DIM}${truncatePlain(sel.summary, width - 4)}${RESET}`);
          usedTodoRows++;
        }
      }
    }
  } else if (!state.streamMode) {
    body.push(`${DIM}No todos in this turn yet.${RESET}`);
  }

  // 4. Queued Messages (steering + follow-up chips)
  if (qTotal > 0 && body.length < bodyBudget - 1) {
    body.push(`${BOLD_YELLOW}Queue${RESET} ${DIM}(Ctrl-P promote · Ctrl-K pop)${RESET}`);
    for (let i = 0; i < snap.queuedMessages.steering.length && body.length < bodyBudget; i++) {
      const isLive = i < snap.queuedMessages.liveSteered;
      const prefix = isLive ? `${CYAN}↪*${RESET}` : `${CYAN}↪${RESET}`;
      body.push(`  ${prefix} ${truncatePlain(snap.queuedMessages.steering[i], width - 6)}`);
    }
    for (const msg of snap.queuedMessages.followUp) {
      if (body.length >= bodyBudget) break;
      body.push(`  ${YELLOW}+${RESET} ${truncatePlain(msg, width - 6)}`);
    }
  }

  // 5. Running Subagents
  if (runningSubs.length > 0 && body.length < bodyBudget - 1) {
    body.push(`${BOLD_MAGENTA}Subagents (${runningSubs.length})${RESET}`);
    for (const sub of runningSubs) {
      if (body.length >= bodyBudget) break;
      const desc = sub.description || sub.task || sub.agent;
      const toolTag = sub.currentTool ? ` [${sub.currentTool}]` : "";
      body.push(`  ${MAGENTA}${spin}${RESET} ${truncatePlain(`${sub.agent}: ${desc}${toolTag}`, width - 6)}`);
    }
  }

  // 6. Active /btw side answer
  if (snap.btw && snap.btw.answer && body.length < bodyBudget - 1) {
    body.push(`${BOLD_MAGENTA}btw${RESET} ${DIM}${truncatePlain(snap.btw.question, width - 8)}${RESET}`);
    const ansLines = snap.btw.answer.split("\n").filter((l) => l.trim()).slice(-3);
    for (const al of ansLines) {
      if (body.length >= bodyBudget) break;
      body.push(`  ${truncatePlain(al, width - 4)}`);
    }
  }

  // 7. Split-mode stream preview OR recent activity log filling remaining budget
  const remaining = bodyBudget - body.length;
  if (remaining >= 2) {
    if (state.streamMode && snap.streamTail.length > 0) {
      body.push(`${DIM}── Output ──${RESET}`);
      const slice = snap.streamTail.slice(-(remaining - 1));
      for (const sline of slice) {
        body.push(truncatePlain(sline, width));
      }
    } else if (snap.recentActivity.length > 0) {
      body.push(`${DIM}── Activity ──${RESET}`);
      const slice = snap.recentActivity.slice(-(remaining - 1));
      for (const ev of slice) {
        const prefix = ev.isError ? `${RED}✗${RESET}` : `${DIM}·${RESET}`;
        body.push(`${prefix} ${truncatePlain(ev.text, width - 3)}`);
      }
    }
  }

  // Trim or pad body to exact budget so composer stays pinned at the bottom
  const clippedBody = body.slice(0, bodyBudget);
  lines.push(...clippedBody);
  while (lines.length < height - reservedBottom) {
    lines.push("");
  }

  // 8. Bottom pinned rule + composer + footer
  lines.push(rule);

  const modeLabel =
    state.composerMode === "steer"
      ? snap.status === "running"
        ? "steer"
        : "send"
      : state.composerMode === "queue"
        ? "queue"
        : "btw";
  const modeStyle =
    state.composerMode === "steer"
      ? BOLD_CYAN
      : state.composerMode === "queue"
        ? BOLD_YELLOW
        : BOLD_MAGENTA;
  const promptPrefixPlain = `[${modeLabel}] > `;
  const inputAvail = Math.max(8, width - promptPrefixPlain.length);
  const rawText = state.composerText;
  const cursor = Math.max(0, Math.min(rawText.length, state.composerCursor));

  // Scroll horizontal window around cursor
  let winStart = 0;
  if (cursor >= inputAvail) {
    winStart = cursor - inputAvail + 1;
  }
  const visible = rawText.slice(winStart, winStart + inputAvail);
  const relCursor = cursor - winStart;

  let renderedInput: string;
  if (!rawText) {
    const placeholder =
      state.composerMode === "steer"
        ? snap.status === "running"
          ? "steer agent (+queue, ;btw)…"
          : "prompt…"
        : state.composerMode === "queue"
          ? "queue follow-up…"
          : "ask /btw…";
    renderedInput = `${REVERSE} ${RESET}${DIM}${truncatePlain(placeholder, inputAvail - 1)}${RESET}`;
  } else {
    const before = visible.slice(0, relCursor);
    const at = visible[relCursor] ?? " ";
    const after = visible.slice(relCursor + 1);
    renderedInput = `${before}${REVERSE}${at}${RESET}${after}`;
  }
  lines.push(`${modeStyle}[${modeLabel}]${RESET} ${DIM}>${RESET} ${renderedInput}`);

  // Footer hints or transient flash message
  if (state.flashMessage) {
    lines.push(`${CYAN}${truncatePlain(state.flashMessage, width)}${RESET}`);
  } else {
    const footer =
      snap.pendingApprovals.length > 0
        ? "Ctrl-A approve · Tab mode · Ctrl-T todos · Ctrl-X abort · Ctrl-D close"
        : "Enter send · Tab mode · Ctrl-T todos · Ctrl-X abort · Alt-← shell · Ctrl-D close";
    lines.push(`${DIM}${truncatePlain(footer, width)}${RESET}`);
  }

  return lines.slice(0, height);
}

/**
 * Wraps rendered rows into a single atomic ANSI screen update (cursor home +
 * clear-to-EOL per line) to avoid terminal flicker.
 */
export function buildHudScreenBuffer(lines: string[]): string {
  let out = "\x1b[H";
  for (let i = 0; i < lines.length; i++) {
    out += `${lines[i]}\x1b[K`;
    if (i < lines.length - 1) out += "\r\n";
  }
  out += "\x1b[J";
  return out;
}
