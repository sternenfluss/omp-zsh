import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RpcExtensionUIRequest, RpcExtensionUIResponse, RpcImageContent } from "../rpc-ui.ts";

export type TodoStatus = "pending" | "in_progress" | "completed" | "abandoned";

export interface TodoItem {
  content: string;
  status: TodoStatus;
  details?: string;
  notes?: string[];
}

export interface TodoPhase {
  name: string;
  tasks: TodoItem[];
}

export interface TodoCompletionTransition {
  phase: string;
  content: string;
}

export interface QueuedMessagesSnapshot {
  steering: string[];
  followUp: string[];
  liveSteered: number;
}

export interface SubagentEntry {
  id: string;
  index: number;
  agent: string;
  description?: string;
  status: "running" | "completed" | "error" | "aborted" | string;
  task?: string;
  currentTool?: string;
  lastUpdate: number;
}

export interface ActivityEntry {
  ts: number;
  kind: "tool_start" | "tool_end" | "todo" | "subagent" | "notify" | "btw" | "error" | "info";
  text: string;
  isError?: boolean;
}

export interface BtwLiveState {
  recordId: string;
  question: string;
  answer: string;
  status: "started" | "streaming" | "complete" | "cancelled" | "error";
  updatedAt: number;
}

export interface ParkedUiRequestSummary {
  id: string;
  method: string;
  title?: string;
  message?: string;
  claimedByClientId?: string;
  parkedAt: number;
}
export interface TanWorkerSummary {
  id: string;
  prompt: string;
  status: "running" | "completed" | "failed" | "cancelled";
  startedAt: number;
  endedAt?: number;
  sessionId?: string;
  sessionFile?: string;
  outputTail: string;
  error?: string;
}

export interface OrchestrationSummary {
  kind: "ralph" | "goal" | "ulw-execute" | "autoresearch" | "hyperplan";
  id: string;
  status: "running" | "verifying" | "paused" | "completed" | "stopped" | "max_iterations" | "failed";
  objective: string;
  iteration: number;
  maxIterations: number;
  planSlug?: string;
  planDone?: number;
  planTotal?: number;
}

export type DaemonRunStatus = "idle" | "running" | "tui_lease";

export interface DaemonSnapshot {
  daemonPid: number;
  shellPid: number;
  status: DaemonRunStatus;
  /** Live RPC state only. Reopening a transcript does not restore plan mode. */
  planModeEnabled?: boolean;
  sessionId?: string;
  sessionFile?: string;
  model?: string;
  thinking?: string;
  cwd: string;
  turnStartedAt?: number;
  activePromptId?: string;
  activityLabel: string;
  activityItalic: boolean;
  todoPhases: TodoPhase[];
  todoDone: number;
  todoTotal: number;
  todoActive?: string;
  queuedMessages: QueuedMessagesSnapshot;
  subagents: SubagentEntry[];
  pendingApprovals: ParkedUiRequestSummary[];
  recentActivity: ActivityEntry[];
  btw?: BtwLiveState;
  hudPaneId?: string;
  streamTail: string[];
  tanWorkers?: TanWorkerSummary[];
  orchestration?: OrchestrationSummary;
  updatedAt: number;
}

export interface DaemonTarget {
  planModeEnabled?: boolean;
  sessionId?: string;
  sessionFile?: string;
  promptId?: string;
  orchestrationId?: string;
}

export function targetFromSnapshot(snapshot?: DaemonSnapshot): DaemonTarget | undefined {
  if (!snapshot) return undefined;
  return {
    planModeEnabled: snapshot.planModeEnabled,
    sessionId: snapshot.sessionId ?? "",
    sessionFile: snapshot.sessionFile ?? "",
    promptId: snapshot.activePromptId ?? "",
    orchestrationId: snapshot.orchestration?.id ?? "",
  };
}

export interface OmpSpawnOptions {
  /** Per-turn retry policy. Not an OMP flag or part of the child signature. */
  fallbackModels?: string[];
  teamTools?: boolean;
  kibitzer?: boolean;
  predictNext?: boolean;
  cwd?: string;
  sessionId?: string;
  model?: string;
  thinking?: string;
  approvalMode?: string;
  tools?: string;
  skills?: string;
  serviceTier?: string;
  addDirs?: string[];
  systemPrompt?: string;
  appendSystemPrompt?: string;
  allowHome?: boolean;
  advisor?: boolean;
  prewalk?: boolean;
  prewalkInto?: string;
  planYolo?: boolean;
  planYoloInto?: string;
  /** Optional terminal context XML or env overrides for term-context-ext */
  termContextEnv?: Record<string, string>;
  /** Optional scrollback env override (`OMP_ZSH_SCROLLBACK`, `OMP_ZSH_SCROLLBACK_BACKEND`, etc.) */
  scrollbackEnv?: Record<string, string>;
}

export function isNativePlanPrompt(message: string): boolean {
  return /^\/plan(?:[\s:]|$)/.test(message);
}

export type DaemonClientRequest =
  | { reqId: string; type: "ping" }
  | { reqId: string; type: "get_snapshot" }
  | { reqId: string; type: "plan_status"; sessionId?: string }
  | { reqId: string; type: "cancel_hyperplan" }
  | { reqId: string; type: "subscribe"; replay?: boolean; role?: "attach" | "hud" | "watch" | "approve" }
  | { reqId: string; type: "unsubscribe" }
  | {
      reqId: string;
      type: "submit";
      prompt: string;
      images?: RpcImageContent[];
      spawn?: OmpSpawnOptions;
      target?: DaemonTarget;
    }
  | { reqId: string; type: "steer"; message: string; images?: RpcImageContent[]; target?: DaemonTarget }
  | { reqId: string; type: "follow_up"; message: string; images?: RpcImageContent[]; target?: DaemonTarget }
  | { reqId: string; type: "remove_queued_message"; message: string; queue: "steering" | "followUp"; target?: DaemonTarget }
  | { reqId: string; type: "promote_queued_message"; message: string; target?: DaemonTarget }
  | { reqId: string; type: "abort"; target?: DaemonTarget }
  | { reqId: string; type: "abort_and_prompt"; message: string; images?: RpcImageContent[] }
  | { reqId: string; type: "btw"; question: string; recordId?: string; target?: DaemonTarget }
  | { reqId: string; type: "btw_cancel"; recordId?: string }
  | { reqId: string; type: "set_todos"; phases: TodoPhase[]; target?: DaemonTarget }
  | { reqId: string; type: "get_subagents" }
  | { reqId: string; type: "steer_subagent"; subagentId: string; message: string; target?: DaemonTarget }
  | { reqId: string; type: "cancel_subagent"; subagentId: string; target?: DaemonTarget }
  | { reqId: string; type: "get_subagent_messages"; subagentId?: string; sessionFile?: string; fromByte?: number }
  | {
      reqId: string;
      type: "goal";
      op: "get" | "create" | "resume" | "pause" | "drop";
      objective?: string;
      tokenBudget?: number;
      spawn?: OmpSpawnOptions;
      target?: DaemonTarget;
    }
  | { reqId: string; type: "team"; action: string; args: Record<string, unknown>; cwd: string; sessionId?: string; token?: string; runId?: string; model?: string }
  | { reqId: string; type: "predict"; kind: "word" | "feedback" | "next" | "intent"; text: string; cwd: string; sessionId?: string; suggestion?: string; accepted?: boolean }
  | { reqId: string; type: "hyperplan"; target: DaemonTarget; cwd: string; topic: string; slug?: string; model?: string; maxReviews?: number; sessionId?: string; sessionFile?: string }
  | { reqId: string; type: "tan_spawn"; prompt: string; cwd?: string; model?: string; agent?: string }
  | { reqId: string; type: "tan_list" }
  | { reqId: string; type: "tan_show"; workerId: string }
  | { reqId: string; type: "tan_steer"; workerId: string; message: string }
  | { reqId: string; type: "tan_inject"; workerId: string; target?: DaemonTarget }
  | { reqId: string; type: "tan_cancel"; workerId: string }
  | {
      reqId: string;
      type: "orch_start";
      kind: "ralph" | "ulw-execute";
      objective?: string;
      planSlug?: string;
      completionPromise?: string;
      maxIterations?: number;
      verifyGate?: boolean;
      includeQa?: boolean;
      checkCommands?: string[];
      worktreePath?: string | boolean;
      makePr?: boolean;
      ship?: boolean;
      model?: string;
      cwd?: string;
      target?: DaemonTarget;
    }
  | { reqId: string; type: "orch_status" }
  | { reqId: string; type: "orch_stop"; reason?: string; workflowId?: string; target?: DaemonTarget }
  | { reqId: string; type: "ui_list" }
  | { reqId: string; type: "ui_claim"; requestId: string }
  | { reqId: string; type: "ui_release"; requestId: string }
  | { reqId: string; type: "ui_response"; requestId: string; response: RpcExtensionUIResponse }
  | { reqId: string; type: "set_hud_pane"; paneId?: string }
  | { reqId: string; type: "release_lease"; force?: boolean; target?: DaemonTarget }
  | {
      reqId: string;
      type: "acquire_lease";
      sessionId?: string;
      sessionFile?: string;
      model?: string;
      cwd?: string;
      target?: DaemonTarget;
    }
  | { reqId: string; type: "sync_session"; sessionId?: string; sessionFile?: string; model?: string; cwd?: string; target?: DaemonTarget }
  | { reqId: string; type: "handoff"; local?: boolean; customInstructions?: string; spawn?: OmpSpawnOptions; target?: DaemonTarget }
  | { reqId: string; type: "abort_compaction"; target?: DaemonTarget }
  | { reqId: string; type: "shutdown" };

export type DaemonServerFrame =
  | { type: "response"; reqId: string; ok: true; data?: Record<string, unknown> }
  | { type: "response"; reqId: string; ok: false; error: string; code?: string }
  | { type: "prediction_pending" }
  | { type: "prediction_clear" }
  | { type: "snapshot"; snapshot: DaemonSnapshot }
  | { type: "rpc_event"; event: Record<string, unknown>; replay?: boolean }
  | { type: "state_update"; snapshot: DaemonSnapshot }
  | { type: "ui_request_parked"; request: RpcExtensionUIRequest; pendingCount: number }
  | { type: "ui_request_claimed"; requestId: string; claimedByClientId: string }
  | { type: "ui_request_resolved"; requestId: string; pendingCount: number }
  | { type: "ui_request_cancelled"; requestId: string; pendingCount: number }
  | { type: "turn_started"; promptId: string; turnStartedAt: number }
  | {
      type: "turn_ended";
      promptId?: string;
      status: "completed" | "aborted" | "error";
      error?: string;
      sessionSettled: boolean;
      predictionPending?: boolean;
      sessionId?: string;
      sessionFile?: string;
      model?: string;
    }
  | { type: "daemon_shutdown"; reason: string };

export function getDaemonDir(env: Record<string, string | undefined> = process.env): string {
  const override = env.OMP_ZSH_DAEMON_DIR?.trim();
  if (override) return override;
  const xdg = env.XDG_RUNTIME_DIR?.trim();
  if (xdg) return join(xdg, "omp-zsh");
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  return join(env.TMPDIR?.trim() || tmpdir(), `omp-zsh-${uid}`);
}

export function ensureDaemonDir(env: Record<string, string | undefined> = process.env): string {
  const dir = getDaemonDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function getDaemonSocketPath(
  shellPid: number | string,
  env: Record<string, string | undefined> = process.env,
): string {
  return join(getDaemonDir(env), `shell-${shellPid}.sock`);
}

export function getDaemonStatusPath(
  shellPid: number | string,
  env: Record<string, string | undefined> = process.env,
): string {
  return join(getDaemonDir(env), `shell-${shellPid}.status`);
}

export function getDaemonLogPath(
  shellPid: number | string,
  env: Record<string, string | undefined> = process.env,
): string {
  return join(getDaemonDir(env), `shell-${shellPid}.log`);
}

function sanitizeStatusValue(value: string | undefined): string {
  if (!value) return "";
  return value.replace(/[\r\n\t]+/g, " ").trim();
}

/**
 * Serializes daemon state into a flat `key=value` file optimized for ~1ms POSIX `sh`
 * reads by `bin/omp-starship-model` (zero forks, no JSON parser needed).
 */
export function formatStatusFile(snapshot: DaemonSnapshot): string {
  const subagentsRunning = snapshot.subagents.filter((s) => s.status === "running").length;
  const tanRunning = (snapshot.tanWorkers || []).filter((w) => w.status === "running").length;
  const orch = snapshot.orchestration;
  let orchLabel = "";
  if (orch && (orch.status === "running" || orch.status === "verifying")) {
    if (orch.kind === "ulw-execute" && typeof orch.planTotal === "number" && orch.planTotal > 0) {
      orchLabel = `${orch.planSlug || "plan"} ${orch.planDone ?? 0}/${orch.planTotal}`;
    } else if (orch.kind === "goal") {
      orchLabel = "goal";
    } else {
      orchLabel = `${orch.iteration}/${orch.maxIterations}`;
    }
  }
  const lines = [
    `version=1`,
    `daemon_pid=${snapshot.daemonPid}`,
    `shell_pid=${snapshot.shellPid}`,
    `status=${snapshot.status}`,
    `session_id=${sanitizeStatusValue(snapshot.sessionId)}`,
    `session_file=${sanitizeStatusValue(snapshot.sessionFile)}`,
    `model=${sanitizeStatusValue(snapshot.model)}`,
    `thinking=${sanitizeStatusValue(snapshot.thinking)}`,
    `todo_done=${snapshot.todoDone}`,
    `todo_total=${snapshot.todoTotal}`,
    `todo_active=${sanitizeStatusValue(snapshot.todoActive)}`,
    `queue_steering=${snapshot.queuedMessages.steering.length}`,
    `queue_followup=${snapshot.queuedMessages.followUp.length}`,
    `subagents_running=${subagentsRunning}`,
    `tan_running=${tanRunning}`,
    `orch_kind=${sanitizeStatusValue(orch && (orch.status === "running" || orch.status === "verifying") ? orch.kind : "")}`,
    `orch_status=${sanitizeStatusValue(orch?.status)}`,
    `orch_label=${sanitizeStatusValue(orchLabel)}`,
    `pending_approvals=${snapshot.pendingApprovals.length}`,
    `hud_pane=${sanitizeStatusValue(snapshot.hudPaneId)}`,
    `updated_at=${Math.floor(snapshot.updatedAt / 1000)}`,
  ];
  return `${lines.join("\n")}\n`;
}

export function parseStatusFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const idx = rawLine.indexOf("=");
    if (idx <= 0) continue;
    out[rawLine.slice(0, idx)] = rawLine.slice(idx + 1);
  }
  return out;
}

export function encodeFrame(frame: object): string {
  return `${JSON.stringify(frame)}\n`;
}

// These values are read once by the extension host. An empty client snapshot
// explicitly removes inherited targets left over from daemon startup.
export const SCROLLBACK_ENV_KEYS = [
  "OMP_ZSH_SCROLLBACK", "OMP_ZSH_SCROLLBACK_BACKEND", "OMP_ZSH_SCROLLBACK_MAX_LINES", "OMP_ZSH_SCROLLBACK_MAX_BYTES",
  "TMUX", "TMUX_PANE", "ZELLIJ", "ZELLIJ_SESSION_NAME", "ZELLIJ_PANE_ID", "KITTY_WINDOW_ID", "KITTY_LISTEN_ON",
  "WEZTERM_PANE", "WEZTERM_UNIX_SOCKET", "ITERM_SESSION_ID",
] as const;

/**
 * Computes a deterministic signature for structural `omp --mode rpc` spawn flags.
 * When this signature matches across consecutive prompts, the resident RPC child
 * is reused directly (<50ms warm turn latency).
 */
export function computeSpawnSignature(opts: OmpSpawnOptions): string {
  const normalized = {
    cwd: opts.cwd || "",
    approvalMode: opts.approvalMode || "",
    tools: opts.tools || "",
    skills: opts.skills || "",
    addDirs: [...(opts.addDirs || [])].filter(Boolean).sort(),
    systemPrompt: opts.systemPrompt || "",
    appendSystemPrompt: opts.appendSystemPrompt || "",
    allowHome: Boolean(opts.allowHome),
    advisor: Boolean(opts.advisor),
    prewalk: Boolean(opts.prewalk),
    prewalkInto: opts.prewalkInto || "",
    planYolo: Boolean(opts.planYolo),
    planYoloInto: opts.planYoloInto || "",
    teamTools: Boolean(opts.teamTools),
    predictNext: Boolean(opts.predictNext),
    scrollback: opts.scrollbackEnv && SCROLLBACK_ENV_KEYS.map(key => opts.scrollbackEnv![key] || ""),
  };
  return JSON.stringify(normalized);
}
