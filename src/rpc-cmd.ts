#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { formatFzfHeader, getFzfPaneWidth, getFzfPreviewWindow, getPreviewWidth } from "./fzf.ts";
import { StreamingMarkdownRenderer, wrapAnsiLine } from "./markdown.ts";
import { splitModelSpec } from "./models.ts";
import { captureOmpRuntime, localHandoffPath, requireLocalHandoff, wantsLocalHandoff, type OmpRuntime } from "./next/local-handoff.ts";
import { RpcFrameDecoder, extractPromptResultError } from "./rpc-ui.ts";
import { copyToClipboard, discoverSessionFamily, extractSessionIdFromFile, findSessionFile, formatRelativeTime, readSessionHeader, readSessionModel, truncateText } from "./session.ts";
import {
  buildConversationLog,
  buildUnifiedTreeModel,
  filterConversationLogEntries,
  formatConversationLogFzfLines,
  formatConversationLogHeader,
  formatConversationLogPlain,
  formatConversationLogPreview,
  formatConversationLogPrompt,
  formatGraphFzfLines,
  formatGraphPreview,
  formatGraphRow,
  formatTreeHeader,
  formatTreePrompt,
  nextTreeViewMode,
  overlayRpcTree,
  parseSessionFileTree,
  renderUnifiedTreeRows,
  type ConversationLogEntry,
  type ConversationLogPickerState,
  type GraphRow,
  type ParsedSessionTree,
  type TreePickerState,
  type TreeViewMode,
  type UnifiedTreeModel,
} from "./tree-graph.ts";
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2;38;5;245m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";

const COMPACT_MODES: Record<string, true> = {
  soft: true,
  remote: true,
  snapcompact: true,
  handoff: true,
};

const SHAKE_MODES: Record<string, true> = {
  elide: true,
  images: true,
  thinking: true,
};

export function buildPluginReloadPrompt(versionText: string): string {
  const match = versionText.match(/(?:^|[^0-9])(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?/);
  if (!match) return "/reload-plugins";
  const [, major, minor, patch] = match.map(Number);
  const supportsReloadKeep =
    major! > 19 || (major === 19 && (minor! > 7 || (minor === 7 && patch! >= 1)));
  return supportsReloadKeep ? "/reload keep" : "/reload-plugins";
}

function shQuote(val: string): string {
  return `'${val.replace(/'/g, "'\\''")}'`;
}

function writeVars(stateFile: string | undefined, vars: Record<string, string | undefined>): void {
  if (!stateFile) return;
  const lines: string[] = [];
  for (const [k, v] of Object.entries(vars)) {
    if (v !== undefined) lines.push(`${k}=${shQuote(v)}`);
  }
  writeFileSync(stateFile, lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
}

function formatNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function renderUsageBar(percent: number, width = 24): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  const bar = `${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}`;
  const color = clamped >= 85 ? RED : clamped >= 65 ? YELLOW : GREEN;
  return `${color}${bar}${RESET}`;
}

/**
 * Builds the RPC command payload for `:compact [soft|remote|snapcompact|handoff] [focus]`.
 * Mode-pinned invocations go through `prompt: "/compact ..."` so omp preserves the mode chain;
 * plain `:compact [focus]` uses the native `{ type: "compact" }` RPC command directly.
 */
export function buildCompactRpcCommand(args: string[]): Record<string, unknown> {
  const trimmed = args.map((a) => a.trim()).filter(Boolean);
  if (trimmed.length > 0 && COMPACT_MODES[trimmed[0].toLowerCase()]) {
    return { type: "prompt", message: `/compact ${trimmed.join(" ")}` };
  }
  const instructions = trimmed.join(" ");
  return instructions
    ? { type: "compact", customInstructions: instructions }
    : { type: "compact" };
}

/**
 * Builds the RPC command payload for `:shake [elide|images|thinking]`.
 */
export function buildShakeRpcCommand(args: string[]): { cmd?: Record<string, unknown>; error?: string } {
  const trimmed = args.map((a) => a.trim().toLowerCase()).filter(Boolean);
  if (trimmed.length > 1) {
    return { error: "Usage: :shake [elide|images|thinking]" };
  }
  if (trimmed.length === 1 && !SHAKE_MODES[trimmed[0]]) {
    return { error: `Unknown shake mode: ${trimmed[0]} (expected: elide, images, thinking)` };
  }
  const suffix = trimmed.length === 1 ? ` ${trimmed[0]}` : "";
  return { cmd: { type: "prompt", message: `/shake${suffix}` } };
}

/**
 * Formats `get_state` (+ optional `get_session_stats`) into a concise terminal
 * context-usage report for `:context`.
 */
export function formatContextReport(
  state: Record<string, unknown>,
  stats?: Record<string, unknown>,
): string {
  const lines: string[] = [];
  const sid = typeof state.sessionId === "string" ? state.sessionId : "";
  const sname = typeof state.sessionName === "string" ? state.sessionName : "";
  const modelObj = state.model as Record<string, unknown> | undefined;
  const modelStr =
    modelObj && typeof modelObj.id === "string"
      ? typeof modelObj.provider === "string" && modelObj.provider
        ? `${modelObj.provider}/${modelObj.id}`
        : modelObj.id
      : "<default>";
  const thinking =
    (typeof state.configuredThinkingLevel === "string" && state.configuredThinkingLevel) ||
    (typeof state.thinkingLevel === "string" && state.thinkingLevel) ||
    "";

  lines.push(`${BOLD}${CYAN}Context Usage${RESET}${sname ? ` ${DIM}— ${sname}${RESET}` : ""}`);

  const cu = state.contextUsage as Record<string, unknown> | undefined;
  if (cu && typeof cu.tokens === "number" && typeof cu.contextWindow === "number" && cu.contextWindow > 0) {
    const pct =
      typeof cu.percent === "number"
        ? cu.percent
        : (cu.tokens / cu.contextWindow) * 100;
    lines.push(
      `  window:   ${renderUsageBar(pct)} ${BOLD}${pct.toFixed(1)}%${RESET} (${formatNum(cu.tokens)} / ${formatNum(cu.contextWindow)} tokens)`,
    );
  } else {
    lines.push(`  window:   ${DIM}<unavailable — send a turn first>${RESET}`);
  }

  lines.push(`  model:    ${modelStr}${thinking ? `:${thinking}` : ""}`);
  if (sid) lines.push(`  session:  ${sid}`);
  if (typeof state.messageCount === "number") {
    lines.push(`  messages: ${state.messageCount}`);
  }

  if (stats) {
    const tokens = stats.tokens as Record<string, unknown> | undefined;
    const cost = typeof stats.cost === "number" ? stats.cost : undefined;
    if (tokens) {
      const parts: string[] = [];
      if (typeof tokens.input === "number") parts.push(`in ${formatNum(tokens.input)}`);
      if (typeof tokens.output === "number") parts.push(`out ${formatNum(tokens.output)}`);
      if (typeof tokens.cacheRead === "number" && tokens.cacheRead > 0) {
        parts.push(`cache-read ${formatNum(tokens.cacheRead)}`);
      }
      if (typeof tokens.cacheWrite === "number" && tokens.cacheWrite > 0) {
        parts.push(`cache-write ${formatNum(tokens.cacheWrite)}`);
      }
      if (parts.length > 0) lines.push(`  tokens:   ${parts.join(" · ")}`);
    }
    if (cost !== undefined) {
      lines.push(`  cost:     $${cost.toFixed(4)}`);
    }
  }

  return lines.join("\n") + "\n";
}

export function parseRunArgs(argv: string[]): { yes: boolean; command: string } {
  const input = argv.join(" ").trim();
  const tokens = /\S+\s*/y;
  let yes = false;
  let offset = 0;
  for (let match = tokens.exec(input); match; match = tokens.exec(input)) {
    switch (match[0].trimEnd()) {
      case "-y":
      case "--yes":
        yes = true;
        break;
      case "--":
        return { yes, command: input.slice(tokens.lastIndex) };
      default:
        return { yes, command: input.slice(offset) };
    }
    offset = tokens.lastIndex;
  }
  return { yes, command: "" };
}

export function formatBashExecutionFooter(
  res: Record<string, unknown>,
  useColor = true,
): string {
  const exitCode = typeof res.exitCode === "number" ? res.exitCode : undefined;
  const status = res.cancelled === true
    ? "Command cancelled"
    : res.timedOut === true
      ? "Command timed out"
      : exitCode !== undefined && exitCode !== 0
        ? `Command exited ${exitCode}`
        : undefined;
  const details: string[] = [];
  if (!status && exitCode !== undefined) details.push(`exit ${exitCode}`);
  const lines = typeof res.totalLines === "number" ? res.totalLines : res.outputLines;
  if (typeof lines === "number") details.push(`${lines} ${lines === 1 ? "line" : "lines"}`);
  if (res.truncated === true) details.push("truncated");
  if (typeof res.artifactId === "string" && res.artifactId) details.push(`artifact ${res.artifactId}`);

  const summary = status
    ? `${status} — output added to session context`
    : "Added output to session context";
  const footer = `${status ? "✗" : "✓"} ${summary}${details.length ? ` (${details.join(", ")})` : ""}`;
  return useColor ? `${DIM}${footer}${RESET}` : footer;
}

function confirmBashInjection(command: string): boolean {
  let fdIn: number | undefined;
  let fdOut: number | undefined;
  try {
    try {
      fdIn = openSync("/dev/tty", "r");
      fdOut = openSync("/dev/tty", "w");
    } catch {
      return true;
    }
    writeSync(fdOut, `${DIM}Run and add output to session context?${RESET} ${CYAN}${command}${RESET} ${DIM}[Y/n]${RESET} `);
    const bytes: number[] = [];
    const buf = Buffer.alloc(1);
    while (readSync(fdIn, buf, 0, 1, null) > 0 && buf[0] !== 0x0a && buf[0] !== 0x0d) {
      bytes.push(buf[0]);
    }
    const answer = Buffer.from(bytes).toString("utf8").trim().toLowerCase();
    return answer === "" || answer === "y" || answer === "yes";
  } finally {
    if (fdOut !== undefined) closeSync(fdOut);
    if (fdIn !== undefined) closeSync(fdIn);
  }
}

export interface BtwHistoryTurn {
  question: string;
  answer: string;
  status: string;
  createdAt?: number;
  updatedAt?: number;
  error?: string;
}

export interface BtwHistoryRecord extends BtwHistoryTurn {
  id: string;
  leafId?: string | null;
  followUps?: BtwHistoryTurn[];
}

export type BtwInvocation =
  | { mode: "pick" }
  | { mode: "list" }
  | { mode: "clear" }
  | { mode: "show"; target?: string }
  | { mode: "select"; target?: string }
  | { mode: "ask"; question: string }
  | { mode: "followup"; target?: string; question: string }
  | { mode: "error"; error: string };

export function getLatestBtwTurn(rec: BtwHistoryRecord): BtwHistoryTurn {
  const followUps = Array.isArray(rec.followUps) ? rec.followUps : [];
  return followUps.length > 0 ? followUps[followUps.length - 1] : rec;
}

export function getBtwTurnCount(rec: BtwHistoryRecord): number {
  return 1 + (Array.isArray(rec.followUps) ? rec.followUps.length : 0);
}

function looksLikeBtwRef(token: string): boolean {
  const stripped = token.replace(/^@/, "");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(stripped)) return false;
  return token.startsWith("@") || /[0-9]/.test(stripped) || /^[0-9a-fA-F-]{4,}$/.test(stripped);
}

/**
 * Parses arguments to `:btw [...]` without hijacking natural-language questions
 * (e.g. `:btw list all callers of foo` is treated as a question, whereas `:btw list`
 * lists topics and `:btw + <msg>` follows up on the active topic).
 */
export function parseBtwInvocation(args: string[]): BtwInvocation {
  const tokens = args.map((a) => a.trim()).filter(Boolean);
  if (tokens.length === 0) {
    return { mode: "pick" };
  }

  const first = tokens[0];
  const lower = first.toLowerCase();
  const tail = tokens.slice(1).join(" ").trim();

  if ((lower === "list" || lower === "ls") && tokens.length === 1) {
    return { mode: "list" };
  }
  if (lower === "new") {
    return tail ? { mode: "ask", question: tail } : { mode: "clear" };
  }
  if (lower === "show" || lower === "view") {
    if (tokens.length === 1) return { mode: "show" };
    if (tokens.length === 2 && looksLikeBtwRef(tokens[1])) {
      return { mode: "show", target: tokens[1].replace(/^@/, "") };
    }
  }
  if (lower === "use" || lower === "select") {
    if (tokens.length === 1) return { mode: "select" };
    if (tokens.length === 2) {
      return { mode: "select", target: tokens[1].replace(/^@/, "") };
    }
  }
  if (first === "+" || lower === "-r" || lower === "--reply") {
    if (!tail) {
      return { mode: "error", error: "Usage: :btw + <follow-up question>" };
    }
    return { mode: "followup", question: tail };
  }
  if (lower === "--id") {
    if (tokens.length < 2) {
      return { mode: "error", error: "Usage: :btw --id <id|index> [follow-up question]" };
    }
    const target = tokens[1].replace(/^@/, "");
    const restQ = tokens.slice(2).join(" ").trim();
    return restQ ? { mode: "followup", target, question: restQ } : { mode: "select", target };
  }
  if (first.startsWith("@") && first.length > 1) {
    const target = first.slice(1);
    return tail ? { mode: "followup", target, question: tail } : { mode: "select", target };
  }

  return { mode: "ask", question: tokens.join(" ") };
}

export function resolveBtwRecord(
  records: BtwHistoryRecord[],
  ref: string,
): { record?: BtwHistoryRecord; error?: string } {
  const cleaned = ref.trim().replace(/^@/, "");
  if (!cleaned) {
    return { error: "Missing /btw topic reference." };
  }

  // Exact ID match first (wins over numeric index if an ID happens to be digits)
  const lower = cleaned.toLowerCase();
  const exact = records.find((r) => r.id.toLowerCase() === lower);
  if (exact) return { record: exact };

  // 1-based index from `:btw list`
  if (/^[1-9][0-9]*$/.test(cleaned)) {
    const idx = Number.parseInt(cleaned, 10) - 1;
    if (idx >= 0 && idx < records.length) {
      return { record: records[idx] };
    }
  }

  // Unique ID prefix match
  const matches = records.filter((r) => r.id.toLowerCase().startsWith(lower));
  if (matches.length === 1) return { record: matches[0] };
  if (matches.length > 1) {
    return {
      error: `Ambiguous /btw topic prefix "${cleaned}" (${matches.length} matches). Provide more characters or use :btw.`,
    };
  }
  return { error: `No /btw topic matching "${cleaned}" in this session.` };
}

export function formatBtwRow(
  rec: BtwHistoryRecord,
  index: number,
  activeId?: string,
  useColor = true,
): string {
  const isActive = Boolean(activeId && rec.id === activeId);
  const badge = isActive ? (useColor ? `${GREEN}●${RESET}` : "*") : " ";
  const idxStr = String(index + 1).padStart(2);
  const shortId = (rec.id || "").slice(0, 8).padEnd(8);
  const turns = getBtwTurnCount(rec);
  const turnTag = `${turns}t`.padStart(3);
  const latest = getLatestBtwTurn(rec);
  const ts = typeof latest.updatedAt === "number" && latest.updatedAt > 0
    ? latest.updatedAt
    : typeof rec.createdAt === "number" && rec.createdAt > 0
      ? rec.createdAt
      : 0;
  const age = ts > 0 ? formatRelativeTime(ts).padStart(4) : "    ";
  const statusBadge =
    latest.status && latest.status !== "complete"
      ? useColor
        ? ` ${YELLOW}[${latest.status}]${RESET}`
        : ` [${latest.status}]`
      : "";
  const title = truncateText((rec.question || "").replace(/\s+/g, " ").trim(), 72);
  if (!useColor) {
    return `${badge} ${idxStr}  ${shortId}  ${turnTag}  ${age}  ${title}${statusBadge}`;
  }
  return `${badge} ${DIM}${idxStr}${RESET}  ${CYAN}${shortId}${RESET}  ${DIM}${turnTag}  ${age}${RESET}  ${title}${statusBadge}`;
}

export function formatBtwList(
  records: BtwHistoryRecord[],
  activeId?: string,
  useColor = true,
): string {
  if (records.length === 0) {
    return `${useColor ? DIM : ""}No /btw history in this session.${useColor ? RESET : ""}\n`;
  }
  const lines = records.map((rec, i) => formatBtwRow(rec, i, activeId, useColor));
  if (useColor) {
    lines.push(
      `${DIM}Tip: :btw + <msg> follows up active/latest · :btw @<id|#> <msg> targets one · :btw opens picker${RESET}`,
    );
  }
  return lines.join("\n") + "\n";
}

export function formatBtwThread(rec: BtwHistoryRecord, useColor = true): string {
  const turns: BtwHistoryTurn[] = [rec, ...(Array.isArray(rec.followUps) ? rec.followUps : [])];
  const lines: string[] = [];
  const shortId = (rec.id || "").slice(0, 8);
  const header = `btw ${shortId} · ${turns.length} turn${turns.length === 1 ? "" : "s"}`;
  lines.push(useColor ? `${DIM}${header}${RESET}` : header);
  lines.push("");

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const q = (turn.question || "").trim();
    const a = (turn.answer || "").trim();
    const st = turn.status && turn.status !== "complete" ? ` [${turn.status}]` : "";
    const label = turns.length > 1 ? `Q${i + 1}:` : "Q:";
    lines.push(
      useColor
        ? `${CYAN}${BOLD}${label}${RESET} ${q}${st ? ` ${YELLOW}${st}${RESET}` : ""}`
        : `${label} ${q}${st}`,
    );
    if (a) {
      if (useColor) {
        const renderer = new StreamingMarkdownRenderer({ isTTY: true });
        const rendered = (renderer.push(`${a}\n`) + renderer.flush()).trimEnd();
        lines.push(rendered);
      } else {
        lines.push(a);
      }
    } else if (turn.error) {
      lines.push(useColor ? `${RED}${turn.error}${RESET}` : `Error: ${turn.error}`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
}

export function formatBtwHistory(records: Array<Record<string, unknown>>): string {
  if (records.length === 0) {
    return `${DIM}No /btw history in this session.${RESET}\n`;
  }
  return formatBtwList(records as unknown as BtwHistoryRecord[], undefined, true);
}

function commandExists(name: string): boolean {
  const res = spawnSync("sh", ["-c", `command -v "${name}" >/dev/null 2>&1`], { stdio: "ignore" });
  return res.status === 0;
}

function shellQuoteDouble(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export interface TodoTaskItem {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "abandoned";
  notes?: string;
}

export interface TodoPhaseItem {
  id: string;
  name: string;
  tasks: TodoTaskItem[];
}

export interface FlatTodoRow {
  key: string;
  phaseId: string;
  phaseName: string;
  task: TodoTaskItem;
  index: number;
}

export function normalizeTodoPhases(raw: unknown): TodoPhaseItem[] {
  if (!Array.isArray(raw)) return [];
  const phases: TodoPhaseItem[] = [];
  for (const phase of raw) {
    if (!phase || typeof phase.name !== "string" || !phase.name.trim() || !Array.isArray(phase.tasks)) continue;
    const tasks: TodoTaskItem[] = [];
    for (const task of phase.tasks) {
      if (!task || typeof task.content !== "string" || !task.content.trim()) continue;
      const status = task.status === "dropped" ? "abandoned" : task.status;
      const item: TodoTaskItem = {
        id: typeof task.id === "string" && task.id ? task.id : `task-${tasks.length + 1}`,
        content: task.content,
        status: status === "in_progress" || status === "completed" || status === "abandoned" ? status : "pending",
      };
      if (typeof task.notes === "string") item.notes = task.notes;
      tasks.push(item);
    }
    phases.push({
      id: typeof phase.id === "string" && phase.id ? phase.id : `phase-${phases.length + 1}`,
      name: phase.name,
      tasks,
    });
  }
  return phases;
}

export function flattenTodoItems(phases: TodoPhaseItem[]): FlatTodoRow[] {
  const rows: FlatTodoRow[] = [];
  for (const [phaseIndex, phase] of phases.entries()) {
    for (const [taskIndex, task] of phase.tasks.entries()) {
      rows.push({ key: `${phaseIndex}:${taskIndex}`, phaseId: phase.id, phaseName: phase.name, task, index: rows.length });
    }
  }
  return rows;
}

const TODO_STATUS = {
  pending: { icon: "○", color: DIM, marker: " " },
  in_progress: { icon: "●", color: YELLOW, marker: "-" },
  completed: { icon: "✓", color: GREEN, marker: "x" },
  abandoned: { icon: "✕", color: `\x1b[2m${RED}`, marker: "~" },
} as const;

function todoLine(text: string): string {
  return text.replace(/[\t\r\n]+/g, " ");
}

function todoIcon(task: TodoTaskItem, useColor: boolean): string {
  const { icon, color } = TODO_STATUS[task.status];
  return useColor ? `${color}${icon}${RESET}` : icon;
}

export function formatTodoRow(row: FlatTodoRow, useColor = true): string {
  return `${todoIcon(row.task, useColor)} [${todoLine(row.phaseName)}] ${todoLine(row.task.content)}`;
}

export function formatTodoPreview(phases: TodoPhaseItem[], selectedKey: string, useColor = true): string {
  const position = /^(\d+):(\d+)$/.exec(selectedKey);
  const phase = position ? phases[Number(position[1])] : undefined;
  const taskIndex = position ? Number(position[2]) : -1;
  const task = phase?.tasks[taskIndex];
  if (!phase || !task) return "Task not found.\n";

  const bold = useColor ? BOLD : "";
  const reset = useColor ? RESET : "";
  const lines = [`${todoIcon(task, useColor)} ${bold}${task.content}${reset}`];
  if (task.notes) lines.push("", task.notes);
  lines.push("", `${bold}${phase.name}${reset}`);
  for (const [index, item] of phase.tasks.entries()) {
    lines.push(`${index === taskIndex ? ">" : " "} ${todoIcon(item, useColor)} ${todoLine(item.content)}`);
  }
  return `${lines.join("\n")}\n`;
}

export function serializeTodosMarkdown(phases: TodoPhaseItem[]): string {
  const sections = phases.map((phase) => [
    `## ${todoLine(phase.name)}`,
    ...phase.tasks.map((task) => `- [${TODO_STATUS[task.status].marker}] ${todoLine(task.content)}`),
  ].join("\n"));
  return sections.length ? `${sections.join("\n\n")}\n` : "";
}

type TodoBoardAction = { kind: "edit" } | { kind: "prompt"; message: string };

function pickTodoWithFzf(phases: TodoPhaseItem[]): TodoBoardAction | undefined {
  const rows = flattenTodoItems(phases);
  const tmpDir = mkdtempSync(join(tmpdir(), "omp-zsh-todo-"));
  const dataFile = join(tmpDir, "todos.json");
  try {
    writeFileSync(dataFile, JSON.stringify({ phases, rows }), "utf8");
    const selfScript = resolve(import.meta.dir, "rpc-cmd.ts");
    const previewCmd = `bun ${shellQuoteDouble(selfScript)} todo-preview ${shellQuoteDouble(dataFile)} {1}`;
    let active = 0;
    let pending = 0;
    let done = 0;
    const lines = rows.map((row) => {
      if (row.task.status === "in_progress") active++;
      else if (row.task.status === "pending") pending++;
      else if (row.task.status === "completed") done++;
      return `${row.key}\t${formatTodoRow(row)}`;
    });
    const fzf = spawnSync("fzf", [
      "--ansi",
      "--layout=reverse",
      "--height=75%",
      "--border=rounded",
      "--delimiter=\t",
      "--with-nth=2",
      "--prompt=todo> ",
      `--header=${formatFzfHeader(
        `${active} active · ${pending} pending · ${done} done`,
        [
          ["Enter", "toggle"],
          ["^D", "done"],
          ["^X", "drop"],
          ["^R", "rm"],
          ["^N", "add"],
          ["^E", "$EDITOR"],
        ],
        { maxWidth: getFzfPaneWidth(55) },
      )}`,
      "--expect=ctrl-d,ctrl-x,ctrl-r,ctrl-n,ctrl-e",
      `--preview=${previewCmd}`,
      `--preview-window=${getFzfPreviewWindow(55)}`,
    ], {
      input: `${lines.join("\n")}\n`,
      stdio: ["pipe", "pipe", "inherit"],
      encoding: "utf8",
    });
    if (fzf.status !== 0 && fzf.status !== 1) return;
    const [key, pickedLine] = (fzf.stdout || "").split("\n", 2);
    if (key === "ctrl-e") return { kind: "edit" };
    if (key === "ctrl-n") {
      const text = readTodoFromTty();
      if (!text) return;
      // OMP treats the first token of a multi-token append as the phase name.
      return { kind: "prompt", message: `/todo append "${text.replace(/[\\"]/g, "\\$&")}"` };
    }
    const task = rows.find((row) => row.key === pickedLine?.split("\t", 1)[0])?.task;
    if (!task) return;
    const verb = key === "ctrl-x" ? "drop" : key === "ctrl-r" ? "rm"
      : key === "ctrl-d" || task.status === "in_progress" ? "done" : "start";
    // `start` tokenizes its argument; the other verbs match the rest of the line verbatim.
    const content = verb === "start" && /[\\"]/.test(task.content)
      ? `"${task.content.replace(/[\\"]/g, "\\$&")}"` : task.content;
    return { kind: "prompt", message: `/todo ${verb} ${content}` };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function readTodoFromTty(): string {
  const tty = openSync("/dev/tty", "r+");
  try {
    writeSync(tty, "New task: ");
    const bytes: number[] = [];
    const buf = Buffer.alloc(1);
    while (readSync(tty, buf, 0, 1, null) > 0 && buf[0] !== 0x0a && buf[0] !== 0x0d) {
      bytes.push(buf[0]);
    }
    return Buffer.from(bytes).toString("utf8").trim();
  } finally {
    closeSync(tty);
  }
}

function readLineFromTty(promptText: string): string | undefined {
  let tty: number;
  try {
    tty = openSync("/dev/tty", "r+");
  } catch {
    return undefined;
  }
  try {
    writeSync(tty, promptText);
    const bytes: number[] = [];
    const buf = Buffer.alloc(1);
    while (readSync(tty, buf, 0, 1, null) > 0) {
      if (buf[0] === 0x03 || buf[0] === 0x04 || buf[0] === 0x1b) return undefined;
      if (buf[0] === 0x0a || buf[0] === 0x0d) break;
      bytes.push(buf[0]);
    }
    return Buffer.from(bytes).toString("utf8").trim();
  } finally {
    closeSync(tty);
  }
}

export type CrossSessionNonTipChoice = "navigate" | "attach-tip" | "fork" | "cancel";

export function parseCrossSessionNonTipChoice(
  raw: string | undefined,
  allowFork: boolean,
): CrossSessionNonTipChoice {
  const ans = (raw ?? "").trim().toLowerCase();
  if (ans === "n" || ans === "nav" || ans === "navigate") return "navigate";
  if (ans === "a" || ans === "attach" || ans === "tip") return "attach-tip";
  if (allowFork && (ans === "f" || ans === "fork" || ans === "rewind" || ans === "new")) return "fork";
  return "cancel";
}

export function parseYesNoConfirm(raw: string | undefined): boolean {
  const ans = (raw ?? "").trim().toLowerCase();
  return ans === "y" || ans === "yes";
}

function confirmNewSessionRewindOnTty(opts: {
  entryId: string;
  summary: string;
  sourceSessionId?: string;
  indexLabel?: string;
}): boolean {
  const snippet = truncateText(opts.summary.replace(/\s+/g, " ").trim() || "(empty)", 56);
  const ref = opts.indexLabel ? `${opts.indexLabel} (${opts.entryId.slice(0, 8)})` : opts.entryId.slice(0, 8);
  const orig = opts.sourceSessionId ? `session ${opts.sourceSessionId.slice(0, 8)}` : "current session";
  const prompt =
    `${YELLOW}Create a new session rewound to ${ref}?${RESET}\n` +
    `${DIM}  "${snippet}" (original ${orig} stays unchanged)${RESET}\n` +
    `Proceed? [y/N]: `;
  return parseYesNoConfirm(readLineFromTty(prompt));
}

function promptCrossSessionNonTipOnTty(row: GraphRow): CrossSessionNonTipChoice {
  const entryShort = row.entryId.slice(0, 8);
  const sessShort = row.sessionShortId;
  const lines = [
    `${YELLOW}Entry ${entryShort} is inside session ${sessShort} (not its current tip).${RESET}`,
    `  ${CYAN}[n]${RESET} Attach ${sessShort} & move its leaf to ${entryShort} (in-place)`,
    `  ${CYAN}[a]${RESET} Attach ${sessShort} at its current tip (leave leaf unchanged)`,
  ];
  if (row.isUserMessage) {
    lines.push(`  ${CYAN}[f]${RESET} Create a NEW session rewound to ${entryShort} (original unchanged)`);
  }
  lines.push(`  ${DIM}[Enter/Esc] Cancel${RESET}`);
  const optsLabel = row.isUserMessage ? "[n/a/f/c]" : "[n/a/c]";
  const raw = readLineFromTty(`${lines.join("\n")}\nChoice ${optsLabel}: `);
  return parseCrossSessionNonTipChoice(raw, row.isUserMessage);
}

export interface SessionTreeNode {
  entry: Record<string, unknown>;
  children: SessionTreeNode[];
  label?: string;
}

export type TreeRowKind = "user" | "assistant" | "bash" | "summary" | "compact" | "clear" | "other";

export interface FlatTreeRow {
  id: string;
  parentId: string | null;
  kind: TreeRowKind;
  roleLabel: string;
  summary: string;
  fullText: string;
  timestamp?: string;
  label?: string;
  isActive: boolean;
  onActivePath: boolean;
  treePrefix: string;
  depth: number;
  isUserMessage: boolean;
}

export interface BranchMessageItem {
  entryId: string;
  text: string;
  index: number;
  timestamp?: string;
  replyPreview?: string;
}

function extractContentText(content: unknown): { text: string; toolNames: string[] } {
  if (typeof content === "string") return { text: content.trim(), toolNames: [] };
  if (!Array.isArray(content)) return { text: "", toolNames: [] };
  const texts: string[] = [];
  const toolNames: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      texts.push(rec.text.trim());
    } else if (
      (rec.type === "toolCall" || rec.type === "tool_use") &&
      typeof rec.name === "string" &&
      rec.name.trim()
    ) {
      toolNames.push(rec.name.trim());
    }
  }
  return { text: texts.join("\n").trim(), toolNames };
}

function parseTreeNode(raw: unknown): SessionTreeNode | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const entry = rec.entry && typeof rec.entry === "object" ? (rec.entry as Record<string, unknown>) : null;
  if (!entry || typeof entry.id !== "string" || !entry.id) return null;
  const rawChildren = Array.isArray(rec.children) ? rec.children : [];
  const children: SessionTreeNode[] = [];
  for (const child of rawChildren) {
    const parsed = parseTreeNode(child);
    if (parsed) children.push(parsed);
  }
  const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : undefined;
  return { entry, children, label };
}

export function normalizeSessionTree(data: unknown): { roots: SessionTreeNode[]; leafId: string | null } {
  if (!data || typeof data !== "object") return { roots: [], leafId: null };
  const rec = data as Record<string, unknown>;
  const rawRoots = Array.isArray(rec.tree) ? rec.tree : [];
  const roots: SessionTreeNode[] = [];
  for (const item of rawRoots) {
    const parsed = parseTreeNode(item);
    if (parsed) roots.push(parsed);
  }
  const leafId = typeof rec.leafId === "string" && rec.leafId ? rec.leafId : null;
  return { roots, leafId };
}

function classifyTreeEntry(entry: Record<string, unknown>, label?: string): {
  visibleByDefault: boolean;
  kind: TreeRowKind;
  roleLabel: string;
  summary: string;
  fullText: string;
  isUserMessage: boolean;
} {
  const type = typeof entry.type === "string" ? entry.type : "";
  if (type === "message") {
    const msg = entry.message && typeof entry.message === "object"
      ? (entry.message as Record<string, unknown>)
      : {};
    const role = typeof msg.role === "string" ? msg.role : "";
    if (role === "user") {
      const { text } = extractContentText(msg.content);
      const body = text || "(empty user message)";
      return {
        visibleByDefault: true,
        kind: "user",
        roleLabel: "user",
        summary: truncateText(body.replace(/\s+/g, " "), 240),
        fullText: body,
        isUserMessage: true,
      };
    }
    if (role === "assistant") {
      const { text, toolNames } = extractContentText(msg.content);
      const body = text || (toolNames.length ? `[tools: ${toolNames.join(", ")}]` : "(assistant turn)");
      return {
        visibleByDefault: true,
        kind: "assistant",
        roleLabel: "asst",
        summary: truncateText(body.replace(/\s+/g, " "), 240),
        fullText: body,
        isUserMessage: false,
      };
    }
    if (role === "bashExecution") {
      const cmd = typeof msg.command === "string" ? msg.command.trim() : "";
      const out = typeof msg.output === "string" ? msg.output.trim() : "";
      const body = [cmd ? `$ ${cmd}` : "", out].filter(Boolean).join("\n") || "(bash execution)";
      return {
        visibleByDefault: true,
        kind: "bash",
        roleLabel: "bash",
        summary: truncateText((cmd ? `$ ${cmd}` : "(bash)").replace(/\s+/g, " "), 240),
        fullText: body,
        isUserMessage: false,
      };
    }
    const toolName = typeof msg.toolName === "string" ? msg.toolName : role || "message";
    const { text } = extractContentText(msg.content);
    return {
      visibleByDefault: Boolean(label),
      kind: "other",
      roleLabel: toolName,
      summary: truncateText((text || toolName).replace(/\s+/g, " "), 200),
      fullText: text || JSON.stringify(entry, null, 2),
      isUserMessage: false,
    };
  }
  if (type === "branch_summary") {
    const body = typeof entry.summary === "string" && entry.summary.trim() ? entry.summary.trim() : "(branch summary)";
    return {
      visibleByDefault: true,
      kind: "summary",
      roleLabel: "summary",
      summary: truncateText(body.replace(/\s+/g, " "), 240),
      fullText: body,
      isUserMessage: false,
    };
  }
  if (type === "compaction") {
    const body = typeof entry.summary === "string" && entry.summary.trim() ? entry.summary.trim() : "(compacted context)";
    return {
      visibleByDefault: true,
      kind: "compact",
      roleLabel: "compact",
      summary: truncateText(body.replace(/\s+/g, " "), 240),
      fullText: body,
      isUserMessage: false,
    };
  }
  if (type === "reset_boundary") {
    return {
      visibleByDefault: true,
      kind: "clear",
      roleLabel: "clear",
      summary: "Context cleared (/clear)",
      fullText: "Context reset boundary (/clear)",
      isUserMessage: false,
    };
  }
  const labelText = type === "custom" && typeof entry.customType === "string" ? entry.customType : type || "entry";
  return {
    visibleByDefault: Boolean(label),
    kind: "other",
    roleLabel: labelText,
    summary: truncateText(labelText, 200),
    fullText: JSON.stringify(entry, null, 2),
    isUserMessage: false,
  };
}

/**
 * Flattens a session tree into display rows with box-drawing branch connectors.
 * Internal bookkeeping nodes (e.g. `session_exit`, `model_change`) are collapsed
 * unless `all` is true or the node carries a user label; if `leafId` points to a
 * collapsed bookkeeping node, the active leaf marker resolves to its nearest
 * visible ancestor.
 */
export function flattenSessionTree(
  roots: SessionTreeNode[],
  leafId: string | null,
  opts: { all?: boolean } = {},
): FlatTreeRow[] {
  const showAll = Boolean(opts.all);
  const parentById = new Map<string, string | null>();
  const visibleById = new Set<string>();

  function indexNodes(nodes: SessionTreeNode[], parentId: string | null): void {
    for (const node of nodes) {
      const id = String(node.entry.id);
      parentById.set(id, parentId);
      const info = classifyTreeEntry(node.entry, node.label);
      if (showAll || info.visibleByDefault) visibleById.add(id);
      indexNodes(node.children, id);
    }
  }
  indexNodes(roots, null);

  // Resolve effective active leaf & full ancestor path
  const activePath = new Set<string>();
  let effectiveLeafId: string | null = null;
  let cursor = leafId;
  const guard = new Set<string>();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    activePath.add(cursor);
    if (!effectiveLeafId && visibleById.has(cursor)) effectiveLeafId = cursor;
    cursor = parentById.get(cursor) ?? null;
  }

  // Build collapsed visible tree so connectors accurately reflect visible siblings
  interface VisibleNode {
    node: SessionTreeNode;
    info: ReturnType<typeof classifyTreeEntry>;
    children: VisibleNode[];
  }
  function collectVisible(nodes: SessionTreeNode[]): VisibleNode[] {
    const out: VisibleNode[] = [];
    for (const node of nodes) {
      const info = classifyTreeEntry(node.entry, node.label);
      const visChildren = collectVisible(node.children);
      if (showAll || info.visibleByDefault) {
        out.push({ node, info, children: visChildren });
      } else {
        out.push(...visChildren);
      }
    }
    return out;
  }

  const visibleRoots = collectVisible(roots);
  const rows: FlatTreeRow[] = [];

  function walk(nodes: VisibleNode[], ancestorPipes: boolean[], hasMultipleRoots: boolean): void {
    for (let i = 0; i < nodes.length; i++) {
      const item = nodes[i]!;
      const isLast = i === nodes.length - 1;
      const id = String(item.node.entry.id);
      const parentId = typeof item.node.entry.parentId === "string" ? item.node.entry.parentId : null;
      const depth = ancestorPipes.length;
      let treePrefix = "";
      if (depth > 0) {
        treePrefix = ancestorPipes.slice(0, -1).map((hasMore) => (hasMore ? "│ " : "  ")).join("");
        treePrefix += isLast ? "└─" : "├─";
      } else if (hasMultipleRoots) {
        treePrefix = isLast ? "└─" : "├─";
      }
      const ts = typeof item.node.entry.timestamp === "string" ? item.node.entry.timestamp : undefined;
      rows.push({
        id,
        parentId,
        kind: item.info.kind,
        roleLabel: item.info.roleLabel,
        summary: item.info.summary,
        fullText: item.info.fullText,
        timestamp: ts,
        label: item.node.label,
        isActive: id === effectiveLeafId,
        onActivePath: activePath.has(id),
        treePrefix,
        depth,
        isUserMessage: item.info.isUserMessage,
      });
      // Indent only when branching (2+ children) or already branched, keeping linear threads compact
      const nextPipes =
        item.children.length > 1 || (depth === 0 && hasMultipleRoots)
          ? [...ancestorPipes, !isLast]
          : ancestorPipes;
      walk(item.children, nextPipes, false);
    }
  }

  walk(visibleRoots, [], visibleRoots.length > 1);
  return rows;
}

export function formatTreeRow(row: FlatTreeRow, useColor = true): string {
  const marker = row.isActive
    ? (useColor ? `${GREEN}●${RESET}` : "*")
    : row.onActivePath
      ? (useColor ? `${DIM}·${RESET}` : " ")
      : " ";
  const prefix = row.treePrefix ? (useColor ? `${DIM}${row.treePrefix}${RESET} ` : `${row.treePrefix} `) : "";
  const roleColor =
    row.kind === "user"
      ? CYAN
      : row.kind === "assistant"
        ? GREEN
        : row.kind === "summary" || row.kind === "compact"
          ? YELLOW
          : DIM;
  const tag = useColor ? `${roleColor}[${row.roleLabel}]${RESET}` : `[${row.roleLabel}]`;
  const labelBadge = row.label
    ? (useColor ? ` ${YELLOW}#${row.label}${RESET}` : ` #${row.label}`)
    : "";
  const plainPrefixLen =
    2 +
    (row.treePrefix ? row.treePrefix.length + 1 : 0) +
    row.roleLabel.length +
    2 +
    (row.label ? row.label.length + 2 : 0) +
    1;
  const summaryCap = Math.max(52, getFzfPaneWidth(52) - plainPrefixLen);
  const clipped = truncateText(row.summary, summaryCap);
  const summary = row.isActive && useColor ? `${BOLD}${clipped}${RESET}` : clipped;
  return `${marker} ${prefix}${tag}${labelBadge} ${summary}`;
}

export function formatTreePreview(row: FlatTreeRow, useColor = true, width = getPreviewWidth()): string {
  const lines: string[] = [];
  const title = `${row.roleLabel.toUpperCase()}  ${row.id.slice(0, 8)}`;
  lines.push(useColor ? `${BOLD}${CYAN}${title}${RESET}` : title);
  const meta: string[] = [];
  if (row.isActive) meta.push(useColor ? `${GREEN}● active leaf${RESET}` : "active leaf");
  else if (row.onActivePath) meta.push("on active branch");
  else meta.push("sibling branch");
  if (row.label) meta.push(useColor ? `${YELLOW}#${row.label}${RESET}` : `#${row.label}`);
  if (row.timestamp) meta.push(formatRelativeTime(row.timestamp));
  if (meta.length) lines.push(useColor ? `${DIM}${meta.join("  ·  ")}${RESET}` : meta.join("  ·  "));
  lines.push("");
  if (useColor) {
    const md = new StreamingMarkdownRenderer({ isTTY: true, width });
    lines.push((md.push(row.fullText + "\n") + md.flush()).trimEnd());
  } else {
    for (const rawLine of row.fullText.split("\n")) {
      lines.push(...wrapAnsiLine(rawLine, width));
    }
  }
  return `${lines.join("\n")}\n`;
}

export function normalizeBranchMessages(data: unknown, treeRows?: FlatTreeRow[]): BranchMessageItem[] {
  if (!data || typeof data !== "object") return [];
  const raw = (data as Record<string, unknown>).messages;
  if (!Array.isArray(raw)) return [];
  const rowById = new Map<string, FlatTreeRow>();
  const firstReplyByParent = new Map<string, FlatTreeRow>();
  for (const row of treeRows ?? []) {
    rowById.set(row.id, row);
    if (row.parentId && row.kind === "assistant" && !firstReplyByParent.has(row.parentId)) {
      firstReplyByParent.set(row.parentId, row);
    }
  }
  const items: BranchMessageItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const entryId = typeof rec.entryId === "string" ? rec.entryId : "";
    const text = typeof rec.text === "string" ? rec.text : "";
    if (!entryId) continue;
    const node = rowById.get(entryId);
    const reply = firstReplyByParent.get(entryId);
    items.push({
      entryId,
      text,
      index: items.length + 1,
      timestamp: node?.timestamp,
      replyPreview: reply?.fullText,
    });
  }
  return items;
}

export function formatBranchMessageRow(item: BranchMessageItem, useColor = true): string {
  const idx = `#${item.index}`.padEnd(3);
  const id = item.entryId.slice(0, 8);
  const age = item.timestamp ? formatRelativeTime(item.timestamp).padStart(7) : "";
  const summary = truncateText(
    item.text.replace(/\s+/g, " ").trim() || "(empty)",
    Math.max(74, getFzfPaneWidth(52) - 22),
  );
  if (!useColor) return `${idx} ${id}${age ? ` ${age}` : ""}  ${summary}`;
  return `${CYAN}${idx}${RESET} ${DIM}${id}${age ? ` ${age}` : ""}${RESET}  ${summary}`;
}

export function formatBranchMessagePreview(
  item: BranchMessageItem,
  useColor = true,
  width = getPreviewWidth(),
): string {
  const lines: string[] = [];
  const head = `Message #${item.index} (${item.entryId.slice(0, 8)})`;
  lines.push(useColor ? `${BOLD}${CYAN}${head}${RESET}` : head);
  if (item.timestamp) {
    const rel = formatRelativeTime(item.timestamp);
    lines.push(useColor ? `${DIM}${rel}${RESET}` : rel);
  }
  lines.push("", useColor ? `${BOLD}User prompt:${RESET}` : "User prompt:");
  const promptText = item.text || "(empty)";
  if (useColor) {
    const mdPrompt = new StreamingMarkdownRenderer({ isTTY: true, width, osc8: false });
    lines.push((mdPrompt.push(promptText + "\n") + mdPrompt.flush()).trimEnd());
  } else {
    for (const rawLine of promptText.split("\n")) {
      lines.push(...wrapAnsiLine(rawLine, width));
    }
  }
  if (item.replyPreview) {
    lines.push("", useColor ? `${DIM}Following assistant reply:${RESET}` : "Following assistant reply:");
    if (useColor) {
      const md = new StreamingMarkdownRenderer({ isTTY: true, width });
      lines.push((md.push(item.replyPreview + "\n") + md.flush()).trimEnd());
    } else {
      for (const rawLine of item.replyPreview.split("\n")) {
        lines.push(...wrapAnsiLine(rawLine, width));
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

export interface ActiveBranchUserTurn {
  entryId: string;
  text: string;
  index: number;
}

export function getActiveBranchUserTurns(rawTreeData: unknown): ActiveBranchUserTurn[] {
  const { roots, leafId } = normalizeSessionTree(rawTreeData);
  if (!leafId || roots.length === 0) return [];

  const byId = new Map<string, SessionTreeNode>();
  const visit = (nodes: SessionTreeNode[]) => {
    for (const node of nodes) {
      const id = typeof node.entry?.id === "string" ? node.entry.id : "";
      if (id) byId.set(id, node);
      if (Array.isArray(node.children) && node.children.length > 0) {
        visit(node.children);
      }
    }
  };
  visit(roots);

  const activeReversed: SessionTreeNode[] = [];
  let cursor: string | null = leafId;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node = byId.get(cursor);
    if (!node) break;
    activeReversed.push(node);
    cursor = typeof node.entry.parentId === "string" && node.entry.parentId ? node.entry.parentId : null;
  }
  const activePath = activeReversed.reverse();

  // Restrict to turns since the latest /clear (reset_boundary) on the active branch.
  let startIdx = 0;
  for (let i = activePath.length - 1; i >= 0; i--) {
    if (activePath[i]!.entry?.type === "reset_boundary") {
      startIdx = i + 1;
      break;
    }
  }

  const turns: ActiveBranchUserTurn[] = [];
  for (let i = startIdx; i < activePath.length; i++) {
    const entry = activePath[i]!.entry;
    if (!entry || entry.type !== "message") continue;
    const msg = entry.message && typeof entry.message === "object" ? (entry.message as Record<string, unknown>) : null;
    if (!msg || msg.role !== "user") continue;
    const entryId = typeof entry.id === "string" ? entry.id : "";
    if (!entryId) continue;
    const { text } = extractContentText(msg.content);
    turns.push({ entryId, text, index: turns.length + 1 });
  }
  return turns;
}

export interface RedoArgs {
  steps: number;
  noPrefill: boolean;
  error?: string;
}

export function parseRedoArgs(args: string[]): RedoArgs {
  let steps = 1;
  let sawSteps = false;
  let noPrefill = false;
  for (const arg of args) {
    if (arg === "-n" || arg === "--no-prefill") {
      noPrefill = true;
    } else if (arg === "-y" || arg === "--yes") {
      // accepted for scripting symmetry
    } else if (/^\d+$/.test(arg)) {
      const n = Number.parseInt(arg, 10);
      if (!Number.isFinite(n) || n < 1) {
        return { steps: 1, noPrefill, error: `Invalid turn count '${arg}'. Expected a positive integer.` };
      }
      if (sawSteps) {
        return { steps: 1, noPrefill, error: "Expected at most one turn count argument." };
      }
      steps = n;
      sawSteps = true;
    } else {
      return { steps: 1, noPrefill, error: `Unknown argument '${arg}'. Usage: :redo [N] [--no-prefill|-n]` };
    }
  }
  return { steps, noPrefill };
}

// This CLI exits explicitly. Let stdout finish draining before exit, even
// when fzf or another reader takes several reads to consume one long turn.
function writeLogOutput(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, error => error ? reject(error) : resolve());
  });
}

function pickConversationLogWithFzf(
  compactModel: UnifiedTreeModel,
  rawModel: UnifiedTreeModel,
  opts: { showAll: boolean; reverse: boolean; initialQuery?: string },
): {
  action: "print" | "copy" | "navigate" | "tree" | "tui" | "cancel";
  entry?: ConversationLogEntry;
  showAll: boolean;
  reverse: boolean;
} {
  const tmpDir = mkdtempSync(join(tmpdir(), "omp-zsh-log-"));
  const stateFile = join(tmpDir, "log-state.json");
  try {
    const activeModel = opts.showAll ? rawModel : compactModel;
    const initialEntries = buildConversationLog(activeModel, { reverse: opts.reverse });
    const initialState: ConversationLogPickerState = {
      showAll: opts.showAll,
      reverse: opts.reverse,
      compactModel,
      rawModel,
      entries: initialEntries,
    };
    writeFileSync(stateFile, JSON.stringify(initialState), "utf8");

    const visibleEntries = filterConversationLogEntries(initialEntries, opts.initialQuery);
    const lines = formatConversationLogFzfLines(visibleEntries, true);
    const selfScript = resolve(import.meta.dir, "rpc-cmd.ts");
    const quotedSelf = shellQuoteDouble(selfScript);
    const quotedState = shellQuoteDouble(stateFile);
    const previewCmd = `bun ${quotedSelf} log-preview ${quotedState} {1}`;
    const renderCmd = `bun ${quotedSelf} log-render -- ${quotedState}`;
    const toggleAllCmd = `bun ${quotedSelf} log-toggle-all ${quotedState}`;
    const toggleOrderCmd = `bun ${quotedSelf} log-toggle-order ${quotedState}`;
    const promptCmd = `bun ${quotedSelf} log-prompt -- ${quotedState}`;
    const headerCmd = `bun ${quotedSelf} log-header -- ${quotedState}`;

    const fzfArgs = [
      "--ansi",
      "--disabled",
      "--no-sort",
      "--layout=reverse",
      "--height=85%",
      "--border=rounded",
      "--delimiter=\t",
      "--with-nth=2",
      `--prompt=${formatConversationLogPrompt(opts.showAll, opts.reverse, visibleEntries.length)}`,
      `--header=${formatConversationLogHeader(visibleEntries.length, { showAll: opts.showAll, reverse: opts.reverse })}`,
      "--expect=ctrl-y,ctrl-n,ctrl-t,ctrl-o",
      "--bind=ctrl-b:preview-page-up,ctrl-f:preview-page-down,ctrl-home:preview-top,ctrl-end:preview-bottom",
      `--bind=change:reload(${renderCmd} {q})+transform-prompt(${promptCmd} {q})+transform-header(${headerCmd} {q})`,
      `--bind=ctrl-a:execute-silent(${toggleAllCmd})+reload(${renderCmd} {q})+transform-prompt(${promptCmd} {q})+transform-header(${headerCmd} {q})`,
      `--bind=ctrl-r:execute-silent(${toggleOrderCmd})+reload(${renderCmd} {q})+transform-prompt(${promptCmd} {q})+transform-header(${headerCmd} {q})`,
      `--preview=${previewCmd}`,
      `--preview-window=${getFzfPreviewWindow(52)}`,
    ];
    if (opts.initialQuery) fzfArgs.push("--query", opts.initialQuery);
    const res = spawnSync("fzf", fzfArgs, {
      input: lines.join("\n"),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "inherit"],
    });

    let latestState: ConversationLogPickerState = initialState;
    try {
      latestState = JSON.parse(readFileSync(stateFile, "utf8")) as ConversationLogPickerState;
    } catch {
      // keep initialState
    }

    if (res.status !== 0 || !res.stdout) {
      return { action: "cancel", showAll: latestState.showAll, reverse: latestState.reverse };
    }
    const outLines = res.stdout.replace(/\r?\n$/, "").split("\n");
    const key = (outLines[0] || "").trim();
    const selectedLine = outLines[1] || "";
    if (key === "ctrl-t") {
      return { action: "tree", showAll: latestState.showAll, reverse: latestState.reverse };
    }
    if (key === "ctrl-o") {
      return { action: "tui", showAll: latestState.showAll, reverse: latestState.reverse };
    }
    const selectedKey = selectedLine.split("\t")[0];
    const entry = latestState.entries.find((e) => e.key === selectedKey);
    if (!entry) {
      return { action: "cancel", showAll: latestState.showAll, reverse: latestState.reverse };
    }
    if (key === "ctrl-y") {
      return { action: "copy", entry, showAll: latestState.showAll, reverse: latestState.reverse };
    }
    if (key === "ctrl-n") {
      return { action: "navigate", entry, showAll: latestState.showAll, reverse: latestState.reverse };
    }
    return { action: "print", entry, showAll: latestState.showAll, reverse: latestState.reverse };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function pickUnifiedTreeWithFzf(
  model: UnifiedTreeModel,
  opts: { mode: TreeViewMode; expandedRuns: string[]; initialQuery?: string },
): {
  action: "select" | "summarize" | "fork" | "label" | "tui" | "log" | "cancel";
  row?: GraphRow;
  mode: TreeViewMode;
  expandedRuns: string[];
} {
  const tmpDir = mkdtempSync(join(tmpdir(), "omp-zsh-tree-"));
  const stateFile = join(tmpDir, "tree-state.json");
  try {
    const sessionCount = model.sessionOrder.length;
    const multiSession = opts.mode !== "current-full" && sessionCount > 1;
    const initialRows = renderUnifiedTreeRows(model, {
      mode: opts.mode,
      expandedRuns: opts.expandedRuns,
    });
    const initialState: TreePickerState = {
      mode: opts.mode,
      expandedRuns: [...opts.expandedRuns],
      model,
      rows: initialRows,
    };
    writeFileSync(stateFile, JSON.stringify(initialState), "utf8");

    const lines = formatGraphFzfLines(initialRows, multiSession, true);
    const selfScript = resolve(import.meta.dir, "rpc-cmd.ts");
    const quotedSelf = shellQuoteDouble(selfScript);
    const quotedState = shellQuoteDouble(stateFile);
    const previewCmd = `bun ${quotedSelf} tree-preview ${quotedState} {1}`;
    const cycleCmd = `bun ${quotedSelf} tree-cycle-mode ${quotedState}`;
    const renderCmd = `bun ${quotedSelf} tree-render ${quotedState}`;
    const promptCmd = `bun ${quotedSelf} tree-prompt ${quotedState}`;
    const toggleRunCmd = `bun ${quotedSelf} tree-toggle-run ${quotedState} {1}`;

    const fzfArgs = [
      "--ansi",
      "--no-sort",
      "--layout=reverse",
      "--height=85%",
      "--border=rounded",
      "--delimiter=\t",
      "--with-nth=2",
      `--prompt=${formatTreePrompt(opts.mode, sessionCount, model.showAll)}`,
      `--header=${formatTreeHeader(sessionCount, { showAll: model.showAll })}`,
      "--expect=ctrl-b,ctrl-f,ctrl-l,ctrl-o,ctrl-t",
      `--bind=ctrl-g:execute-silent(${cycleCmd})+reload(${renderCmd})+transform-prompt(${promptCmd})`,
      `--bind=tab:execute-silent(${toggleRunCmd})+reload(${renderCmd})`,
      `--preview=${previewCmd}`,
      `--preview-window=${getFzfPreviewWindow(52)}`,
    ];
    if (opts.initialQuery) fzfArgs.push("--query", opts.initialQuery);
    const res = spawnSync("fzf", fzfArgs, {
      input: lines.join("\n"),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "inherit"],
    });

    // Re-read stateFile so in-place Ctrl-G mode changes and Tab run toggles are reflected
    let latestState: TreePickerState = initialState;
    try {
      latestState = JSON.parse(readFileSync(stateFile, "utf8")) as TreePickerState;
    } catch {
      // keep initialState
    }

    if (res.status !== 0 || !res.stdout) {
      return { action: "cancel", mode: latestState.mode, expandedRuns: latestState.expandedRuns };
    }
    const outLines = res.stdout.replace(/\r?\n$/, "").split("\n");
    const key = (outLines[0] || "").trim();
    const selectedLine = outLines[1] || "";
    if (key === "ctrl-o") {
      return { action: "tui", mode: latestState.mode, expandedRuns: latestState.expandedRuns };
    }
    if (key === "ctrl-t") {
      return { action: "log", mode: latestState.mode, expandedRuns: latestState.expandedRuns };
    }
    const selectedKey = selectedLine.split("\t")[0];
    const row = latestState.rows.find((r) => r.key === selectedKey);
    if (!row) {
      return { action: "cancel", mode: latestState.mode, expandedRuns: latestState.expandedRuns };
    }
    if (key === "ctrl-b") {
      return { action: "summarize", row, mode: latestState.mode, expandedRuns: latestState.expandedRuns };
    }
    if (key === "ctrl-f") {
      return { action: "fork", row, mode: latestState.mode, expandedRuns: latestState.expandedRuns };
    }
    if (key === "ctrl-l") {
      return { action: "label", row, mode: latestState.mode, expandedRuns: latestState.expandedRuns };
    }
    return { action: "select", row, mode: latestState.mode, expandedRuns: latestState.expandedRuns };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function pickBranchMessageWithFzf(
  items: BranchMessageItem[],
  initialQuery?: string,
): { action: "fork" | "inplace" | "tree" | "cancel"; item?: BranchMessageItem } {
  const tmpDir = mkdtempSync(join(tmpdir(), "omp-zsh-branch-"));
  const dataFile = join(tmpDir, "branch.json");
  try {
    writeFileSync(dataFile, JSON.stringify(items), "utf8");
    const lines = items.map((item) => `${item.entryId}\t${formatBranchMessageRow(item, true)}`);
    const selfScript = resolve(import.meta.dir, "rpc-cmd.ts");
    const previewCmd = `bun ${shellQuoteDouble(selfScript)} branch-preview ${shellQuoteDouble(dataFile)} {1}`;
    const fzfArgs = [
      "--ansi",
      "--no-sort",
      "--layout=reverse",
      "--height=75%",
      "--border=rounded",
      "--delimiter=\t",
      "--with-nth=2",
      "--prompt=rewind> ",
      `--header=${formatFzfHeader(
        null,
        [
          ["Enter", "rewind new"],
          ["^I", "in-place"],
          ["^O", ":tree"],
          ["Esc", "cancel"],
        ],
        { maxWidth: getFzfPaneWidth(52) },
      )}`,
      "--expect=ctrl-i,ctrl-o",
      `--preview=${previewCmd}`,
      `--preview-window=${getFzfPreviewWindow(52)}`,
    ];
    if (initialQuery) fzfArgs.push("--query", initialQuery);
    const res = spawnSync("fzf", fzfArgs, {
      input: lines.join("\n"),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "inherit"],
    });
    if (res.status !== 0 || !res.stdout) return { action: "cancel" };
    const outLines = res.stdout.replace(/\r?\n$/, "").split("\n");
    const key = (outLines[0] || "").trim();
    const selectedLine = outLines[1] || "";
    if (key === "ctrl-o") return { action: "tree" };
    const selectedId = selectedLine.split("\t")[0];
    const item = items.find((m) => m.entryId === selectedId);
    if (!item) return { action: "cancel" };
    if (key === "ctrl-i") return { action: "inplace", item };
    return { action: "fork", item };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function editTodos(phases: TodoPhaseItem[], importFile: (file: string) => Promise<number>): Promise<number> {
  const tmpDir = mkdtempSync(join(tmpdir(), "omp-zsh-todo-"));
  const file = join(tmpDir, "todos.md");
  try {
    const before = serializeTodosMarkdown(phases);
    writeFileSync(file, before, "utf8");
    const editor = process.env.VISUAL || process.env.EDITOR || "vi";
    const tty = openSync("/dev/tty", "r+");
    try {
      const result = spawnSync("sh", ["-c", `${editor} "$1"`, "omp-zsh-todo", file], {
        stdio: [tty, tty, tty],
      });
      if (result.error) throw result.error;
      if (result.status !== 0) return result.status ?? 1;
    } finally {
      closeSync(tty);
    }
    const after = readFileSync(file, "utf8");
    if (after === before) return 0;
    // OMP reads [-] as abandoned. Translate the board's active marker on import.
    const markdown = after.replace(/^(\s*[-*+]\s*\\?\[)-(\\?\])/gm, "$1/$2");
    if (markdown !== after) writeFileSync(file, markdown, "utf8");
    return await importFile(file);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function pickBtwWithFzf(
  records: BtwHistoryRecord[],
  activeId?: string,
): { action: "select" | "followup" | "clear" | "cancel"; record?: BtwHistoryRecord } {
  const tmpDir = mkdtempSync(join(tmpdir(), "omp-zsh-btw-"));
  const dataFile = join(tmpDir, "records.json");
  try {
    writeFileSync(dataFile, JSON.stringify(records), "utf8");
    const lines = records.map((rec, i) => `${rec.id}\t${formatBtwRow(rec, i, activeId, true)}`);
    const selfScript = resolve(import.meta.dir, "rpc-cmd.ts");
    const previewCmd = `bun ${shellQuoteDouble(selfScript)} btw-preview ${shellQuoteDouble(dataFile)} {1}`;

    const fzf = spawnSync(
      "fzf",
      [
        "--ansi",
        "--layout=reverse",
        "--height=75%",
        "--border",
        "--delimiter=\t",
        "--with-nth=2",
        "--prompt=btw> ",
        `--header=${formatFzfHeader(
          null,
          [
            ["Enter", "view"],
            ["^F", "follow up"],
            ["^N", "clear"],
          ],
          { maxWidth: getFzfPaneWidth(55) },
        )}`,
        "--expect=ctrl-f,ctrl-n",
        `--preview=${previewCmd}`,
        `--preview-window=${getFzfPreviewWindow(55)}`,
      ],
      {
        input: `${lines.join("\n")}\n`,
        stdio: ["pipe", "pipe", "inherit"],
        encoding: "utf8",
      },
    );

    if (fzf.status !== 0 && fzf.status !== 1) {
      return { action: "cancel" };
    }
    const outLines = (fzf.stdout || "").split("\n");
    const key = (outLines[0] || "").trim();
    const pickedLine = (outLines[1] || "").trim();

    if (key === "ctrl-n") {
      return { action: "clear" };
    }
    if (!pickedLine) {
      return { action: "cancel" };
    }
    const pickedId = pickedLine.split("\t")[0];
    const rec = records.find((r) => r.id === pickedId);
    if (!rec) return { action: "cancel" };
    return { action: key === "ctrl-f" ? "followup" : "select", record: rec };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function normalizeBtwRecords(data: unknown): BtwHistoryRecord[] {
  if (Array.isArray(data)) return data as BtwHistoryRecord[];
  if (data && typeof data === "object" && "records" in data && Array.isArray(data.records)) {
    return data.records as BtwHistoryRecord[];
  }
  return [];
}

/**
 * Formats active tool names from `get_state` into a terminal list for `:tools`
 * when `/tools` slash prompt produces no output.
 */
export function formatToolsList(tools: string[], useColor = true): string {
  const cleaned = Array.from(new Set(tools.map((t) => t.trim()).filter(Boolean)));
  if (cleaned.length === 0) {
    return `${useColor ? DIM : ""}No active tools.${useColor ? RESET : ""}\n`;
  }
  const header = useColor
    ? `${BOLD}${CYAN}Active Tools${RESET} ${DIM}(${cleaned.length})${RESET}`
    : `Active Tools (${cleaned.length})`;
  const rows = cleaned.map((tool) =>
    useColor ? `  ${GREEN}•${RESET} ${tool}` : `  - ${tool}`,
  );
  return [header, ...rows].join("\n") + "\n";
}

export interface ToolParamInfo {
  name: string;
  type: string;
  required: boolean;
  description?: string;
  enumValues?: string[];
}

export type ToolStatus = "active" | "command" | "inactive";

export interface ToolDetailInfo {
  name: string;
  status: ToolStatus;
  summary: string;
  description: string;
  parameters: ToolParamInfo[];
  examples?: string[];
}

export interface ParsedToolsSlashOutput {
  active: string[];
  inactive: string[];
  commands: string[];
}

/**
 * Parses `/tools` RPC command_output (`* active`, `- inactive`, `~ mounted-command`).
 */
export function parseToolsCommandOutput(text: string): ParsedToolsSlashOutput {
  const active: string[] = [];
  const inactive: string[] = [];
  const commands: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^([*\-~])\s+(.+)$/.exec(line);
    if (!m) continue;
    const marker = m[1];
    const name = m[2].trim();
    if (!name) continue;
    if (marker === "*") active.push(name);
    else if (marker === "-") inactive.push(name);
    else if (marker === "~") commands.push(name);
  }
  return { active, inactive, commands };
}

/**
 * Extracts mounted CLI tool-command summaries (`- \`ast_edit\` — ...`) from
 * `get_state.systemPrompt` sections so `~` mounted commands display TUI-parity summaries.
 */
export function parseMountedCommandDocs(systemPrompt: unknown): Map<string, string> {
  const docs = new Map<string, string>();
  const sections = Array.isArray(systemPrompt)
    ? systemPrompt.filter((s): s is string => typeof s === "string")
    : typeof systemPrompt === "string"
      ? [systemPrompt]
      : [];

  for (const section of sections) {
    let inToolCommands = false;
    for (const rawLine of section.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (/^#\s+Tool Commands\b/i.test(line)) {
        inToolCommands = true;
        continue;
      }
      if (inToolCommands && /^#\s+/.test(line) && !/^##/.test(line)) {
        inToolCommands = false;
        continue;
      }
      if (!inToolCommands) continue;
      const m = /^[-*]\s+`([A-Za-z0-9_.-]+)`\s+[—–-]\s+(.+)$/.exec(line);
      if (m) {
        const name = m[1].trim();
        const summary = m[2].trim();
        if (name && summary && !docs.has(name)) {
          docs.set(name, summary);
        }
      }
    }
  }
  return docs;
}

function describeSchemaType(schema: Record<string, unknown>): { type: string; enumValues?: string[] } {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const vals = schema.enum.map((v) => String(v));
    return { type: "enum", enumValues: vals };
  }
  if (typeof schema.type === "string") {
    if (schema.type === "array" && schema.items && typeof schema.items === "object") {
      const inner = describeSchemaType(schema.items as Record<string, unknown>);
      return { type: `${inner.type}[]` };
    }
    return { type: schema.type };
  }
  if (Array.isArray(schema.type)) {
    return { type: schema.type.map((t) => String(t)).join(" | ") };
  }
  const union = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : null;
  if (union && union.length > 0) {
    const parts = union
      .map((branch) => {
        if (!branch || typeof branch !== "object") return "";
        const b = branch as Record<string, unknown>;
        if (typeof b.const === "string") return JSON.stringify(b.const);
        if (typeof b.type === "string") return b.type;
        return "";
      })
      .filter(Boolean);
    if (parts.length > 0) {
      return { type: Array.from(new Set(parts)).join(" | ") };
    }
  }
  return { type: "any" };
}

export function extractToolParameters(schema: unknown): ToolParamInfo[] {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return [];
  const obj = schema as Record<string, unknown>;
  const props = obj.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return [];
  const reqSet = new Set<string>(
    Array.isArray(obj.required)
      ? obj.required.filter((r): r is string => typeof r === "string")
      : [],
  );
  const result: ToolParamInfo[] = [];
  for (const [name, rawDef] of Object.entries(props as Record<string, unknown>)) {
    if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) {
      result.push({ name, type: "any", required: reqSet.has(name) });
      continue;
    }
    const def = rawDef as Record<string, unknown>;
    const { type, enumValues } = describeSchemaType(def);
    const description =
      typeof def.description === "string" && def.description.trim()
        ? def.description.replace(/\s+/g, " ").trim()
        : undefined;
    const info: ToolParamInfo = { name, type, required: reqSet.has(name) };
    if (description) info.description = description;
    if (enumValues && enumValues.length > 0) info.enumValues = enumValues;
    result.push(info);
  }
  return result;
}

export function summarizeToolDescription(description: string, maxLen = 78): string {
  if (!description) return "";
  for (const rawLine of description.split(/\r?\n/)) {
    const cleaned = rawLine
      .replace(/^#+\s*/, "")
      .replace(/^[-*]\s+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned || /^<\/?[a-z][^>]*>$/i.test(cleaned)) continue;
    return truncateText(cleaned, maxLen);
  }
  return "";
}

/**
 * Combines `get_state` (`dumpTools`, `systemPrompt`, `toolNames`/`activeTools`)
 * with `/tools` slash output (`*`/`-`/`~`) into a rich, deduplicated tool list
 * matching `omp` TUI `/tools` plus parameter metadata and inactive status.
 */
export function mergeToolDetails(
  stateData: Record<string, unknown>,
  slashOutput = "",
): ToolDetailInfo[] {
  const dumpMap = new Map<
    string,
    { description: string; parameters: ToolParamInfo[]; examples?: string[] }
  >();
  const dumpOrder: string[] = [];

  if (Array.isArray(stateData.dumpTools)) {
    for (const raw of stateData.dumpTools) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const obj = raw as Record<string, unknown>;
      const name = typeof obj.name === "string" ? obj.name.trim() : "";
      if (!name) continue;
      const description = typeof obj.description === "string" ? obj.description.trim() : "";
      const parameters = extractToolParameters(obj.parameters);
      const examples = Array.isArray(obj.examples)
        ? obj.examples
            .map((e) => (typeof e === "string" ? e.trim() : JSON.stringify(e)))
            .filter(Boolean)
        : undefined;
      if (!dumpMap.has(name)) dumpOrder.push(name);
      dumpMap.set(name, {
        description,
        parameters,
        examples: examples && examples.length > 0 ? examples : undefined,
      });
    }
  }

  const extractFallbackNames = (val: unknown): string[] => {
    if (!Array.isArray(val)) return [];
    return val
      .map((t) => {
        if (typeof t === "string") return t.trim();
        if (t && typeof t === "object" && typeof (t as Record<string, unknown>).name === "string") {
          return ((t as Record<string, unknown>).name as string).trim();
        }
        return "";
      })
      .filter(Boolean);
  };

  const parsed = parseToolsCommandOutput(slashOutput);
  const commandDocs = parseMountedCommandDocs(stateData.systemPrompt);

  const activeNames =
    dumpOrder.length > 0
      ? dumpOrder
      : parsed.active.length > 0
        ? parsed.active
        : extractFallbackNames(stateData.toolNames).length > 0
          ? extractFallbackNames(stateData.toolNames)
          : extractFallbackNames(stateData.activeTools);

  const seen = new Set<string>();
  const activeTools: ToolDetailInfo[] = [];
  const commandTools: ToolDetailInfo[] = [];
  const inactiveTools: ToolDetailInfo[] = [];

  const addActive = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    const meta = dumpMap.get(name);
    const description = meta?.description || "";
    const summary = summarizeToolDescription(description) || "Active tool";
    activeTools.push({
      name,
      status: "active",
      summary,
      description,
      parameters: meta?.parameters || [],
      examples: meta?.examples,
    });
  };

  for (const name of activeNames) addActive(name);
  for (const name of parsed.active) addActive(name);

  for (const name of parsed.commands) {
    if (seen.has(name)) continue;
    seen.add(name);
    const docSummary = commandDocs.get(name);
    const summary = docSummary
      ? truncateText(docSummary, 78)
      : `Mounted CLI tool command (run '${name} --help' via bash)`;
    const description = docSummary
      ? `${docSummary}\n\nMounted as a CLI tool command inside \`bash\`. Run \`${name} --help\` for usage.`
      : `Mounted as a CLI tool command inside \`bash\`. Run \`${name} --help\` for usage.`;
    commandTools.push({
      name,
      status: "command",
      summary,
      description,
      parameters: [],
    });
  }

  for (const name of parsed.inactive) {
    if (seen.has(name)) continue;
    seen.add(name);
    inactiveTools.push({
      name,
      status: "inactive",
      summary: "Registered in omp, not active in this session",
      description: "Registered in omp, currently inactive (not exposed to the model in this session).",
      parameters: [],
    });
  }

  return [...activeTools, ...commandTools, ...inactiveTools];
}

export function formatToolRow(tool: ToolDetailInfo, nameWidth: number, useColor = true): string {
  const padName = tool.name.padEnd(nameWidth);
  if (!useColor) {
    const badge = tool.status === "active" ? "*" : tool.status === "command" ? "~" : "-";
    return `${badge} ${padName}  ${tool.summary}`;
  }
  if (tool.status === "active") {
    return `${GREEN}●${RESET} ${BOLD}${CYAN}${padName}${RESET}  ${DIM}${tool.summary}${RESET}`;
  }
  if (tool.status === "command") {
    return `${CYAN}~${RESET} ${CYAN}${padName}${RESET}  ${DIM}${tool.summary}${RESET}`;
  }
  return `${DIM}○ ${padName}  ${tool.summary}${RESET}`;
}

export function formatToolDetail(tool: ToolDetailInfo, useColor = true): string {
  const lines: string[] = [];
  const statusText =
    tool.status === "active"
      ? useColor
        ? `${GREEN}active${RESET}`
        : "active"
      : tool.status === "command"
        ? useColor
          ? `${CYAN}command (bash)${RESET}`
          : "command (bash)"
        : useColor
          ? `${DIM}inactive${RESET}`
          : "inactive";

  lines.push(
    useColor
      ? `${BOLD}${CYAN}${tool.name}${RESET}  ${DIM}[${RESET}${statusText}${DIM}]${RESET}`
      : `${tool.name} [${statusText}]`,
  );
  lines.push("");

  const desc = tool.description.trim();
  if (desc) {
    if (useColor) {
      const renderer = new StreamingMarkdownRenderer({ isTTY: true });
      const rendered = (renderer.push(`${desc}\n`) + renderer.flush()).trimEnd();
      lines.push(rendered);
    } else {
      lines.push(desc);
    }
    lines.push("");
  }

  if (tool.parameters.length > 0) {
    lines.push(useColor ? `${BOLD}Parameters${RESET}` : "Parameters");
    for (const param of tool.parameters) {
      const reqTag = param.required
        ? useColor
          ? `${YELLOW}required${RESET}`
          : "required"
        : useColor
          ? `${DIM}optional${RESET}`
          : "optional";
      const typeStr =
        param.enumValues && param.enumValues.length > 0
          ? param.enumValues.map((v) => `"${v}"`).join(" | ")
          : param.type;
      const header = useColor
        ? `  ${CYAN}${param.name}${RESET} ${DIM}(${typeStr}, ${RESET}${reqTag}${DIM})${RESET}`
        : `  ${param.name} (${typeStr}, ${reqTag})`;
      lines.push(header);
      if (param.description) {
        lines.push(useColor ? `    ${DIM}${param.description}${RESET}` : `    ${param.description}`);
      }
    }
    lines.push("");
  }

  if (tool.examples && tool.examples.length > 0) {
    lines.push(useColor ? `${BOLD}Examples${RESET}` : "Examples");
    for (const ex of tool.examples) {
      lines.push(`  ${ex}`);
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
}

export function formatToolsTable(tools: ToolDetailInfo[], useColor = true): string {
  if (tools.length === 0) {
    return `${useColor ? DIM : ""}No tools available.${useColor ? RESET : ""}\n`;
  }
  const activeCount = tools.filter((t) => t.status === "active").length;
  const cmdCount = tools.filter((t) => t.status === "command").length;
  const inactiveCount = tools.filter((t) => t.status === "inactive").length;
  const countParts: string[] = [];
  if (activeCount > 0) countParts.push(`${activeCount} active`);
  if (cmdCount > 0) countParts.push(`${cmdCount} commands`);
  if (inactiveCount > 0) countParts.push(`${inactiveCount} inactive`);
  const summaryCounts = countParts.join(" · ");

  const header = useColor
    ? `${BOLD}${CYAN}Available Tools${RESET} ${DIM}(${summaryCounts})${RESET}`
    : `Available Tools (${summaryCounts})`;
  const nameWidth = Math.min(24, Math.max(8, ...tools.map((t) => t.name.length)));
  const rows = tools.map((tool) => `  ${formatToolRow(tool, nameWidth, useColor)}`);
  return [header, ...rows].join("\n") + "\n";
}

function pickToolWithFzf(tools: ToolDetailInfo[], query?: string): ToolDetailInfo | null {
  const tmpDir = mkdtempSync(join(tmpdir(), "omp-zsh-tools-"));
  const dataFile = join(tmpDir, "tools.json");
  try {
    writeFileSync(dataFile, JSON.stringify(tools), "utf8");
    const nameWidth = Math.min(22, Math.max(8, ...tools.map((t) => t.name.length)));
    const lines = tools.map((tool) => `${tool.name}\t${formatToolRow(tool, nameWidth, true)}`);
    const selfScript = resolve(import.meta.dir, "rpc-cmd.ts");
    const previewCmd = `bun ${shellQuoteDouble(selfScript)} tools-preview ${shellQuoteDouble(dataFile)} {1}`;

    const activeCount = tools.filter((t) => t.status === "active").length;
    const cmdCount = tools.filter((t) => t.status === "command").length;
    const inactiveCount = tools.filter((t) => t.status === "inactive").length;
    const parts = [`${activeCount} active`];
    if (cmdCount > 0) parts.push(`${cmdCount} cmd`);
    if (inactiveCount > 0) parts.push(`${inactiveCount} inactive`);

    const fzfArgs = [
      "--ansi",
      "--layout=reverse",
      "--height=75%",
      "--border=rounded",
      "--delimiter=\t",
      "--with-nth=2",
      "--prompt=tools> ",
      `--header=${parts.join(" · ")}  |  Enter: print details  ·  Esc: close`,
      `--preview=${previewCmd}`,
      "--preview-window=right:58%:wrap",
    ];
    if (query) {
      fzfArgs.push(`--query=${query}`);
    }

    const fzf = spawnSync("fzf", fzfArgs, {
      input: `${lines.join("\n")}\n`,
      stdio: ["pipe", "pipe", "inherit"],
      encoding: "utf8",
    });
    if (fzf.status !== 0) return null;
    const pickedLine = (fzf.stdout || "").split("\n")[0]?.trim() || "";
    if (!pickedLine) return null;
    const pickedName = pickedLine.split("\t")[0];
    return tools.find((t) => t.name === pickedName) || null;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export interface LoginProviderInfo {
  id: string;
  name?: string;
  loggedIn: boolean;
  available?: boolean;
  detail?: string;
}
export interface LogoutAccountInfo {
  credentialId: number;
  provider: string;
  label: string;
  detail?: string;
  type?: string;
  active?: boolean;
}

function readNonEmptyString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function extractRawLoginProviderItems(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj.providers)) return obj.providers;
    if (Array.isArray(obj.items)) return obj.items;
  }
  return [];
}

function hasExplicitLoginFlag(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  for (const key of [
    "loggedIn",
    "authenticated",
    "hasCredentials",
    "configured",
    "isLoggedIn",
    "credentialCount",
    "accountCount",
  ]) {
    if (obj[key] !== undefined && obj[key] !== null) return true;
  }
  return false;
}

export function normalizeLoginProviders(data: unknown): LoginProviderInfo[] {
  const items = extractRawLoginProviderItems(data);
  const result: LoginProviderInfo[] = [];

  for (const item of items) {
    if (typeof item === "string") {
      const id = item.trim();
      if (id) result.push({ id, loggedIn: false });
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = readNonEmptyString(obj, ["id", "providerId", "provider"]);
    if (!id) continue;

    const name = readNonEmptyString(obj, ["name", "label", "displayName"]);
    const detail = readNonEmptyString(obj, ["detail", "description", "source"]);

    let loggedIn = false;
    if (typeof obj.loggedIn === "boolean") {
      loggedIn = obj.loggedIn;
    } else if (typeof obj.authenticated === "boolean") {
      loggedIn = obj.authenticated;
    } else if (typeof obj.hasCredentials === "boolean") {
      loggedIn = obj.hasCredentials;
    } else if (typeof obj.configured === "boolean") {
      loggedIn = obj.configured;
    } else if (typeof obj.isLoggedIn === "boolean") {
      loggedIn = obj.isLoggedIn;
    } else if (typeof obj.credentialCount === "number") {
      loggedIn = obj.credentialCount > 0;
    } else if (typeof obj.accountCount === "number") {
      loggedIn = obj.accountCount > 0;
    } else if (typeof obj.status === "string") {
      const st = obj.status.trim().toLowerCase();
      loggedIn =
        st === "authenticated" || st === "logged_in" || st === "logged-in" || st === "active";
    }

    const entry: LoginProviderInfo = { id, loggedIn };
    if (name) entry.name = name;
    if (typeof obj.available === "boolean") entry.available = obj.available;
    if (detail) entry.detail = detail;
    result.push(entry);
  }

  return result;
}

export function normalizeLogoutAccounts(data: unknown): LogoutAccountInfo[] {
  let items: unknown[] = [];
  let fallbackProvider = "";

  if (Array.isArray(data)) {
    items = data;
  } else if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (typeof obj.provider === "string") fallbackProvider = obj.provider.trim();
    else if (typeof obj.providerId === "string") fallbackProvider = obj.providerId.trim();
    if (Array.isArray(obj.accounts)) items = obj.accounts;
    else if (Array.isArray(obj.credentials)) items = obj.credentials;
    else if (Array.isArray(obj.items)) items = obj.items;
  }

  const result: LogoutAccountInfo[] = [];

  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;

    const rawId = obj.credentialId ?? obj.id ?? obj.credId;
    let credentialId: number | undefined;
    if (typeof rawId === "number" && Number.isFinite(rawId)) {
      credentialId = rawId;
    } else if (typeof rawId === "string" && /^-?\d+$/.test(rawId.trim())) {
      credentialId = Number(rawId.trim());
    }
    if (credentialId === undefined) continue;

    const provider = readNonEmptyString(obj, ["provider", "providerId"]) || fallbackProvider;
    const label =
      readNonEmptyString(obj, ["label", "email", "account", "name", "username"]) || "";
    const detail = readNonEmptyString(obj, ["detail", "description", "source", "scope"]);
    const type = readNonEmptyString(obj, ["type", "authType", "kind"]);

    let active: boolean | undefined;
    if (typeof obj.active === "boolean") active = obj.active;
    else if (typeof obj.isActive === "boolean") active = obj.isActive;
    else if (typeof obj.current === "boolean") active = obj.current;

    const entry: LogoutAccountInfo = { credentialId, provider, label };
    if (detail !== undefined) entry.detail = detail;
    if (type !== undefined) entry.type = type;
    if (active !== undefined) entry.active = active;
    result.push(entry);
  }

  return result;
}

export function formatLogoutAccountDisplay(acc: LogoutAccountInfo, useColor = true): string {
  const idTag = `#${acc.credentialId}`;
  const cleanLabel = acc.label.replace(/\s+/g, " ").trim();
  const label = cleanLabel || idTag;
  const showIdSeparately = label !== idTag;
  const parts: string[] = [];

  if (acc.active) {
    parts.push(useColor ? `${GREEN}●${RESET}` : "*");
  }
  parts.push(useColor ? `${BOLD}${label}${RESET}` : label);
  if (showIdSeparately) {
    parts.push(useColor ? `${DIM}(${idTag})${RESET}` : `(${idTag})`);
  }
  if (acc.type) {
    const cleanType = acc.type.replace(/\s+/g, " ").trim();
    if (cleanType) {
      parts.push(useColor ? `${CYAN}[${cleanType}]${RESET}` : `[${cleanType}]`);
    }
  }
  if (acc.detail) {
    const cleanDetail = acc.detail.replace(/\s+/g, " ").trim();
    if (cleanDetail) {
      parts.push(useColor ? `${DIM}— ${cleanDetail}${RESET}` : `— ${cleanDetail}`);
    }
  }
  if (acc.active) {
    parts.push(useColor ? `${GREEN}(active)${RESET}` : "(active)");
  }

  return parts.join(" ");
}

export function sortLoginProviders(providers: LoginProviderInfo[]): LoginProviderInfo[] {
  const rank = (p: LoginProviderInfo): number => {
    if (p.loggedIn) return 0;
    if (p.available === false) return 2;
    return 1;
  };
  return providers
    .map((p, idx) => ({ p, idx }))
    .sort((a, b) => rank(a.p) - rank(b.p) || a.idx - b.idx)
    .map((entry) => entry.p);
}

export function formatLoginProviderRow(
  prov: LoginProviderInfo,
  idWidth: number,
  useColor = true,
): string {
  const padId = prov.id.padEnd(idWidth);
  const cleanName = prov.name ? prov.name.replace(/\s+/g, " ").trim() : "";
  const namePart = cleanName && cleanName !== prov.id ? cleanName : "";
  const statusTag = prov.loggedIn
    ? useColor
      ? `${GREEN}[logged in]${RESET}`
      : "[logged in]"
    : prov.available === false
      ? useColor
        ? `${RED}[unavailable]${RESET}`
        : "[unavailable]"
      : "";

  if (!useColor) {
    const badge = prov.loggedIn ? "*" : prov.available === false ? "x" : "-";
    return [badge, padId, namePart, statusTag].filter(Boolean).join("  ");
  }
  const badge = prov.loggedIn
    ? `${GREEN}●${RESET}`
    : prov.available === false
      ? `${RED}✕${RESET}`
      : `${DIM}○${RESET}`;
  const idStyled = prov.available === false ? `${DIM}${padId}${RESET}` : `${CYAN}${padId}${RESET}`;
  const nameStyled = namePart
    ? prov.loggedIn
      ? `${BOLD}${namePart}${RESET}`
      : prov.available === false
        ? `${DIM}${namePart}${RESET}`
        : namePart
    : "";
  return `${badge} ${idStyled}  ${nameStyled}${statusTag ? `  ${statusTag}` : ""}`;
}

export function formatLoginProviderPreview(prov: LoginProviderInfo, useColor = true): string {
  const lines: string[] = [];
  const title = prov.name && prov.name !== prov.id ? `${prov.name}` : prov.id;
  lines.push(useColor ? `${BOLD}${CYAN}${title}${RESET}` : title);
  lines.push("");
  lines.push(useColor ? `  ${DIM}provider:${RESET}  ${prov.id}` : `  provider:  ${prov.id}`);
  const statusText = prov.loggedIn
    ? useColor
      ? `${GREEN}● Authenticated${RESET}`
      : "Authenticated"
    : prov.available === false
      ? useColor
        ? `${RED}✕ Unavailable${RESET}`
        : "Unavailable"
      : useColor
        ? `${DIM}○ Not logged in${RESET}`
        : "Not logged in";
  lines.push(useColor ? `  ${DIM}status:${RESET}    ${statusText}` : `  status:    ${statusText}`);
  if (prov.detail) {
    lines.push(useColor ? `  ${DIM}detail:${RESET}    ${prov.detail}` : `  detail:    ${prov.detail}`);
  }
  lines.push("");
  lines.push(
    useColor
      ? `  ${DIM}command:${RESET}   omp login ${prov.id}`
      : `  command:   omp login ${prov.id}`,
  );
  lines.push("");
  if (prov.loggedIn) {
    lines.push(
      useColor
        ? `${DIM}Enter: re-authenticate or add another account\nCtrl-X: log out stored credential${RESET}`
        : "Enter: re-authenticate or add another account\nCtrl-X: log out stored credential",
    );
  } else {
    lines.push(
      useColor
        ? `${DIM}Enter: launch interactive 'omp login ${prov.id}' flow${RESET}`
        : `Enter: launch interactive 'omp login ${prov.id}' flow`,
    );
  }
  return lines.join("\n") + "\n";
}

function pickLoginProviderWithFzf(
  providers: LoginProviderInfo[],
  query?: string,
): { action: "login" | "logout" | "cancel"; provider?: LoginProviderInfo } {
  const tmpDir = mkdtempSync(join(tmpdir(), "omp-zsh-login-"));
  const dataFile = join(tmpDir, "providers.json");
  try {
    writeFileSync(dataFile, JSON.stringify(providers), "utf8");
    const idWidth = Math.min(26, Math.max(10, ...providers.map((p) => p.id.length)));
    const lines = providers.map((prov) => `${prov.id}\t${formatLoginProviderRow(prov, idWidth, true)}`);
    const selfScript = resolve(import.meta.dir, "rpc-cmd.ts");
    const previewCmd = `bun ${shellQuoteDouble(selfScript)} login-preview ${shellQuoteDouble(dataFile)} {1}`;
    const authedCount = providers.filter((p) => p.loggedIn).length;

    const fzfArgs = [
      "--ansi",
      "--layout=reverse",
      "--height=70%",
      "--border=rounded",
      "--delimiter=\t",
      "--with-nth=2",
      "--prompt=login> ",
      `--header=${formatFzfHeader(
        `${providers.length} providers (${authedCount} logged in)`,
        [
          ["Enter", "log in"],
          ["^X", "log out"],
          ["Esc", "cancel"],
        ],
        { maxWidth: getFzfPaneWidth(44) },
      )}`,
      "--expect=ctrl-x",
      `--preview=${previewCmd}`,
      `--preview-window=${getFzfPreviewWindow(44)}`,
    ];
    if (query) {
      fzfArgs.push(`--query=${query}`, "--select-1");
    }

    const fzf = spawnSync("fzf", fzfArgs, {
      input: `${lines.join("\n")}\n`,
      stdio: ["pipe", "pipe", "inherit"],
      encoding: "utf8",
    });
    if (fzf.status !== 0 && fzf.status !== 1) return { action: "cancel" };
    const outLines = (fzf.stdout || "").split("\n");
    const key = (outLines[0] || "").trim();
    const pickedLine = (outLines[1] || "").trim();
    if (!pickedLine) return { action: "cancel" };
    const pickedId = pickedLine.split("\t")[0];
    const provider = providers.find((p) => p.id === pickedId);
    if (!provider) return { action: "cancel" };
    return { action: key === "ctrl-x" ? "logout" : "login", provider };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function pickProviderWithFzf(providers: LoginProviderInfo[]): LoginProviderInfo | null {
  const lines = providers.map((prov) => {
    const cleanName = prov.name ? prov.name.replace(/\s+/g, " ").trim() : "";
    const cleanDetail = prov.detail ? prov.detail.replace(/\s+/g, " ").trim() : "";
    const namePart = cleanName && cleanName !== prov.id ? ` ${DIM}(${cleanName})${RESET}` : "";
    const detailPart = cleanDetail ? ` ${DIM}— ${cleanDetail}${RESET}` : "";
    return `${prov.id}\t${BOLD}${prov.id}${RESET}${namePart}${detailPart}`;
  });
  const fzf = spawnSync(
    "fzf",
    [
      "--ansi",
      "--layout=reverse",
      "--height=40%",
      "--border=rounded",
      "--delimiter=\t",
      "--with-nth=2",
      "--prompt=logout provider> ",
      "--header=Enter: select provider  ·  Esc: cancel",
    ],
    {
      input: `${lines.join("\n")}\n`,
      stdio: ["pipe", "pipe", "inherit"],
      encoding: "utf8",
    },
  );
  if (fzf.status !== 0) return null;
  const pickedLine = (fzf.stdout || "").split("\n")[0]?.trim() || "";
  if (!pickedLine) return null;
  const pickedId = pickedLine.split("\t")[0];
  return providers.find((p) => p.id === pickedId) || null;
}

function pickLogoutAccountWithFzf(
  providerId: string,
  accounts: LogoutAccountInfo[],
): LogoutAccountInfo | null {
  const lines = accounts.map(
    (acc) => `${acc.credentialId}\t${formatLogoutAccountDisplay(acc, true)}`,
  );
  const fzf = spawnSync(
    "fzf",
    [
      "--ansi",
      "--layout=reverse",
      "--height=40%",
      "--border",
      "--delimiter=\t",
      "--with-nth=2",
      `--prompt=logout ${providerId}> `,
      "--header=Enter: log out account  ·  Esc: cancel",
    ],
    {
      input: `${lines.join("\n")}\n`,
      stdio: ["pipe", "pipe", "inherit"],
      encoding: "utf8",
    },
  );
  if (fzf.status !== 0) return null;
  const pickedLine = (fzf.stdout || "").split("\n")[0]?.trim() || "";
  if (!pickedLine) return null;
  const pickedId = Number(pickedLine.split("\t")[0]);
  if (!Number.isFinite(pickedId)) return null;
  return accounts.find((a) => a.credentialId === pickedId) || null;
}

interface RpcResponse {
  id?: string;
  command?: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

interface RpcSessionHandle {
  request(cmd: Record<string, unknown>, timeoutMs?: number): Promise<RpcResponse>;
  waitForEvent(
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  onEvent(listener: (frame: Record<string, unknown>) => void): () => void;
  close(): Promise<void>;
}

interface OpenRpcSessionOptions {
  sessionId?: string;
  noSession?: boolean;
  wordOnly?: boolean;
  model?: string;
  serviceTier?: string;
  localHandoff?: OmpRuntime;
}

export async function saveLocalHandoff(sessionId: string, runtime = captureOmpRuntime()): Promise<string> {
  const rpc = await openRpcSession({ sessionId, localHandoff: runtime });
  try {
    return localHandoffPath(await rpc.request({ type: "handoff", local: true }, parseEnvTimeoutMs("OMP_ZSH_HANDOFF_TIMEOUT")));
  } finally {
    await rpc.close();
  }
}

/** Line-local completion only: never resume or start a conversation. */
export function openWordSession() {
  return openRpcSession({ noSession: true, wordOnly: true });
}

async function openRpcSession(
  opts?: string | OpenRpcSessionOptions,
): Promise<RpcSessionHandle> {
  const options: OpenRpcSessionOptions =
    typeof opts === "string" ? { sessionId: opts } : opts || {};
  const local = options.localHandoff;
  const bin = options.wordOnly ? process.env.OMP_ZSH_OMP_BIN?.trim() || "omp" : "omp";
  const ompCmd = [local ? await requireLocalHandoff(local) : bin, "--mode", "rpc", "--no-ui"];
  if (options.wordOnly) {
    ompCmd.push("--no-title", "--no-tools", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files");
  }
  if (local) ompCmd.push("--no-title", "--no-tools");
  if (options.noSession || !options.sessionId) {
    ompCmd.push("--no-session");
  } else {
    ompCmd.push("--resume", options.sessionId);
  }
  if (options.model) {
    const { model, thinking } = splitModelSpec(options.model);
    if (model) ompCmd.push("--model", model);
    if (thinking) ompCmd.push("--thinking", thinking);
  }
  if (options.serviceTier) {
    ompCmd.push("--service-tier", options.serviceTier);
  }

  const proc = Bun.spawn(ompCmd, {
    cwd: local?.cwd,
    env: local?.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const decoder = new RpcFrameDecoder();
  const pendingReqs = new Map<
    string,
    {
      resolve: (resp: RpcResponse) => void;
      reject: (err: Error) => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  const eventListeners = new Set<(frame: Record<string, unknown>) => void>();
  const readyDeferred = Promise.withResolvers<Record<string, unknown>>();
  let reqSeq = 0;
  let closed = false;

  const stderrChunks: string[] = [];
  const stderrPromise = (async () => {
    const reader = proc.stderr.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      stderrChunks.push(dec.decode(value, { stream: true }));
    }
  })();

  const sendRaw = (frame: Record<string, unknown>) => {
    if (closed) return;
    proc.stdin.write(`${JSON.stringify(frame)}\n`);
  };

  const dispatchFrame = (frame: Record<string, unknown>) => {
    const type = frame.type;
    if (type === "ready") {
      readyDeferred.resolve(frame);
      return;
    }
    if (type === "response" && typeof frame.id === "string") {
      const waiter = pendingReqs.get(frame.id);
      if (waiter) {
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        pendingReqs.delete(frame.id);
        waiter.resolve(frame as unknown as RpcResponse);
        return;
      }
    }
    for (const listener of eventListeners) {
      listener(frame);
    }
  };

  const stdoutPromise = (async () => {
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line || !line.startsWith("{")) continue;
        try {
          const parsed = decoder.push(JSON.parse(line) as Record<string, unknown>);
          if (parsed) dispatchFrame(parsed);
        } catch {
          // ignore non-protocol line
        }
      }
    }
    if (buf.trim().startsWith("{")) {
      try {
        const parsed = decoder.push(JSON.parse(buf.trim()) as Record<string, unknown>);
        if (parsed) dispatchFrame(parsed);
      } catch {
        // ignore
      }
    }
  })();

  stdoutPromise.finally(() => {
    const errMsg = stderrChunks.join("").trim() || "omp RPC process exited unexpectedly";
    readyDeferred.reject(new Error(errMsg));
    for (const [id, waiter] of pendingReqs) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      pendingReqs.delete(id);
      waiter.reject(new Error(errMsg));
    }
  });

  const handle: RpcSessionHandle = {
    request(cmd: Record<string, unknown>, timeoutMs = 120_000): Promise<RpcResponse> {
      const id = `cmd-${++reqSeq}`;
      const { promise, resolve, reject } = Promise.withResolvers<RpcResponse>();
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              pendingReqs.delete(id);
              reject(new Error(`RPC command '${String(cmd.type)}' timed out`));
            }, timeoutMs)
          : undefined;
      pendingReqs.set(id, { resolve, reject, timer });
      sendRaw({ ...cmd, id });
      return promise;
    },
    waitForEvent(
      predicate: (frame: Record<string, unknown>) => boolean,
      timeoutMs = 120_000,
    ): Promise<Record<string, unknown>> {
      const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
      const timer = setTimeout(() => {
        eventListeners.delete(onFrame);
        reject(new Error("Timed out waiting for RPC event"));
      }, timeoutMs);
      const onFrame = (frame: Record<string, unknown>) => {
        if (predicate(frame)) {
          clearTimeout(timer);
          eventListeners.delete(onFrame);
          resolve(frame);
        }
      };
      eventListeners.add(onFrame);
      return promise;
    },
    onEvent(listener: (frame: Record<string, unknown>) => void): () => void {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    async close(): Promise<void> {
      if (!closed) {
        closed = true;
        try {
          proc.stdin.end();
        } catch {
          // ignore
        }
      }
      const exitedCleanly = await Promise.race([
        proc.exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
      ]);
      if (!exitedCleanly) {
        try {
          proc.kill("SIGTERM");
        } catch {
          // ignore
        }
        const exitedTerm = await Promise.race([
          proc.exited.then(() => true),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
        ]);
        if (!exitedTerm) {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }
      await Promise.allSettled([stdoutPromise, stderrPromise, proc.exited]);
    },
  };

  const ready = await readyDeferred.promise;
  const supported = Array.isArray(ready.supportedProtocolVersions)
    ? ready.supportedProtocolVersions
    : [];
  if (supported.includes(2)) {
    await handle.request({ type: "negotiate_protocol", protocolVersion: 2 }, 10_000).catch(() => {});
  }
  return handle;
}

function parseCli(argv: string[]): {
  sub: string;
  sessionId?: string;
  sessionFile?: string;
  stateFile?: string;
  activeBtwId?: string;
  model?: string;
  serviceTier?: string;
  rest: string[];
} {
  const sub = argv[0] || "";
  let sessionId: string | undefined;
  let sessionFile: string | undefined;
  let stateFile: string | undefined;
  let activeBtwId: string | undefined;
  let model: string | undefined;
  let serviceTier: string | undefined;
  const rest: string[] = [];
  let afterDash = false;

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (afterDash) {
      rest.push(a);
      continue;
    }
    if (a === "--") {
      afterDash = true;
    } else if (a === "--session" && i + 1 < argv.length) {
      sessionId = argv[++i];
    } else if (a === "--session-file" && i + 1 < argv.length) {
      sessionFile = argv[++i];
    } else if (a === "--state-file" && i + 1 < argv.length) {
      stateFile = argv[++i];
    } else if (a === "--active-btw" && i + 1 < argv.length) {
      activeBtwId = argv[++i];
    } else if (a === "--model" && i + 1 < argv.length) {
      model = argv[++i];
    } else if (a === "--service-tier" && i + 1 < argv.length) {
      serviceTier = argv[++i];
    } else {
      rest.push(a);
    }
  }
  return { sub, sessionId, sessionFile, stateFile, activeBtwId, model, serviceTier, rest };
}

function parseEnvTimeoutMs(envKey: string): number {
  const raw = process.env[envKey]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return 0;
  const sec = Number(raw);
  return Number.isSafeInteger(sec) && sec > 0 ? sec * 1_000 : 0;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

async function runMaintenanceRpc(
  rpc: RpcSessionHandle,
  cmd: Record<string, unknown>,
  label: string,
  timeoutMs: number,
): Promise<{ aborted: true } | { aborted: false; resp: RpcResponse }> {
  const isTTY = Boolean(process.stderr.isTTY);
  const startedAt = Date.now();
  let frameIdx = 0;
  let statusDetail = "";
  let timer: ReturnType<typeof setInterval> | undefined;
  let aborted = false;

  const renderSpinner = () => {
    if (!isTTY) return;
    const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
    const suffix = statusDetail ? ` · ${statusDetail}` : "";
    const timePart = elapsedSec > 0 ? ` (${elapsedSec}s · Ctrl-C to cancel)` : " (Ctrl-C to cancel)";
    process.stderr.write(`\r\x1b[2K${DIM}${SPINNER_FRAMES[frameIdx]} ${label}${suffix}${timePart}${RESET}`);
  };
  const clearSpinner = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    if (isTTY) process.stderr.write("\r\x1b[2K");
  };

  if (isTTY) {
    renderSpinner();
    timer = setInterval(() => {
      frameIdx = (frameIdx + 1) % SPINNER_FRAMES.length;
      renderSpinner();
    }, 100);
  } else {
    process.stderr.write(`${DIM}${label}${RESET}\n`);
  }

  const unsub = rpc.onEvent((frame) => {
    if (frame.type === "extension_ui_request" && frame.method === "notify" && typeof frame.message === "string") {
      const msg = frame.message.trim();
      if (msg) {
        statusDetail = msg.slice(0, 80);
        if (!isTTY) process.stderr.write(`${DIM}${msg}${RESET}\n`);
        else renderSpinner();
      }
    } else if (frame.type === "auto_retry_start") {
      const attempt = typeof frame.attempt === "number" ? frame.attempt : "";
      const delay = typeof frame.delayMs === "number" ? `${Math.ceil(frame.delayMs / 1000)}s` : "";
      statusDetail = `retrying${attempt ? ` #${attempt}` : ""}${delay ? ` in ${delay}` : ""}`;
      if (!isTTY) process.stderr.write(`${DIM}${label} (${statusDetail})${RESET}\n`);
      else renderSpinner();
    }
  });

  const abortDeferred = Promise.withResolvers<{ aborted: true }>();
  const onSigint = () => {
    if (aborted) return;
    aborted = true;
    void rpc.request({ type: "abort_compaction" }, 2000).catch(() => {});
    abortDeferred.resolve({ aborted: true });
  };
  process.on("SIGINT", onSigint);

  try {
    const reqPromise = rpc
      .request(cmd, timeoutMs)
      .then((resp) => ({ aborted: false as const, resp }));
    return await Promise.race([reqPromise, abortDeferred.promise]);
  } finally {
    process.off("SIGINT", onSigint);
    unsub();
    clearSpinner();
  }
}

function extractCommandOutput(frame: Record<string, unknown>): string {
  if (typeof frame.output === "string") return frame.output;
  if (typeof frame.text === "string") return frame.text;
  if (typeof frame.content === "string") return frame.content;
  return "";
}

interface SlashPromptResult {
  code: number;
  hadOutput: boolean;
  output: string;
  error?: string;
}

async function execSlashPrompt(
  rpc: RpcSessionHandle,
  message: string,
  opts: boolean | { suppressError?: boolean; captureOnly?: boolean } = false,
): Promise<SlashPromptResult> {
  const suppressError = typeof opts === "boolean" ? opts : Boolean(opts.suppressError);
  const captureOnly = typeof opts === "boolean" ? false : Boolean(opts.captureOnly);
  const outputs: string[] = [];
  let promptId = "";
  const doneDeferred = Promise.withResolvers<{ status: string; error?: string }>();

  const unsub = rpc.onEvent((frame) => {
    if (frame.type === "command_output") {
      const txt = extractCommandOutput(frame);
      if (txt) outputs.push(txt);
    } else if (frame.type === "prompt_result") {
      if (!promptId || !frame.id || frame.id === promptId) {
        doneDeferred.resolve({
          status: typeof frame.status === "string" ? frame.status : "completed",
          error: extractPromptResultError(frame.error),
        });
      }
    }
  });

  try {
    const resp = await rpc.request({ type: "prompt", message }, 180_000);
    promptId = resp.id || "";
    if (!resp.success) {
      const err = resp.error || `Command failed: ${message}`;
      if (!suppressError) {
        process.stderr.write(`${RED}${err}${RESET}\n`);
      }
      return { code: 1, hadOutput: false, output: "", error: err };
    }
    const data = resp.data as Record<string, unknown> | undefined;
    if (data?.agentInvoked !== false) {
      const res = await doneDeferred.promise;
      if (res.status === "error") {
        const err = res.error || `Command failed: ${message}`;
        if (!suppressError) {
          process.stderr.write(`${RED}${err}${RESET}\n`);
        }
        return { code: 1, hadOutput: false, output: "", error: err };
      }
    }
  } finally {
    unsub();
  }

  const joined = outputs.map((o) => (o.endsWith("\n") ? o : `${o}\n`)).join("");
  const hadOutput = joined.trim().length > 0;
  if (!captureOnly && joined) {
    process.stdout.write(joined);
  }
  return { code: 0, hadOutput, output: joined };
}

async function runSlashPrompt(rpc: RpcSessionHandle, message: string): Promise<number> {
  const res = await execSlashPrompt(rpc, message, false);
  return res.code;
}

async function runLogoutFlow(
  rpc: RpcSessionHandle,
  initialProviderId: string,
  isTTY: boolean,
): Promise<number> {
  let providerId = initialProviderId.trim();
  let prefetchedAccounts: LogoutAccountInfo[] | undefined;

  if (!providerId) {
    const provResp = await rpc.request({ type: "get_login_providers" }, 20_000);
    if (!provResp.success) {
      process.stderr.write(
        `${RED}${provResp.error || "Failed to list login providers"}${RESET}\n`,
      );
      return 1;
    }
    const rawItems = extractRawLoginProviderItems(provResp.data);
    const allProviders = normalizeLoginProviders(provResp.data);
    const anyExplicitFlag = rawItems.some((item) => hasExplicitLoginFlag(item));

    let candidates = allProviders.filter((p) => p.loggedIn);
    const cachedAccounts = new Map<string, LogoutAccountInfo[]>();

    if (candidates.length === 0 && !anyExplicitFlag && allProviders.length > 0) {
      const withAccounts: LoginProviderInfo[] = [];
      for (const prov of allProviders) {
        const accResp = await rpc
          .request({ type: "get_logout_accounts", providerId: prov.id }, 15_000)
          .catch(() => null);
        if (accResp && accResp.success) {
          const accs = normalizeLogoutAccounts(accResp.data);
          if (accs.length > 0) {
            cachedAccounts.set(prov.id, accs);
            withAccounts.push({ ...prov, loggedIn: true });
          }
        }
      }
      candidates = withAccounts;
    }

    if (candidates.length === 0) {
      process.stdout.write(`${DIM}No logged-in providers found.${RESET}\n`);
      return 0;
    }

    if (candidates.length === 1) {
      providerId = candidates[0].id;
    } else if (!isTTY || !commandExists("fzf")) {
      for (const prov of candidates) {
        const namePart = prov.name && prov.name !== prov.id ? ` (${prov.name})` : "";
        const detailPart = prov.detail ? ` — ${prov.detail}` : "";
        process.stdout.write(`  ${prov.id}${namePart}${detailPart}\n`);
      }
      process.stderr.write(
        `${DIM}Multiple logged-in providers found. Specify one with: :logout <provider>${RESET}\n`,
      );
      return 1;
    } else {
      const picked = pickProviderWithFzf(candidates);
      if (!picked) return 0;
      providerId = picked.id;
    }

    prefetchedAccounts = cachedAccounts.get(providerId);
  }

  let accounts: LogoutAccountInfo[];
  if (prefetchedAccounts) {
    accounts = prefetchedAccounts;
  } else {
    const accResp = await rpc.request({ type: "get_logout_accounts", providerId }, 20_000);
    if (!accResp.success) {
      process.stderr.write(
        `${RED}${accResp.error || `Failed to load stored credentials for ${providerId}`}${RESET}\n`,
      );
      return 1;
    }
    accounts = normalizeLogoutAccounts(accResp.data);
  }

  if (accounts.length === 0) {
    process.stdout.write(`${DIM}No stored credentials for ${providerId}.${RESET}\n`);
    return 0;
  }

  let selectedAccount: LogoutAccountInfo;
  if (accounts.length === 1) {
    selectedAccount = accounts[0];
  } else if (!isTTY || !commandExists("fzf")) {
    for (const acc of accounts) {
      process.stdout.write(`  ${formatLogoutAccountDisplay(acc, isTTY)}\n`);
    }
    process.stderr.write(
      `${RED}Multiple stored credentials for ${providerId}; run interactively with fzf to select one.${RESET}\n`,
    );
    return 1;
  } else {
    const picked = pickLogoutAccountWithFzf(providerId, accounts);
    if (!picked) return 0;
    selectedAccount = picked;
  }

  const logoutResp = await rpc.request(
    { type: "logout", providerId, credentialId: selectedAccount.credentialId },
    30_000,
  );
  if (!logoutResp.success) {
    process.stderr.write(
      `${RED}${logoutResp.error || `Failed to log out of ${providerId}`}${RESET}\n`,
    );
    return 1;
  }

  const displayLabel = selectedAccount.label.trim() || `#${selectedAccount.credentialId}`;
  process.stdout.write(`${GREEN}Logged out of ${providerId} (${displayLabel})${RESET}\n`);
  const logoutData =
    logoutResp.data && typeof logoutResp.data === "object"
      ? (logoutResp.data as Record<string, unknown>)
      : undefined;
  const remainingSource =
    logoutData && typeof logoutData.remainingSource === "string"
      ? logoutData.remainingSource.trim()
      : "";
  if (remainingSource) {
    process.stdout.write(`${DIM}Still authenticated via ${remainingSource}.${RESET}\n`);
  }
  return 0;
}
async function main(): Promise<number> {
  const { sub, sessionId, sessionFile, stateFile, activeBtwId, model, serviceTier, rest } = parseCli(process.argv.slice(2));
  if (!sub) {
    process.stderr.write(
      `${RED}Usage: rpc-cmd.ts <compact|handoff|shake|rename|fork|tree|log|branch|redo|btw|context|export-themes|tools|login|logout|bash|todo|mcp|memory|forget-approvals|changelog|reload-plugins|modelpreset|move|wt|add-dir|remove-dir|dirs|trace|fresh> [--session <id>] [--state-file <path>] [-- args...]${RESET}\n`,
    );
    return 1;
  }

  // Fast local preview helpers for `fzf` (reads temp JSON snapshot, no RPC startup)
  if (sub === "btw-preview") {
    const [dataFile, targetId] = rest;
    if (!dataFile || !targetId) return 1;
    try {
      const records = JSON.parse(readFileSync(dataFile, "utf8")) as BtwHistoryRecord[];
      const rec = records.find((r) => r.id === targetId);
      if (!rec) {
        process.stdout.write(`${DIM}Topic not found.${RESET}\n`);
        return 0;
      }
      process.stdout.write(formatBtwThread(rec, true));
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "tools-preview") {
    const [dataFile, targetName] = rest;
    if (!dataFile || !targetName) return 1;
    try {
      const tools = JSON.parse(readFileSync(dataFile, "utf8")) as ToolDetailInfo[];
      const tool = tools.find((t) => t.name === targetName);
      if (!tool) {
        process.stdout.write(`${DIM}Tool not found.${RESET}\n`);
        return 0;
      }
      process.stdout.write(formatToolDetail(tool, true));
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "login-preview") {
    const [dataFile, targetId] = rest;
    if (!dataFile || !targetId) return 1;
    try {
      const providers = JSON.parse(readFileSync(dataFile, "utf8")) as LoginProviderInfo[];
      const prov = providers.find((p) => p.id === targetId);
      if (!prov) {
        process.stdout.write(`${DIM}Provider not found.${RESET}\n`);
        return 0;
      }
      process.stdout.write(formatLoginProviderPreview(prov, true));
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "todo-preview") {
    const [dataFile, key] = rest;
    if (!dataFile || !key) return 1;
    try {
      const { phases, rows } = JSON.parse(readFileSync(dataFile, "utf8")) as {
        phases: TodoPhaseItem[];
        rows: FlatTodoRow[];
      };
      process.stdout.write(formatTodoPreview(phases, rows.some((row) => row.key === key) ? key : ""));
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "tree-preview") {
    const [dataFile, targetKey] = rest;
    if (!dataFile || !targetKey) return 1;
    try {
      const parsed = JSON.parse(readFileSync(dataFile, "utf8")) as TreePickerState | FlatTreeRow[];
      if (Array.isArray(parsed)) {
        const legacyRow = parsed.find((r) => r.id === targetKey);
        process.stdout.write(legacyRow ? formatTreePreview(legacyRow, true) : `${DIM}Entry not found.${RESET}\n`);
        return 0;
      }
      const row = parsed.rows.find((r) => r.key === targetKey);
      process.stdout.write(
        row ? formatGraphPreview(row, parsed.model, true) : `${DIM}Entry not found.${RESET}\n`,
      );
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "tree-render") {
    const [dataFile] = rest;
    if (!dataFile) return 1;
    try {
      const state = JSON.parse(readFileSync(dataFile, "utf8")) as TreePickerState;
      const rows = renderUnifiedTreeRows(state.model, {
        mode: state.mode,
        expandedRuns: state.expandedRuns,
      });
      state.rows = rows;
      writeFileSync(dataFile, JSON.stringify(state), "utf8");
      const multiSession = state.mode !== "current-full" && state.model.sessionOrder.length > 1;
      const lines = formatGraphFzfLines(rows, multiSession, true);
      process.stdout.write(lines.join("\n") + (lines.length ? "\n" : ""));
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "tree-cycle-mode") {
    const [dataFile] = rest;
    if (!dataFile) return 1;
    try {
      const state = JSON.parse(readFileSync(dataFile, "utf8")) as TreePickerState;
      state.mode = nextTreeViewMode(state.mode, state.model.sessionOrder.length);
      writeFileSync(dataFile, JSON.stringify(state), "utf8");
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "tree-prompt") {
    const [dataFile] = rest;
    if (!dataFile) return 1;
    try {
      const state = JSON.parse(readFileSync(dataFile, "utf8")) as TreePickerState;
      process.stdout.write(formatTreePrompt(state.mode, state.model.sessionOrder.length, state.model.showAll));
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "tree-toggle-run") {
    const [dataFile, targetKey] = rest;
    if (!dataFile || !targetKey) return 1;
    try {
      const state = JSON.parse(readFileSync(dataFile, "utf8")) as TreePickerState;
      const row = state.rows.find((r) => r.key === targetKey);
      if (row) {
        const set = new Set(state.expandedRuns);
        if (row.kind === "run") {
          set.add(row.key);
        } else if (row.sourceRunId) {
          set.delete(row.sourceRunId);
        }
        state.expandedRuns = [...set];
        writeFileSync(dataFile, JSON.stringify(state), "utf8");
      }
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "log-preview") {
    const [dataFile, targetKey] = rest;
    if (!dataFile || !targetKey) return 1;
    try {
      const state = JSON.parse(readFileSync(dataFile, "utf8")) as ConversationLogPickerState;
      const entry = state.entries.find((e) => e.key === targetKey);
      await writeLogOutput(entry ? formatConversationLogPreview(entry, true) : `${DIM}Entry not found.${RESET}\n`);
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "log-render") {
    const [dataFile, ...qParts] = rest;
    if (!dataFile) return 1;
    try {
      const state = JSON.parse(readFileSync(dataFile, "utf8")) as ConversationLogPickerState;
      const filtered = filterConversationLogEntries(state.entries, qParts.join(" "));
      const lines = formatConversationLogFzfLines(filtered, true);
      if (lines.length) await writeLogOutput(lines.join("\n") + "\n");
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "log-toggle-all") {
    const [dataFile] = rest;
    if (!dataFile) return 1;
    try {
      const state = JSON.parse(readFileSync(dataFile, "utf8")) as ConversationLogPickerState;
      state.showAll = !state.showAll;
      const activeModel = state.showAll ? state.rawModel : state.compactModel;
      state.entries = buildConversationLog(activeModel, { reverse: state.reverse });
      writeFileSync(`${dataFile}.tmp`, JSON.stringify(state), "utf8");
      renameSync(`${dataFile}.tmp`, dataFile);
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "log-toggle-order") {
    const [dataFile] = rest;
    if (!dataFile) return 1;
    try {
      const state = JSON.parse(readFileSync(dataFile, "utf8")) as ConversationLogPickerState;
      state.reverse = !state.reverse;
      const activeModel = state.showAll ? state.rawModel : state.compactModel;
      state.entries = buildConversationLog(activeModel, { reverse: state.reverse });
      writeFileSync(`${dataFile}.tmp`, JSON.stringify(state), "utf8");
      renameSync(`${dataFile}.tmp`, dataFile);
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "log-prompt") {
    const [dataFile, ...qParts] = rest;
    if (!dataFile) return 1;
    try {
      const state = JSON.parse(readFileSync(dataFile, "utf8")) as ConversationLogPickerState;
      const matched = filterConversationLogEntries(state.entries, qParts.join(" "));
      process.stdout.write(formatConversationLogPrompt(state.showAll, state.reverse, matched.length));
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "log-header") {
    const [dataFile, ...qParts] = rest;
    if (!dataFile) return 1;
    try {
      const state = JSON.parse(readFileSync(dataFile, "utf8")) as ConversationLogPickerState;
      const matched = filterConversationLogEntries(state.entries, qParts.join(" "));
      process.stdout.write(
        formatConversationLogHeader(matched.length, { showAll: state.showAll, reverse: state.reverse }),
      );
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "branch-preview") {
    const [dataFile, targetId] = rest;
    if (!dataFile || !targetId) return 1;
    try {
      const items = JSON.parse(readFileSync(dataFile, "utf8")) as BranchMessageItem[];
      const item = items.find((m) => m.entryId === targetId);
      process.stdout.write(item ? formatBranchMessagePreview(item, true) : `${DIM}Message not found.${RESET}\n`);
      return 0;
    } catch {
      return 1;
    }
  }

  if (sub === "btw") {
    const inv = parseBtwInvocation(rest);
    if (inv.mode === "error") {
      process.stderr.write(`${RED}${inv.error}${RESET}\n`);
      return 1;
    }
    if (inv.mode === "clear") {
      writeVars(stateFile, { OMP_ZSH_BTW_ACTION: "clear", OMP_ZSH_BTW_ID: "" });
      return 0;
    }
  }

  const run = sub === "bash" ? parseRunArgs(rest) : undefined;
  if (run && !run.command) {
    process.stderr.write(`${RED}Usage: :run [-y] <command> (alias: :!<command>)${RESET}\n`);
    return 1;
  }

  const sessionOptional = [
    "tools", "login", "logout", "mcp", "memory", "forget-approvals", "changelog", "reload-plugins", "modelpreset", "wt",
  ].includes(sub);
  if (!sessionOptional && !sessionId) {
    process.stderr.write(`${RED}No active session in this shell. Start a session or :resume one first.${RESET}\n`);
    return 1;
  }

  const pathCommand = sub === "move" || sub === "add-dir" || sub === "remove-dir";
  const target = pathCommand ? rest.join(" ").trim() : "";
  if (pathCommand && !target) {
    process.stderr.write(`${RED}Usage: :${sub} <path>${RESET}\n`);
    return 1;
  }

  let rpc: RpcSessionHandle | null = null;
  try {
    if (sub === "wt") {
      const { confirmWorktreeCreation } = await import("./worktrees.ts");
      if (rest.length > 1) throw new Error("Usage: :wt <new-branch>");
      if (!confirmWorktreeCreation(rest[0] || "", sessionId, sessionFile)) return 0;
    }
    if (sub === "handoff" && wantsLocalHandoff(rest)) {
      process.stdout.write(`${await saveLocalHandoff(sessionId!)}\n`);
      return 0;
    }
    if (run && !run.yes && process.stdin.isTTY && process.stdout.isTTY &&
        !confirmBashInjection(run.command)) {
      process.stderr.write(`${DIM}Cancelled.${RESET}\n`);
      return 0;
    }

    const rpcOpts: OpenRpcSessionOptions =
      sub === "login" || sub === "logout"
        ? { noSession: true }
        : sessionId
          ? { sessionId, model, serviceTier }
          : { noSession: true, model, serviceTier };
    const showSpinner =
      (sub === "tools" || sub === "login") && Boolean(process.stderr.isTTY);
    if (showSpinner) {
      process.stderr.write(
        `${DIM}${sub === "tools" ? "Loading tools…" : "Loading login providers…"}${RESET}`,
      );
    }
    try {
      rpc = await openRpcSession(rpcOpts);
    } catch (err) {
      if (showSpinner) process.stderr.write("\r\x1b[2K");
      throw err;
    }
    if (showSpinner) process.stderr.write("\r\x1b[2K");
    switch (sub) {
      case "bash": {
        const { command } = run!;
        const resp = await rpc.request({ type: "bash", command }, 300_000);
        if (!resp.success) {
          process.stderr.write(`${RED}${resp.error || "Command execution failed"}${RESET}\n`);
          return 1;
        }
        const data = (resp.data || {}) as Record<string, unknown>;
        if (typeof data.output === "string" && data.output.length > 0) {
          process.stdout.write(data.output);
          if (!data.output.endsWith("\n")) process.stdout.write("\n");
        }
        process.stderr.write(`${formatBashExecutionFooter(data, Boolean(process.stderr.isTTY))}\n`);
        if (data.cancelled === true) return 130;
        if (data.timedOut === true) return 124;
        return typeof data.exitCode === "number" ? data.exitCode : 0;
      }
      case "compact": {
        const cmd = buildCompactRpcCommand(rest);
        if (cmd.type === "prompt") {
          return await runSlashPrompt(rpc, String(cmd.message));
        }
        const compactResult = await runMaintenanceRpc(
          rpc,
          cmd,
          "Compacting session context…",
          parseEnvTimeoutMs("OMP_ZSH_COMPACT_TIMEOUT"),
        );
        if (compactResult.aborted) {
          process.stderr.write(`${DIM}Compaction cancelled.${RESET}\n`);
          return 130;
        }
        const resp = compactResult.resp;
        if (!resp.success) {
          process.stderr.write(`${RED}${resp.error || "Compaction failed"}${RESET}\n`);
          return 1;
        }
        const data = (resp.data || {}) as Record<string, unknown>;
        const beforeNum = typeof data.tokensBefore === "number" ? data.tokensBefore : undefined;
        const afterNum = typeof data.tokensAfter === "number" ? data.tokensAfter : undefined;
        const summary =
          beforeNum !== undefined && afterNum !== undefined
            ? ` (${formatNum(beforeNum)} → ${formatNum(afterNum)} tokens)`
            : beforeNum !== undefined
              ? ` (was ${formatNum(beforeNum)} tokens)`
              : "";
        process.stdout.write(`${GREEN}✓${RESET} Compacted session${summary}.\n`);
        return 0;
      }
      case "handoff": {
        const focus = rest.join(" ").trim();
        const handoffResult = await runMaintenanceRpc(
          rpc,
          focus ? { type: "handoff", customInstructions: focus } : { type: "handoff" },
          "Generating handoff summary…",
          parseEnvTimeoutMs("OMP_ZSH_HANDOFF_TIMEOUT"),
        );
        if (handoffResult.aborted) {
          process.stderr.write(`${DIM}Handoff cancelled.${RESET}\n`);
          return 130;
        }
        const resp = handoffResult.resp;
        if (!resp.success) {
          process.stderr.write(`${RED}${resp.error || "Handoff failed"}${RESET}\n`);
          return 1;
        }
        const data = resp.data as Record<string, unknown> | null | undefined;
        if (!data) {
          process.stdout.write(`${DIM}No handoff generated.${RESET}\n`);
          return 0;
        }
        const saved = typeof data.savedPath === "string" ? data.savedPath : "";
        const st = await rpc.request({ type: "get_state" }, 15_000).catch(() => null);
        const sdata = st && st.success && st.data && typeof st.data === "object"
          ? (st.data as Record<string, unknown>)
          : {};
        const savedSessionId = saved && saved.endsWith(".jsonl") ? extractSessionIdFromFile(saved) || "" : "";
        const newId =
          (typeof data.sessionId === "string" && data.sessionId) ||
          (typeof sdata.sessionId === "string" && sdata.sessionId && sdata.sessionId !== sessionId ? sdata.sessionId : "") ||
          savedSessionId ||
          (typeof sdata.sessionId === "string" && sdata.sessionId) ||
          "";
        const newFile =
          (typeof data.sessionFile === "string" && data.sessionFile) ||
          (typeof sdata.sessionFile === "string" && sdata.sessionFile && sdata.sessionFile !== sessionFile ? sdata.sessionFile : "") ||
          (saved && saved.endsWith(".jsonl") ? saved : "") ||
          (newId ? findSessionFile(newId) || "" : "");
        const switched = Boolean(newId && newId !== sessionId);
        if (switched && stateFile) {
          const model = (newFile && readSessionModel(newFile)) || "";
          const title = typeof sdata.sessionName === "string" ? sdata.sessionName : "";
          writeVars(stateFile, {
            OMP_ZSH_ACTION: "handoff",
            OMP_ZSH_SESSION_ID: newId,
            OMP_ZSH_SESSION_FILE: newFile,
            OMP_ZSH_MODEL: model,
            OMP_ZSH_SESSION_TITLE: title,
          });
        }
        process.stdout.write(saved ? `${GREEN}✓${RESET} Handoff saved: ${saved}\n` : `${GREEN}✓${RESET} Handoff completed.\n`);
        return 0;
      }

      case "shake": {
        const built = buildShakeRpcCommand(rest);
        if (built.error || !built.cmd) {
          process.stderr.write(`${RED}${built.error || "Invalid :shake arguments"}${RESET}\n`);
          return 1;
        }
        return await runSlashPrompt(rpc, String(built.cmd.message));
      }

      case "rename": {
        const title = rest.join(" ").trim();
        if (title) {
          const resp = await rpc.request({ type: "set_session_name", name: title }, 30_000);
          if (!resp.success) {
            process.stderr.write(`${RED}${resp.error || "Rename failed"}${RESET}\n`);
            return 1;
          }
          process.stdout.write(`${GREEN}✓${RESET} Renamed session to: ${title}\n`);
          return 0;
        }
        process.stderr.write(`${DIM}Generating session title…${RESET}\n`);
        const code = await runSlashPrompt(rpc, "/rename");
        if (code !== 0) return code;
        const st = await rpc.request({ type: "get_state" }, 15_000);
        const sdata = (st.data || {}) as Record<string, unknown>;
        if (typeof sdata.sessionName === "string" && sdata.sessionName) {
          process.stdout.write(`${GREEN}✓${RESET} Renamed session to: ${sdata.sessionName}\n`);
        }
        return 0;
      }

      case "fork": {
        const resp = await rpc.request({ type: "fork" }, 60_000);
        if (!resp.success) {
          process.stderr.write(`${RED}${resp.error || "Fork failed"}${RESET}\n`);
          return 1;
        }
        const fdata = (resp.data || {}) as Record<string, unknown>;
        if (fdata.cancelled === true) {
          process.stderr.write(`${DIM}Fork cancelled (session may not be persisted yet).${RESET}\n`);
          return 1;
        }
        const st = await rpc.request({ type: "get_state" }, 15_000);
        if (!st.success || !st.data || typeof st.data !== "object") {
          process.stderr.write(`${RED}Fork succeeded but failed to read new session state.${RESET}\n`);
          return 1;
        }
        const sdata = st.data as Record<string, unknown>;
        const newId = typeof sdata.sessionId === "string" ? sdata.sessionId : "";
        const newFile =
          (typeof sdata.sessionFile === "string" && sdata.sessionFile) ||
          (newId ? findSessionFile(newId) || "" : "");
        const model = (newFile && readSessionModel(newFile)) || "";
        const title = typeof sdata.sessionName === "string" ? sdata.sessionName : "";
        writeVars(stateFile, {
          OMP_ZSH_ACTION: "fork",
          OMP_ZSH_SESSION_ID: newId,
          OMP_ZSH_SESSION_FILE: newFile,
          OMP_ZSH_MODEL: model,
          OMP_ZSH_SESSION_TITLE: title,
        });
        return 0;
      }

      case "tree":
      case "log": {
        const isTTY = Boolean(process.stdout.isTTY);
        const showAll = rest.includes("--all") || rest.includes("-a");
        const summarizeFlag = rest.includes("--summarize") || rest.includes("-s");
        const expandedFlag = rest.includes("--expanded") || rest.includes("-e");
        const yesFlag = rest.includes("--yes") || rest.includes("-y");
        const reverseFlag = rest.includes("--reverse") || rest.includes("-r");
        const logFlag = rest.includes("--log");
        const currentOnlyFlag =
          rest.includes("--current") || rest.includes("--session-only") || rest.includes("-c");
        const treeFlags = new Set([
          "--all",
          "-a",
          "--summarize",
          "-s",
          "--expanded",
          "-e",
          "--yes",
          "-y",
          "--reverse",
          "-r",
          "--log",
          "--current",
          "--session-only",
          "-c",
        ]);
        const positional = rest.filter((a) => !treeFlags.has(a));
        const op = positional[0] || "";

        const runBranchFork = async (entryId: string, targetSessionId?: string): Promise<number> => {
          let tempRpc: RpcSessionHandle | null = null;
          const activeRpc =
            targetSessionId && targetSessionId !== sessionId
              ? (tempRpc = await openRpcSession({ sessionId: targetSessionId }))
              : rpc!;
          try {
            const br = await activeRpc.request({ type: "branch", entryId }, 60_000);
            if (!br.success) {
              process.stderr.write(`${RED}${br.error || "Rewind/branch failed"}${RESET}\n`);
              return 1;
            }
            const bdata = (br.data || {}) as Record<string, unknown>;
            if (bdata.cancelled === true) {
              process.stderr.write(`${DIM}Branch cancelled.${RESET}\n`);
              return 0;
            }
            const st = await activeRpc.request({ type: "get_state" }, 15_000);
            if (!st.success || !st.data || typeof st.data !== "object") {
              process.stderr.write(`${RED}Rewind succeeded but failed to read new session state.${RESET}\n`);
              return 1;
            }
            const sdata = st.data as Record<string, unknown>;
            const newId = typeof sdata.sessionId === "string" ? sdata.sessionId : "";
            const newFile =
              (typeof sdata.sessionFile === "string" && sdata.sessionFile) ||
              (newId ? findSessionFile(newId) || "" : "");
            const model = (newFile && readSessionModel(newFile)) || "";
            const title = typeof sdata.sessionName === "string" ? sdata.sessionName : "";
            const selectedText = typeof bdata.text === "string" ? bdata.text : "";
            writeVars(stateFile, {
              OMP_ZSH_ACTION: "branch_fork",
              OMP_ZSH_SESSION_ID: newId,
              OMP_ZSH_SESSION_FILE: newFile,
              OMP_ZSH_MODEL: model,
              OMP_ZSH_SESSION_TITLE: title,
              OMP_ZSH_PREFILL: selectedText ? `: ${selectedText}` : "",
            });
            return 0;
          } finally {
            if (tempRpc) await tempRpc.close();
          }
        };

        const runNavigate = async (entryId: string, summarize: boolean): Promise<number> => {
          const nav = await rpc!.request(
            { type: "navigate_tree", entryId, ...(summarize ? { summarize: true } : {}) },
            summarize ? 300_000 : 30_000,
          );
          if (!nav.success) {
            process.stderr.write(`${RED}${nav.error || "Tree navigation failed"}${RESET}\n`);
            return 1;
          }
          const ndata = (nav.data || {}) as Record<string, unknown>;
          if (ndata.cancelled === true || ndata.aborted === true) {
            process.stderr.write(`${DIM}Navigation ${ndata.aborted === true ? "aborted" : "cancelled"}.${RESET}\n`);
            return 0;
          }
          const editorText = typeof ndata.editorText === "string" ? ndata.editorText : "";
          const msg = summarize
            ? `Switched branch to ${entryId.slice(0, 8)} (with summary).`
            : `Switched branch to ${entryId.slice(0, 8)}.`;
          writeVars(stateFile, {
            OMP_ZSH_ACTION: "tree_nav",
            OMP_ZSH_TREE_MSG: msg,
            OMP_ZSH_PREFILL: editorText ? `: ${editorText}` : "",
          });
          return 0;
        };

        const runAttachSession = async (
          targetSessionId: string,
          model: UnifiedTreeModel,
          navigateEntryId?: string,
        ): Promise<number> => {
          const meta = model.sessionsById[targetSessionId];
          const targetFile = meta?.file || findSessionFile(targetSessionId) || "";
          const targetModel = meta?.model || (targetFile ? readSessionModel(targetFile) || "" : "");
          const targetTitle = meta?.title || "";
          let treeMsg = "";
          if (navigateEntryId) {
            let targetRpc: RpcSessionHandle | null = null;
            try {
              targetRpc = await openRpcSession({ sessionId: targetSessionId });
              const nav = await targetRpc.request({ type: "navigate_tree", entryId: navigateEntryId }, 30_000);
              if (!nav.success) {
                process.stderr.write(`${RED}${nav.error || "Tree navigation failed on target session"}${RESET}\n`);
                return 1;
              }
              treeMsg = `at ${navigateEntryId.slice(0, 8)}`;
            } finally {
              if (targetRpc) await targetRpc.close();
            }
          }
          writeVars(stateFile, {
            OMP_ZSH_ACTION: "attach",
            OMP_ZSH_SESSION_ID: targetSessionId,
            OMP_ZSH_SESSION_FILE: targetFile,
            OMP_ZSH_MODEL: targetModel,
            OMP_ZSH_SESSION_TITLE: targetTitle,
            ...(treeMsg ? { OMP_ZSH_TREE_MSG: treeMsg } : {}),
          });
          return 0;
        };

        const fetchUnifiedModel = async (includeAll = showAll): Promise<UnifiedTreeModel | null> => {
          const resp = await rpc!.request({ type: "get_tree" }, 20_000);
          if (!resp.success) {
            process.stderr.write(`${RED}${resp.error || "Failed to load session tree"}${RESET}\n`);
            return null;
          }
          const activeFile = sessionFile || (sessionId ? findSessionFile(sessionId) || undefined : undefined);
          const familyHeaders = sessionId
            ? discoverSessionFamily(sessionId, { activeSessionFile: activeFile })
            : [];
          const parsedSessions: ParsedSessionTree[] = [];
          let activeParsed: ParsedSessionTree | null = null;
          for (const hdr of familyHeaders) {
            const parsed = parseSessionFileTree(hdr.file, hdr);
            if (!parsed) continue;
            if (sessionId && (parsed.id === sessionId || parsed.id.startsWith(sessionId))) {
              activeParsed = parsed;
            } else {
              parsedSessions.push(parsed);
            }
          }
          const authoritativeActive = overlayRpcTree(activeParsed, sessionId || "active", resp.data, {
            file: activeFile,
            cwd: process.cwd(),
          });
          parsedSessions.push(authoritativeActive);
          return buildUnifiedTreeModel(parsedSessions, authoritativeActive.id, { showAll: includeAll });
        };

        let activeView: "tree" | "log" = sub === "log" || logFlag ? "log" : "tree";
        let logShowAll = showAll;
        let logReverse = reverseFlag;

        let model = await fetchUnifiedModel(showAll);
        if (!model) return 1;

        if (activeView === "log" && (op === "list" || op === "ls" || !isTTY || !commandExists("fzf"))) {
          const logEntries = buildConversationLog(model, { reverse: logReverse });
          const query = (op === "list" || op === "ls" ? positional.slice(1) : positional).join(" ");
          const filtered = filterConversationLogEntries(logEntries, query);
          await writeLogOutput(formatConversationLogPlain(filtered, isTTY));
          return 0;
        }

        let mode: TreeViewMode = currentOnlyFlag
          ? "current-full"
          : expandedFlag || (showAll && model.sessionOrder.length > 1)
            ? "family-expanded"
            : showAll
              ? "current-full"
              : "family-compact";
        let expandedRuns: string[] = [];

        const initialRows = renderUnifiedTreeRows(model, { mode, expandedRuns });
        if (activeView === "tree" && initialRows.length === 0) {
          process.stdout.write(`${DIM}Session tree is empty.${RESET}\n`);
          return 0;
        }

        if (op === "list" || op === "ls" || (!isTTY && !op)) {
          const multiSession = mode !== "current-full" && model.sessionOrder.length > 1;
          const maxGraphWidth = initialRows.reduce((m, r) => Math.max(m, r.graphWidth), 2);
          let prevSessionId: string | undefined;
          for (const row of initialRows) {
            const ref = row.kind === "run"
              ? "┆run".padEnd(8)
              : (row.isSyntheticTip || !row.entryId ? row.sessionShortId : row.entryId.slice(0, 8)).padEnd(8);
            const formatted = formatGraphRow(row, maxGraphWidth, {
              useColor: isTTY,
              multiSession,
              prevSessionId,
            });
            prevSessionId = row.sessionId;
            process.stdout.write(`${ref}  ${formatted}\n`);
          }
          return 0;
        }

        // Direct target by entry ID prefix (current session) or sibling session ID prefix (tree mode)
        if (activeView === "tree" && op) {
          const currentNodes = Object.values(model.nodesByKey).filter(
            (n) => n.memberSessionIds.includes(model!.activeSessionId) && !n.isSyntheticTip && n.entryId,
          );
          const matchedEntry =
            currentNodes.find((n) => n.entryId === op) ||
            currentNodes.find((n) => n.entryId.startsWith(op));
          if (matchedEntry && (!isTTY || !commandExists("fzf") || op.length >= 2)) {
            return await runNavigate(matchedEntry.entryId, summarizeFlag);
          }
          const matchedSession = model.sessionOrder.find(
            (sid) => sid !== model!.activeSessionId && (sid === op || sid.startsWith(op)),
          );
          if (matchedSession && (!isTTY || !commandExists("fzf") || op.length >= 4)) {
            return await runAttachSession(matchedSession, model);
          }
          if (!isTTY || !commandExists("fzf")) {
            process.stderr.write(`${RED}Tree entry or session not found: ${op}${RESET}\n`);
            return 1;
          }
        }

        let query = positional.join(" ");
        let cachedCompactModel: UnifiedTreeModel | null = showAll ? null : model;
        let cachedRawModel: UnifiedTreeModel | null = showAll ? model : null;

        while (true) {
          if (activeView === "log") {
            if (!cachedCompactModel) {
              cachedCompactModel = (await fetchUnifiedModel(false)) ?? model;
            }
            if (!cachedRawModel) {
              cachedRawModel = (await fetchUnifiedModel(true)) ?? model;
            }
            const currentLogEntries = buildConversationLog(logShowAll ? cachedRawModel : cachedCompactModel, {
              reverse: logReverse,
            });
            if (currentLogEntries.length === 0 && !logShowAll) {
              const rawEntries = buildConversationLog(cachedRawModel, { reverse: logReverse });
              if (rawEntries.length === 0) {
                process.stdout.write(`${DIM}Conversation log is empty.${RESET}\n`);
                return 0;
              }
              logShowAll = true;
            }
            const logPicked = pickConversationLogWithFzf(cachedCompactModel, cachedRawModel, {
              showAll: logShowAll,
              reverse: logReverse,
              initialQuery: query,
            });
            query = "";
            logShowAll = logPicked.showAll;
            logReverse = logPicked.reverse;
            if (logPicked.action === "cancel") return 0;
            if (logPicked.action === "tui") {
              writeVars(stateFile, { OMP_ZSH_ACTION: "tui" });
              return 0;
            }
            if (logPicked.action === "tree") {
              activeView = "tree";
              continue;
            }
            if (!logPicked.entry) return 0;
            if (logPicked.action === "copy") {
              const cp = copyToClipboard(logPicked.entry.fullText);
              if (cp.ok) {
                process.stdout.write(
                  `${GREEN}✓${RESET} Copied #${logPicked.entry.index} [${logPicked.entry.roleLabel}] to clipboard${cp.tool ? ` (${cp.tool})` : ""}.\n`,
                );
                return 0;
              }
              process.stderr.write(`${RED}${cp.error || "Clipboard copy failed"}${RESET}\n`);
              return 1;
            }
            if (logPicked.action === "navigate") {
              return await runNavigate(logPicked.entry.entryId, summarizeFlag);
            }
            await writeLogOutput(formatConversationLogPreview(logPicked.entry, isTTY));
            return 0;
          }

          const picked = pickUnifiedTreeWithFzf(model, {
            mode,
            expandedRuns,
            initialQuery: query,
          });
          query = "";
          mode = picked.mode;
          expandedRuns = picked.expandedRuns;
          if (picked.action === "cancel") return 0;
          if (picked.action === "tui") {
            writeVars(stateFile, { OMP_ZSH_ACTION: "tui" });
            return 0;
          }
          if (picked.action === "log") {
            activeView = "log";
            continue;
          }
          if (!picked.row) return 0;

          if (picked.row.kind === "run") {
            if (!expandedRuns.includes(picked.row.key)) {
              expandedRuns = [...expandedRuns, picked.row.key];
            }
            continue;
          }

          if (picked.action === "label") {
            if (!picked.row.inCurrentSession || !picked.row.entryId || picked.row.isSyntheticTip) {
              process.stderr.write(
                `${YELLOW}Ctrl-L labels entries in the current session; press Enter to attach ${picked.row.sessionShortId} first.${RESET}\n`,
              );
              continue;
            }
            const nextLabel = readLineFromTty(`Label for ${picked.row.entryId.slice(0, 8)} (empty to clear): `);
            if (nextLabel === undefined) continue;
            const lblResp = await rpc.request(
              {
                type: "set_label",
                entryId: picked.row.entryId,
                ...(nextLabel ? { label: nextLabel } : {}),
              },
              15_000,
            );
            if (!lblResp.success) {
              process.stderr.write(`${RED}${lblResp.error || "Failed to set label"}${RESET}\n`);
            }
            const reloaded = await fetchUnifiedModel();
            if (reloaded) model = reloaded;
            continue;
          }

          if (picked.action === "fork") {
            if (!picked.row.isUserMessage || !picked.row.entryId) {
              process.stderr.write(
                `${YELLOW}Ctrl-F (rewind into new session) requires a [user] message; press Enter to switch here.${RESET}\n`,
              );
              continue;
            }
            if (
              isTTY &&
              !yesFlag &&
              !confirmNewSessionRewindOnTty({
                entryId: picked.row.entryId,
                summary: picked.row.summary,
                sourceSessionId: picked.row.sessionId,
              })
            ) {
              continue;
            }
            return await runBranchFork(
              picked.row.entryId,
              picked.row.inCurrentSession ? undefined : picked.row.sessionId,
            );
          }

          if (picked.action === "summarize") {
            if (!picked.row.inCurrentSession || !picked.row.entryId || picked.row.isSyntheticTip) {
              process.stderr.write(
                `${YELLOW}Ctrl-B (switch + summarize) applies to the current session; press Enter to attach ${picked.row.sessionShortId}.${RESET}\n`,
              );
              continue;
            }
            return await runNavigate(picked.row.entryId, true);
          }

          // Default Enter action: in-place navigate (current session) or attach (other family session)
          if (picked.row.inCurrentSession && !picked.row.isSyntheticTip && picked.row.entryId) {
            if (picked.row.isActive) {
              process.stdout.write(`${DIM}Already at active HEAD (${picked.row.entryId.slice(0, 8)}).${RESET}\n`);
              return 0;
            }
            return await runNavigate(picked.row.entryId, summarizeFlag);
          }
          const isOtherNonTip =
            !picked.row.isSessionTip && !picked.row.isSyntheticTip && Boolean(picked.row.entryId);
          if (isOtherNonTip && isTTY && !yesFlag) {
            const choice = promptCrossSessionNonTipOnTty(picked.row);
            if (choice === "cancel") continue;
            if (choice === "attach-tip") {
              return await runAttachSession(picked.row.sessionId, model);
            }
            if (choice === "fork") {
              return await runBranchFork(picked.row.entryId, picked.row.sessionId);
            }
            return await runAttachSession(picked.row.sessionId, model, picked.row.entryId);
          }
          const navInsideTarget = isOtherNonTip ? picked.row.entryId : undefined;
          return await runAttachSession(picked.row.sessionId, model, navInsideTarget);
        }
      }

      case "branch": {
        const isTTY = Boolean(process.stdout.isTTY);
        const inPlaceFlag = rest.includes("--in-place") || rest.includes("-i");
        const yesFlag = rest.includes("--yes") || rest.includes("-y");
        const positional = rest.filter((a) => !["--in-place", "-i", "--yes", "-y"].includes(a));
        const op = positional[0] || "";
        const [msgResp, treeResp] = await Promise.all([
          rpc.request({ type: "get_branch_messages" }, 20_000),
          rpc.request({ type: "get_tree" }, 20_000).catch(() => null),
        ]);
        if (!msgResp.success) {
          process.stderr.write(`${RED}${msgResp.error || "Failed to load branch messages"}${RESET}\n`);
          return 1;
        }
        const treeRows = treeResp?.success
          ? flattenSessionTree(...Object.values(normalizeSessionTree(treeResp.data)) as [SessionTreeNode[], string | null])
          : undefined;
        const items = normalizeBranchMessages(msgResp.data, treeRows);
        if (items.length === 0) {
          process.stdout.write(`${DIM}No user messages to rewind to in this session.${RESET}\n`);
          return 0;
        }

        if (op === "list" || op === "ls" || (!isTTY && !op)) {
          for (const item of items) {
            process.stdout.write(`${formatBranchMessageRow(item, isTTY)}\n`);
          }
          return 0;
        }

        const executeRewind = async (item: BranchMessageItem, inPlace: boolean): Promise<number> => {
          if (inPlace) {
            const nav = await rpc!.request({ type: "navigate_tree", entryId: item.entryId }, 30_000);
            if (!nav.success) {
              process.stderr.write(`${RED}${nav.error || "In-place rewind failed"}${RESET}\n`);
              return 1;
            }
            const ndata = (nav.data || {}) as Record<string, unknown>;
            if (ndata.cancelled === true || ndata.aborted === true) {
              process.stderr.write(`${DIM}Rewind ${ndata.aborted === true ? "aborted" : "cancelled"}.${RESET}\n`);
              return 0;
            }
            const editorText = typeof ndata.editorText === "string" ? ndata.editorText : item.text;
            writeVars(stateFile, {
              OMP_ZSH_ACTION: "tree_nav",
              OMP_ZSH_TREE_MSG: `Rewound in-place to before #${item.index} (${item.entryId.slice(0, 8)}; old path kept in :tree).`,
              OMP_ZSH_PREFILL: editorText ? `: ${editorText}` : "",
            });
            return 0;
          }
          const br = await rpc!.request({ type: "branch", entryId: item.entryId }, 60_000);
          if (!br.success) {
            process.stderr.write(`${RED}${br.error || "Rewind failed"}${RESET}\n`);
            return 1;
          }
          const bdata = (br.data || {}) as Record<string, unknown>;
          if (bdata.cancelled === true) {
            process.stderr.write(`${DIM}Rewind cancelled.${RESET}\n`);
            return 0;
          }
          const st = await rpc!.request({ type: "get_state" }, 15_000);
          if (!st.success || !st.data || typeof st.data !== "object") {
            process.stderr.write(`${RED}Rewind succeeded but failed to read new session state.${RESET}\n`);
            return 1;
          }
          const sdata = st.data as Record<string, unknown>;
          const newId = typeof sdata.sessionId === "string" ? sdata.sessionId : "";
          const newFile =
            (typeof sdata.sessionFile === "string" && sdata.sessionFile) ||
            (newId ? findSessionFile(newId) || "" : "");
          const model = (newFile && readSessionModel(newFile)) || "";
          const title = typeof sdata.sessionName === "string" ? sdata.sessionName : "";
          const selectedText = typeof bdata.text === "string" ? bdata.text : item.text;
          writeVars(stateFile, {
            OMP_ZSH_ACTION: "branch_fork",
            OMP_ZSH_SESSION_ID: newId,
            OMP_ZSH_SESSION_FILE: newFile,
            OMP_ZSH_MODEL: model,
            OMP_ZSH_SESSION_TITLE: title,
            OMP_ZSH_PREFILL: selectedText ? `: ${selectedText}` : "",
          });
          return 0;
        };

        if (op) {
          const byIndex = /^#?(\d+)$/.exec(op);
          const match = byIndex
            ? items[Number(byIndex[1]) - 1]
            : items.find((m) => m.entryId === op) || items.find((m) => m.entryId.startsWith(op));
          if (match) {
            if (
              !inPlaceFlag &&
              isTTY &&
              !yesFlag &&
              !confirmNewSessionRewindOnTty({
                entryId: match.entryId,
                summary: match.text,
                sourceSessionId: sessionId,
                indexLabel: `#${match.index}`,
              })
            ) {
              process.stderr.write(`${DIM}Cancelled.${RESET}\n`);
              return 0;
            }
            return await executeRewind(match, inPlaceFlag);
          }
          if (!isTTY || !commandExists("fzf")) {
            process.stderr.write(`${RED}Message not found: ${op}${RESET}\n`);
            return 1;
          }
        }

        let branchQuery = positional.join(" ");
        while (true) {
          const picked = pickBranchMessageWithFzf(items, branchQuery);
          branchQuery = "";
          if (picked.action === "cancel") return 0;
          if (picked.action === "tree") {
            writeVars(stateFile, { OMP_ZSH_ACTION: "open_tree" });
            return 0;
          }
          if (!picked.item) return 0;
          const doInPlace = picked.action === "inplace" || inPlaceFlag;
          if (
            !doInPlace &&
            isTTY &&
            !yesFlag &&
            !confirmNewSessionRewindOnTty({
              entryId: picked.item.entryId,
              summary: picked.item.text,
              sourceSessionId: sessionId,
              indexLabel: `#${picked.item.index}`,
            })
          ) {
            continue;
          }
          return await executeRewind(picked.item, doInPlace);
        }
      }

      case "redo": {
        const parsedRedo = parseRedoArgs(rest);
        if (parsedRedo.error) {
          process.stderr.write(`${RED}${parsedRedo.error}${RESET}\n`);
          return 1;
        }
        const treeResp = await rpc.request({ type: "get_tree" }, 20_000);
        if (!treeResp.success) {
          process.stderr.write(`${RED}${treeResp.error || "Failed to load session tree"}${RESET}\n`);
          return 1;
        }
        const turns = getActiveBranchUserTurns(treeResp.data);
        if (turns.length === 0) {
          process.stdout.write(`${DIM}No user turn to redo on the active branch.${RESET}\n`);
          return 0;
        }
        if (parsedRedo.steps > turns.length) {
          process.stderr.write(
            `${RED}Cannot go back ${parsedRedo.steps} turns (only ${turns.length} user ${turns.length === 1 ? "turn" : "turns"} on active branch).${RESET}\n`,
          );
          return 1;
        }
        const target = turns[turns.length - parsedRedo.steps]!;
        const nav = await rpc.request({ type: "navigate_tree", entryId: target.entryId }, 30_000);
        if (!nav.success) {
          process.stderr.write(`${RED}${nav.error || "Redo navigation failed"}${RESET}\n`);
          return 1;
        }
        const ndata = (nav.data || {}) as Record<string, unknown>;
        if (ndata.cancelled === true || ndata.aborted === true) {
          process.stderr.write(`${DIM}Redo ${ndata.aborted === true ? "aborted" : "cancelled"}.${RESET}\n`);
          return 0;
        }
        const editorText = typeof ndata.editorText === "string" ? ndata.editorText : target.text;
        const turnLabel = parsedRedo.steps === 1 ? "1 turn" : `${parsedRedo.steps} turns`;
        writeVars(stateFile, {
          OMP_ZSH_ACTION: "redo",
          OMP_ZSH_TREE_MSG: `Went back ${turnLabel} in-place to before #${target.index} (${target.entryId.slice(0, 8)}; same session, no fork).`,
          OMP_ZSH_PREFILL: !parsedRedo.noPrefill && editorText ? `: ${editorText}` : "",
        });
        return 0;
      }

      case "btw": {
        const inv = parseBtwInvocation(rest);
        const isTTY = Boolean(process.stdout.isTTY);

        const fetchHistory = async (): Promise<BtwHistoryRecord[] | null> => {
          const hist = await rpc!.request({ type: "get_btw_history" }, 20_000);
          if (!hist.success) {
            process.stderr.write(`${RED}${hist.error || "Failed to load /btw history"}${RESET}\n`);
            return null;
          }
          return normalizeBtwRecords(hist.data);
        };

        if (inv.mode === "list") {
          const records = await fetchHistory();
          if (!records) return 1;
          process.stdout.write(formatBtwList(records, activeBtwId, isTTY));
          return 0;
        }

        if (inv.mode === "show") {
          const records = await fetchHistory();
          if (!records) return 1;
          if (records.length === 0) {
            process.stdout.write(`${DIM}No /btw history in this session.${RESET}\n`);
            return 0;
          }
          let rec: BtwHistoryRecord | undefined;
          if (inv.target) {
            const res = resolveBtwRecord(records, inv.target);
            if (!res.record) {
              process.stderr.write(`${RED}${res.error}${RESET}\n`);
              return 1;
            }
            rec = res.record;
          } else if (activeBtwId) {
            rec = records.find((r) => r.id === activeBtwId) || records[0];
          } else {
            rec = records[0];
          }
          process.stdout.write(formatBtwThread(rec, isTTY));
          return 0;
        }

        if (inv.mode === "select" && inv.target) {
          const records = await fetchHistory();
          if (!records) return 1;
          const res = resolveBtwRecord(records, inv.target);
          if (!res.record) {
            process.stderr.write(`${RED}${res.error}${RESET}\n`);
            return 1;
          }
          process.stdout.write(formatBtwThread(res.record, isTTY));
          writeVars(stateFile, {
            OMP_ZSH_BTW_ACTION: "select",
            OMP_ZSH_BTW_ID: res.record.id,
            OMP_ZSH_BTW_QUESTION: truncateText(res.record.question.replace(/\s+/g, " ").trim(), 60),
          });
          return 0;
        }

        if (inv.mode === "pick" || (inv.mode === "select" && !inv.target)) {
          const records = await fetchHistory();
          if (!records) return 1;
          // Close RPC before entering interactive fzf so no idle omp process lingers
          await rpc.close();
          rpc = null;
          if (records.length === 0) {
            process.stdout.write(`${DIM}No /btw history in this session.${RESET}\n`);
            return 0;
          }
          if (!isTTY || !commandExists("fzf")) {
            process.stdout.write(formatBtwList(records, activeBtwId, isTTY));
            return 0;
          }
          const picked = pickBtwWithFzf(records, activeBtwId);
          if (picked.action === "cancel") return 0;
          if (picked.action === "clear") {
            writeVars(stateFile, { OMP_ZSH_BTW_ACTION: "clear", OMP_ZSH_BTW_ID: "" });
            return 0;
          }
          if (picked.record) {
            process.stdout.write(formatBtwThread(picked.record, true));
            writeVars(stateFile, {
              OMP_ZSH_BTW_ACTION: picked.action,
              OMP_ZSH_BTW_ID: picked.record.id,
              OMP_ZSH_BTW_QUESTION: truncateText(picked.record.question.replace(/\s+/g, " ").trim(), 60),
            });
          }
          return 0;
        }

        if (inv.mode !== "ask" && inv.mode !== "followup") {
          return 1;
        }

        let targetRecordId: string | undefined;
        if (inv.mode === "followup") {
          if (inv.target) {
            const records = await fetchHistory();
            if (!records) return 1;
            const res = resolveBtwRecord(records, inv.target);
            if (!res.record) {
              process.stderr.write(`${RED}${res.error}${RESET}\n`);
              return 1;
            }
            targetRecordId = res.record.id;
          } else if (activeBtwId) {
            targetRecordId = activeBtwId;
          } else {
            const records = await fetchHistory();
            if (!records) return 1;
            if (records.length === 0) {
              process.stderr.write(
                `${RED}No /btw topic to follow up on. Start one with ':btw <question>'.${RESET}\n`,
              );
              return 1;
            }
            targetRecordId = records[0].id;
          }
        }

        const renderer = new StreamingMarkdownRenderer({ isTTY });
        let recordId = targetRecordId || "";
        let streamedAny = false;
        let sawRunning = false;
        let sawResponse = false;
        let pendingTerminal: BtwHistoryRecord | null = null;
        const terminalDeferred = Promise.withResolvers<BtwHistoryRecord>();

        const isTerminalStatus = (status: string) =>
          status === "complete" || status === "error" || status === "cancelled";

        const unsub = rpc.onEvent((frame) => {
          if (frame.type === "btw_delta") {
            if (!recordId || frame.recordId === recordId) {
              if (typeof frame.delta === "string") {
                const chunk = renderer.push(frame.delta);
                if (chunk) {
                  process.stdout.write(chunk);
                  streamedAny = true;
                }
              }
            }
          } else if (frame.type === "btw_record") {
            const rec = frame.record as BtwHistoryRecord | undefined;
            if (!rec) return;
            if (!recordId && typeof rec.id === "string") recordId = rec.id;
            if (recordId && rec.id !== recordId) return;
            const latest = getLatestBtwTurn(rec);
            const status = typeof latest.status === "string" ? latest.status : "";
            if (status === "running") {
              sawRunning = true;
              return;
            }
            if (isTerminalStatus(status)) {
              if (sawRunning || sawResponse) {
                terminalDeferred.resolve(rec);
              } else {
                pendingTerminal = rec;
              }
            }
          }
        });

        try {
          const payload: Record<string, unknown> = { type: "btw", question: inv.question };
          if (targetRecordId) payload.recordId = targetRecordId;
          const resp = await rpc.request(payload, 30_000);
          if (!resp.success) {
            process.stderr.write(`${RED}${resp.error || "/btw failed"}${RESET}\n`);
            return 1;
          }
          sawResponse = true;
          const respRec =
            resp.data && typeof resp.data === "object" && "record" in resp.data && resp.data.record && typeof resp.data.record === "object"
              ? (resp.data.record as BtwHistoryRecord)
              : undefined;
          if (respRec && typeof respRec.id === "string") recordId = respRec.id;
          if (pendingTerminal) {
            terminalDeferred.resolve(pendingTerminal);
          } else if (respRec && isTerminalStatus(getLatestBtwTurn(respRec).status)) {
            terminalDeferred.resolve(respRec);
          }

          const finalRec = await terminalDeferred.promise;
          const latestTurn = getLatestBtwTurn(finalRec);
          const tail = renderer.flush();
          if (tail) {
            process.stdout.write(tail);
            streamedAny = true;
          }
          if (!streamedAny && typeof latestTurn.answer === "string" && latestTurn.answer.trim()) {
            const full = renderer.push(`${latestTurn.answer}\n`) + renderer.flush();
            process.stdout.write(full);
          }
          if (latestTurn.status === "error") {
            const err = typeof latestTurn.error === "string" ? latestTurn.error : "/btw failed";
            process.stderr.write(`${RED}${err}${RESET}\n`);
            return 1;
          }
          if (latestTurn.status === "cancelled") {
            process.stderr.write(`${DIM}/btw cancelled.${RESET}\n`);
            return 130;
          }
          if (recordId) {
            writeVars(stateFile, {
              OMP_ZSH_BTW_ACTION: "set",
              OMP_ZSH_BTW_ID: recordId,
              OMP_ZSH_BTW_TURNS: String(getBtwTurnCount(finalRec)),
            });
          }
        } finally {
          unsub();
        }
        return 0;
      }

      case "context": {
        const [stResp, statsResp] = await Promise.all([
          rpc.request({ type: "get_state" }, 20_000),
          rpc.request({ type: "get_session_stats" }, 20_000).catch(() => null),
        ]);
        if (!stResp.success || !stResp.data || typeof stResp.data !== "object") {
          process.stderr.write(`${RED}${stResp.error || "Failed to inspect context"}${RESET}\n`);
          return 1;
        }
        const statsData =
          statsResp && statsResp.success && statsResp.data && typeof statsResp.data === "object"
            ? (statsResp.data as Record<string, unknown>)
            : undefined;
        process.stdout.write(
          formatContextReport(stResp.data as Record<string, unknown>, statsData),
        );
        return 0;
      }

      case "export-themes": {
        const argStr = rest.join(" ").trim();
        const msg = argStr ? `/export --themes ${argStr}` : "/export --themes";
        return await runSlashPrompt(rpc, msg);
      }

      case "todo": {
        const verb = rest[0];
        const list = verb === "list" || verb === "ls";
        if (verb && !list && verb !== "edit") return await runSlashPrompt(rpc, `/todo ${rest.join(" ")}`);

        const st = await rpc.request({ type: "get_state" }, 20_000);
        if (!st.success || !st.data || typeof st.data !== "object") {
          process.stderr.write(`${RED}${st.error || "Failed to read session todos"}${RESET}\n`);
          return 1;
        }
        const phases = normalizeTodoPhases((st.data as Record<string, unknown>).todoPhases);
        await rpc.close();
        rpc = null;

        const sendTodoPrompt = async (message: string): Promise<number> => {
          const actionRpc = await openRpcSession(rpcOpts);
          rpc = actionRpc;
          return await runSlashPrompt(actionRpc, message);
        };
        if (verb !== "edit") {
          const isTTY = Boolean(process.stdout.isTTY);
          const interactive = !list && isTTY && commandExists("fzf");
          if (!phases.some((phase) => phase.tasks.length > 0)) {
            process.stdout.write("No todos in this session.\n");
            if (interactive) process.stdout.write(`Use ${BOLD}:todo append <task>${RESET} to add one.\n`);
            return 0;
          }
          if (!interactive) {
            const rows = flattenTodoItems(phases);
            process.stdout.write(`${rows.map((row) => formatTodoRow(row, isTTY)).join("\n")}\n`);
            return 0;
          }
          const action = pickTodoWithFzf(phases);
          if (!action) return 0;
          if (action.kind === "prompt") return await sendTodoPrompt(action.message);
        }
        return await editTodos(phases, (file) => sendTodoPrompt(`/todo import ${file}`));
      }

      case "mcp":
        return await runSlashPrompt(rpc, rest.length ? `/mcp ${rest.join(" ")}` : "/mcp list");

      case "memory":
        return await runSlashPrompt(rpc, rest.length ? `/memory ${rest.join(" ")}` : "/memory stats");

      case "forget-approvals":
      case "fresh":
      case "trace":
      case "dirs":
        return await runSlashPrompt(rpc, `/${sub}`);
      case "reload-plugins": {
        const version = spawnSync("omp", ["--version"], { encoding: "utf8", timeout: 3_000 });
        const versionText = `${version.stdout ?? ""}\n${version.stderr ?? ""}`;
        return await runSlashPrompt(rpc, buildPluginReloadPrompt(versionText));
      }


      case "add-dir":
      case "remove-dir": {
        const rawDir = rest.join(" ").trim();
        const expandedDir =
          rawDir === "~"
            ? homedir()
            : rawDir.startsWith("~/")
              ? join(homedir(), rawDir.slice(2))
              : rawDir;
        const absDir = expandedDir ? resolve(process.cwd(), expandedDir) : "";
        return await runSlashPrompt(rpc, `/${sub} ${absDir}`);
      }

      case "changelog": {
        const msg = rest.length ? `/changelog ${rest.join(" ")}` : "/changelog";
        const res = await execSlashPrompt(rpc, msg, { captureOnly: true });
        if (res.output) {
          const renderer = new StreamingMarkdownRenderer({ isTTY: Boolean(process.stdout.isTTY) });
          process.stdout.write(renderer.push(res.output) + renderer.flush());
        }
        return res.code;
      }

      case "wt":
      case "move": {
        const branch = rest[0] || "";
        if (sub === "wt") {
          // Never let an unknown /wt turn into an ordinary model prompt.
          const available = await rpc.request({ type: "get_available_commands" }, 10_000);
          const commands = (available.data as { commands?: { name: string; source: string }[] })?.commands;
          if (!available.success || !Array.isArray(commands) || !commands.some(c => c.name === "wt" && c.source === "builtin")) {
            throw new Error("OMP does not expose native /wt over RPC. Use :wt add <path> instead.");
          }
          if (sessionId) {
            const state = await rpc.request({ type: "get_state" }, 10_000);
            if (!state.success || (state.data as { sessionId?: string })?.sessionId !== sessionId) {
              throw new Error("OMP did not resume the selected session. Worktree creation cancelled.");
            }
          }
        }
        const expanded = target === "~" ? homedir() : target.startsWith("~/") ? join(homedir(), target.slice(2)) : target;
        const res = await execSlashPrompt(rpc, sub === "wt" ? `/wt ${branch}`.trimEnd() : `/move ${resolve(expanded)}`);
        if (res.code !== 0) return res.code;
        // Local usage errors can accompany a successful RPC ACK. Hooks and
        // cleanup can also emit warnings before or after the move summary.
        const moved = sub === "wt"
          ? (await import("./worktrees.ts")).worktreeDestination(res.output, branch)
          : /^Moved to (\/.+)\.$/m.exec(res.output)?.[1];
        if (!moved) return 1;
        const destination = resolve(moved);
        let file: string | undefined;
        if (sessionId) {
          const st = await rpc.request({ type: "get_state" }, 15_000);
          const data = st.data as Record<string, unknown> | undefined;
          if (!st.success || data?.sessionId !== sessionId || typeof data.sessionFile !== "string" || !data.sessionFile) {
            throw new Error(st.error || "Could not verify the moved session.");
          }
          file = data.sessionFile;
          const header = readSessionHeader(file);
          if (header?.id !== sessionId || !header.cwd || resolve(header.cwd) !== destination) {
            throw new Error("The saved session does not match the worktree destination. Check :sessions before continuing.");
          }
        }
        writeVars(stateFile, { OMP_ZSH_SESSION_FILE: file, OMP_ZSH_MOVED_CWD: destination });
        return 0;
      }

      case "modelpreset": {
        const msg = rest.length ? `/modelpreset ${rest.join(" ")}` : "/modelpreset list";
        const res = await execSlashPrompt(rpc, msg);
        if (res.code !== 0) return res.code;
        const verb = rest[0]?.toLowerCase();
        const confirmation = verb === "switch" ? "Switched to preset "
          : verb === "save" ? "Saved model preset "
          : verb === "delete" ? "Deleted model preset " : undefined;
        if (!confirmation) return 0;
        // A rejected preset can arrive as command output alongside a successful RPC ack.
        if (!res.output.startsWith(confirmation)) return 1;
        if (!stateFile) return 0;
        if (verb === "switch") {
          const st = await rpc.request({ type: "get_state" }, 15_000);
          if (!st.success) {
            process.stderr.write(`${RED}${st.error || "Failed to read the switched model preset"}${RESET}\n`);
            return 1;
          }
          const data = st.data as Record<string, unknown> | undefined;
          const model = data?.model as Record<string, unknown> | undefined;
          const modelName = typeof model?.id === "string" && model.id
            ? (typeof model.provider === "string" && model.provider ? `${model.provider}/${model.id}` : model.id)
            : undefined;
          const thinking = data?.configuredThinkingLevel || data?.thinkingLevel;
          writeVars(stateFile, {
            OMP_ZSH_PRESET_ACTION: "switched",
            OMP_ZSH_PRESET_NAME: rest[1] || "",
            OMP_ZSH_CLEAR_OVERRIDE: "1",
            OMP_ZSH_MODEL: modelName && typeof thinking === "string" && !modelName.includes(":")
              ? `${modelName}:${thinking}` : modelName,
          });
        } else if (verb === "save" || verb === "delete") {
          writeVars(stateFile, {
            OMP_ZSH_PRESET_ACTION: verb === "save" ? "saved" : "deleted",
            OMP_ZSH_PRESET_NAME: rest[1] || "",
          });
        }
        return 0;
      }

      case "tools": {
        const query = rest.join(" ").trim();
        const isTTY = Boolean(process.stdout.isTTY);
        const [stResp, slashRes] = await Promise.all([
          rpc.request({ type: "get_state" }, 20_000).catch(() => null),
          execSlashPrompt(rpc, "/tools", { suppressError: true, captureOnly: true }),
        ]);
        await rpc.close();
        rpc = null;

        const stData =
          stResp && stResp.success && stResp.data && typeof stResp.data === "object"
            ? (stResp.data as Record<string, unknown>)
            : {};
        const tools = mergeToolDetails(stData, slashRes.output);

        if (tools.length === 0) {
          if (slashRes.hadOutput) {
            process.stdout.write(slashRes.output);
            return 0;
          }
          if (!stResp?.success) {
            const err = slashRes.error || stResp?.error || "Failed to list tools";
            process.stderr.write(`${RED}${err}${RESET}\n`);
            return 1;
          }
          process.stdout.write(`${isTTY ? DIM : ""}No tools available.${isTTY ? RESET : ""}\n`);
          return 0;
        }

        if (!isTTY || !commandExists("fzf")) {
          if (query) {
            const q = query.toLowerCase();
            const exact = tools.find((t) => t.name.toLowerCase() === q);
            if (exact) {
              process.stdout.write(formatToolDetail(exact, isTTY));
              return 0;
            }
            const filtered = tools.filter(
              (t) =>
                t.name.toLowerCase().includes(q) ||
                t.summary.toLowerCase().includes(q),
            );
            if (filtered.length === 0) {
              process.stderr.write(`${DIM}No tools matching "${query}".${RESET}\n`);
              return 1;
            }
            process.stdout.write(formatToolsTable(filtered, isTTY));
            return 0;
          }
          process.stdout.write(formatToolsTable(tools, isTTY));
          return 0;
        }

        const picked = pickToolWithFzf(tools, query || undefined);
        if (picked) {
          process.stdout.write(formatToolDetail(picked, true));
        }
        return 0;
      }

      case "login": {
        const isTTY = Boolean(process.stdout.isTTY);
        const query = rest.join(" ").trim();
        const provResp = await rpc.request({ type: "get_login_providers" }, 20_000);
        if (!provResp.success) {
          process.stderr.write(
            `${RED}${provResp.error || "Failed to list login providers"}${RESET}\n`,
          );
          return 1;
        }
        const providers = sortLoginProviders(normalizeLoginProviders(provResp.data));
        await rpc.close();
        rpc = null;

        const launchOmpLogin = (providerId: string): number => {
          const res = spawnSync("omp", ["login", providerId], { stdio: "inherit" });
          return typeof res.status === "number" ? res.status : 1;
        };

        if (query) {
          const q = query.toLowerCase();
          const exact = providers.find((p) => p.id.toLowerCase() === q);
          if (exact) {
            return launchOmpLogin(exact.id);
          }
          const matches = providers.filter(
            (p) =>
              p.id.toLowerCase().includes(q) ||
              (p.name ? p.name.toLowerCase().includes(q) : false),
          );
          if (matches.length === 0) {
            // Pass unknown explicit provider ID through to omp login for canonical handling
            return launchOmpLogin(query);
          }
          if (!isTTY || !commandExists("fzf")) {
            if (matches.length === 1) {
              return launchOmpLogin(matches[0].id);
            }
            const idWidth = Math.min(26, Math.max(10, ...matches.map((p) => p.id.length)));
            for (const p of matches) {
              process.stdout.write(`  ${formatLoginProviderRow(p, idWidth, isTTY)}\n`);
            }
            process.stderr.write(
              `${DIM}Multiple providers match "${query}". Specify one with: :login <provider>${RESET}\n`,
            );
            return 1;
          }
          const picked = pickLoginProviderWithFzf(providers, query);
          if (picked.action === "cancel" || !picked.provider) return 0;
          if (picked.action === "logout") {
            rpc = await openRpcSession({ noSession: true });
            return await runLogoutFlow(rpc, picked.provider.id, isTTY);
          }
          return launchOmpLogin(picked.provider.id);
        }

        if (providers.length === 0) {
          process.stdout.write(`${DIM}No login providers available.${RESET}\n`);
          return 0;
        }

        if (!isTTY || !commandExists("fzf")) {
          const idWidth = Math.min(26, Math.max(10, ...providers.map((p) => p.id.length)));
          for (const p of providers) {
            process.stdout.write(`  ${formatLoginProviderRow(p, idWidth, isTTY)}\n`);
          }
          process.stderr.write(`${DIM}Run ':login <provider>' to authenticate.${RESET}\n`);
          return 0;
        }

        const picked = pickLoginProviderWithFzf(providers);
        if (picked.action === "cancel" || !picked.provider) return 0;
        if (picked.action === "logout") {
          rpc = await openRpcSession({ noSession: true });
          return await runLogoutFlow(rpc, picked.provider.id, isTTY);
        }
        return launchOmpLogin(picked.provider.id);
      }

      case "logout": {
        const isTTY = Boolean(process.stdout.isTTY);
        return await runLogoutFlow(rpc, rest.join(" ").trim(), isTTY);
      }

      default:
        process.stderr.write(`${RED}Unknown rpc-cmd subcommand: ${sub}${RESET}\n`);
        return 1;
    }
  } catch (err) {
    process.stderr.write(`${RED}${err instanceof Error ? err.message : String(err)}${RESET}\n`);
    return 1;
  } finally {
    if (rpc) await rpc.close();
  }
}

if (import.meta.main) {
  const code = await main();
  process.exit(code);
}
