import type {
  ActivityEntry,
  BtwLiveState,
  DaemonRunStatus,
  DaemonSnapshot,
  OrchestrationSummary,
  ParkedUiRequestSummary,
  QueuedMessagesSnapshot,
  SubagentEntry,
  TanWorkerSummary,
  TodoCompletionTransition,
  TodoItem,
  TodoPhase,
  TodoStatus,
} from "./protocol.ts";

const TODO_DESCRIPTION_MIN_OVERLAP = 6;
const MAX_RECENT_ACTIVITY = 40;
const MAX_STREAM_TAIL_LINES = 80;
const MAX_REPLAY_EVENTS = 250;

const VALID_TODO_STATUSES: Record<string, TodoStatus> = {
  pending: "pending",
  in_progress: "in_progress",
  completed: "completed",
  abandoned: "abandoned",
};

function normalizeForTodoMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Mirrors upstream omp's `todoMatchesAnyDescription` so pending todos being
 * executed by live subagents light up identically in the HUD.
 */
export function todoMatchesAnyDescription(content: string, descriptions: readonly string[]): boolean {
  const target = normalizeForTodoMatch(content);
  if (!target) return false;
  for (const desc of descriptions) {
    const candidate = normalizeForTodoMatch(desc);
    if (!candidate) continue;
    if (target === candidate) return true;
    if (target.length >= TODO_DESCRIPTION_MIN_OVERLAP && candidate.includes(target)) return true;
    if (candidate.length >= TODO_DESCRIPTION_MIN_OVERLAP && target.includes(candidate)) return true;
  }
  return false;
}

export function isClosedTodo<T extends { status: TodoStatus }>(task: T): boolean {
  return task.status === "completed" || task.status === "abandoned";
}

export function isActiveTodo<T extends { status: TodoStatus }>(
  task: T,
  isMatched: (task: T) => boolean,
): boolean {
  return task.status === "in_progress" || (task.status === "pending" && isMatched(task));
}

export interface CollapsedTodoSelection<T> {
  items: T[];
  summary: string;
}

/**
 * Walking-viewport selection matching upstream `selectCollapsedTodos`:
 * keeps 1 closed lead item above active + upcoming pending rows within `cap`.
 */
export function selectCollapsedTodos<T extends { status: TodoStatus }>(
  tasks: T[],
  isMatched: (task: T) => boolean,
  cap: number,
): CollapsedTodoSelection<T> {
  const selectWithinCap = (base: T[]): CollapsedTodoSelection<T> => {
    if (base.length <= cap + 1) return { items: base, summary: "" };
    const active = base.filter((t) => isActiveTodo(t, isMatched));
    if (active.length > cap) {
      const hiddenActive = active.length - cap;
      return {
        items: active.slice(0, cap),
        summary: `… ${hiddenActive} more active ${hiddenActive === 1 ? "todo" : "todos"}`,
      };
    }
    const firstActiveIdx = active.length > 0 ? base.indexOf(active[0]) : 0;
    const fill: T[] = [];
    for (let i = firstActiveIdx; i < base.length && active.length + fill.length < cap; i++) {
      const task = base[i];
      if (isActiveTodo(task, isMatched)) continue;
      fill.push(task);
    }
    const items = [...active, ...fill];
    const hidden = base.length - items.length;
    return {
      items,
      summary: hidden > 0 ? `… ${hidden} more ${hidden === 1 ? "todo" : "todos"}` : "",
    };
  };

  const open = tasks.filter((t) => !isClosedTodo(t));
  if (open.length === 0) return selectWithinCap(tasks);
  const lead = tasks.filter(isClosedTodo).slice(-1);
  const selected = selectWithinCap(open);
  return { items: [...lead, ...selected.items], summary: selected.summary };
}

export function normalizeTodoPhases(raw: unknown): TodoPhase[] {
  if (!Array.isArray(raw)) return [];
  const phases: TodoPhase[] = [];
  for (const p of raw) {
    if (!p || typeof p !== "object") continue;
    const rec = p as Record<string, unknown>;
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "Tasks";
    const rawTasks = Array.isArray(rec.tasks) ? rec.tasks : [];
    const tasks: TodoItem[] = [];
    for (const t of rawTasks) {
      if (!t || typeof t !== "object") continue;
      const trec = t as Record<string, unknown>;
      const content = typeof trec.content === "string" ? trec.content.trim() : "";
      if (!content) continue;
      const status =
        typeof trec.status === "string" && VALID_TODO_STATUSES[trec.status]
          ? VALID_TODO_STATUSES[trec.status]
          : "pending";
      const item: TodoItem = { content, status };
      if (typeof trec.details === "string" && trec.details.trim()) {
        item.details = trec.details;
      }
      if (Array.isArray(trec.notes)) {
        item.notes = trec.notes.filter((n): n is string => typeof n === "string");
      }
      tasks.push(item);
    }
    phases.push({ name, tasks });
  }
  return phases;
}

export function summarizeTodos(
  phases: readonly TodoPhase[],
  runningSubagentDescriptions: readonly string[] = [],
): { done: number; total: number; active?: string; hasOpen: boolean } {
  let done = 0;
  let total = 0;
  let inProgress: string | undefined;
  let subagentMatched: string | undefined;
  let firstPending: string | undefined;

  for (const phase of phases) {
    for (const task of phase.tasks) {
      total++;
      if (isClosedTodo(task)) {
        done++;
      } else if (task.status === "in_progress") {
        if (!inProgress) inProgress = task.content;
      } else if (task.status === "pending") {
        if (!subagentMatched && runningSubagentDescriptions.length > 0 && todoMatchesAnyDescription(task.content, runningSubagentDescriptions)) {
          subagentMatched = task.content;
        }
        if (!firstPending) firstPending = task.content;
      }
    }
  }

  return {
    done,
    total,
    active: inProgress || subagentMatched || firstPending,
    hasOpen: done < total,
  };
}

export function summarizeToolArgs(toolName: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const rec = args as Record<string, unknown>;
  const pick =
    rec.toolSummary ??
    rec.i ??
    rec.command ??
    rec.path ??
    rec.pattern ??
    rec.query ??
    rec.url;
  if (typeof pick === "string" && pick.trim()) {
    const oneLine = pick.replace(/\s+/g, " ").trim();
    return oneLine.length > 72 ? `${oneLine.slice(0, 71)}…` : oneLine;
  }
  return toolName ? "" : "";
}

function formatModelFromState(data: Record<string, unknown>): { model?: string; thinking?: string } {
  const modelObj = data.model as Record<string, unknown> | undefined;
  let model: string | undefined;
  if (modelObj && typeof modelObj.id === "string" && modelObj.id) {
    model =
      typeof modelObj.provider === "string" && modelObj.provider
        ? `${modelObj.provider}/${modelObj.id}`
        : modelObj.id;
  }
  const thinking =
    (typeof data.configuredThinkingLevel === "string" && data.configuredThinkingLevel) ||
    (typeof data.thinkingLevel === "string" && data.thinkingLevel) ||
    undefined;
  return { model, thinking };
}

export interface StateProjectionResult {
  changed: boolean;
  todosChanged: boolean;
  completedTasks?: TodoCompletionTransition[];
  statusFileDirty: boolean;
}

/**
 * Pure state store owned by `omp-zshd`, projecting upstream `omp --mode rpc`
 * frames into a compact snapshot shared by HUDs, Starship `.status`, and attach clients.
 */
export class DaemonStateStore {
  private snapshot: DaemonSnapshot;
  private streamPartialLine = "";
  private thinkingBuf = "";
  private replayEvents: Array<Record<string, unknown>> = [];
  private promptResultSeen = false;
  constructor(opts: { daemonPid: number; shellPid: number; cwd: string }) {
    this.snapshot = {
      daemonPid: opts.daemonPid,
      shellPid: opts.shellPid,
      status: "idle",
      planModeEnabled: false,
      cwd: opts.cwd,
      activityLabel: "Idle",
      activityItalic: false,
      todoPhases: [],
      todoDone: 0,
      todoTotal: 0,
      queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
      subagents: [],
      pendingApprovals: [],
      recentActivity: [],
      streamTail: [],
      tanWorkers: [],
      updatedAt: Date.now(),
    };
  }

  getSnapshot(): DaemonSnapshot {
    return {
      ...this.snapshot,
      todoPhases: this.snapshot.todoPhases.map((p) => ({
        name: p.name,
        tasks: p.tasks.map((t) => ({ ...t, notes: t.notes ? [...t.notes] : undefined })),
      })),
      queuedMessages: {
        steering: [...this.snapshot.queuedMessages.steering],
        followUp: [...this.snapshot.queuedMessages.followUp],
        liveSteered: this.snapshot.queuedMessages.liveSteered,
      },
      subagents: this.snapshot.subagents.map((s) => ({ ...s })),
      pendingApprovals: this.snapshot.pendingApprovals.map((a) => ({ ...a })),
      recentActivity: this.snapshot.recentActivity.map((e) => ({ ...e })),
      btw: this.snapshot.btw ? { ...this.snapshot.btw } : undefined,
      streamTail: [...this.snapshot.streamTail],
      tanWorkers: (this.snapshot.tanWorkers || []).map((w) => ({ ...w })),
      orchestration: this.snapshot.orchestration ? { ...this.snapshot.orchestration } : undefined,
    };
  }

  getReplayEvents(): Array<Record<string, unknown>> {
    return [...this.replayEvents];
  }

  pushReplayEvent(frame: Record<string, unknown>): void {
    this.replayEvents.push(frame);
    if (this.replayEvents.length > MAX_REPLAY_EVENTS) {
      this.replayEvents.splice(0, this.replayEvents.length - MAX_REPLAY_EVENTS);
    }
  }

  clearReplayForNewTurn(): void {
    this.replayEvents = [];
    this.streamPartialLine = "";
    this.snapshot.streamTail = [];
    this.thinkingBuf = "";
  }

  setStatus(status: DaemonRunStatus, activePromptId?: string): void {
    this.snapshot.status = status;
    if (status === "running") {
      this.snapshot.turnStartedAt = Date.now();
      this.snapshot.activePromptId = activePromptId;
      this.promptResultSeen = false;
      this.snapshot.activityLabel = "Working...";
      this.snapshot.activityItalic = false;
    } else {
      this.snapshot.turnStartedAt = undefined;
      this.snapshot.activePromptId = undefined;
      this.promptResultSeen = false;
      this.snapshot.activityLabel = status === "tui_lease" ? "Handed off to :tui" : "Idle";
      this.snapshot.activityItalic = false;
    }
    this.snapshot.updatedAt = Date.now();
  }

  setActivity(label: string, italic = false): void {
    this.snapshot.activityLabel = label;
    this.snapshot.activityItalic = italic;
    this.snapshot.updatedAt = Date.now();
  }

  setSessionMeta(meta: { sessionId?: string; sessionFile?: string; model?: string; thinking?: string; cwd?: string }): void {
    if (meta.sessionId !== undefined && this.snapshot.sessionId !== meta.sessionId) {
      this.snapshot.sessionId = meta.sessionId || undefined;
      this.snapshot.planModeEnabled = false;
    }
    if (meta.sessionFile !== undefined) this.snapshot.sessionFile = meta.sessionFile || undefined;
    if (meta.model !== undefined) this.snapshot.model = meta.model || undefined;
    if (meta.thinking !== undefined) this.snapshot.thinking = meta.thinking || undefined;
    if (meta.cwd !== undefined && meta.cwd) this.snapshot.cwd = meta.cwd;
    this.snapshot.updatedAt = Date.now();
  }

  clearPlanMode(): void {
    this.snapshot.planModeEnabled = false;
    this.snapshot.updatedAt = Date.now();
  }

  setHudPaneId(paneId?: string): void {
    this.snapshot.hudPaneId = paneId || undefined;
    this.snapshot.updatedAt = Date.now();
  }

  setPendingApprovals(pending: ParkedUiRequestSummary[]): void {
    this.snapshot.pendingApprovals = pending.map((p) => ({ ...p }));
    this.snapshot.updatedAt = Date.now();
  }
  setTanWorkers(workers: TanWorkerSummary[]): void {
    this.snapshot.tanWorkers = workers.map((w) => ({ ...w }));
    this.snapshot.updatedAt = Date.now();
  }

  setOrchestration(orch: OrchestrationSummary | undefined): void {
    this.snapshot.orchestration = orch ? { ...orch } : undefined;
    this.snapshot.updatedAt = Date.now();
  }

  resetForNewSession(cwd?: string): void {
    this.snapshot.sessionId = undefined;
    this.snapshot.planModeEnabled = false;
    this.snapshot.sessionFile = undefined;
    this.snapshot.model = undefined;
    this.snapshot.thinking = undefined;
    this.snapshot.orchestration = undefined;
    this.thinkingBuf = "";
    this.snapshot.todoPhases = [];
    this.snapshot.todoDone = 0;
    this.snapshot.todoTotal = 0;
    this.snapshot.todoActive = undefined;
    this.snapshot.queuedMessages = { steering: [], followUp: [], liveSteered: 0 };
    this.snapshot.subagents = [];
    this.snapshot.recentActivity = [];
    this.snapshot.btw = undefined;
    this.snapshot.streamTail = [];
    this.replayEvents = [];
    this.streamPartialLine = "";
    if (cwd) this.snapshot.cwd = cwd;
    this.snapshot.updatedAt = Date.now();
  }

  private pushActivity(entry: Omit<ActivityEntry, "ts">): void {
    this.snapshot.recentActivity.push({ ...entry, ts: Date.now() });
    if (this.snapshot.recentActivity.length > MAX_RECENT_ACTIVITY) {
      this.snapshot.recentActivity.splice(0, this.snapshot.recentActivity.length - MAX_RECENT_ACTIVITY);
    }
  }

  private appendStreamText(delta: string): void {
    const combined = this.streamPartialLine + delta;
    const parts = combined.split("\n");
    this.streamPartialLine = parts.pop() ?? "";
    for (const line of parts) {
      this.snapshot.streamTail.push(line);
    }
    if (this.snapshot.streamTail.length > MAX_STREAM_TAIL_LINES) {
      this.snapshot.streamTail.splice(0, this.snapshot.streamTail.length - MAX_STREAM_TAIL_LINES);
    }
  }

  private refreshTodoSummary(): void {
    const runningDescs = this.snapshot.subagents
      .filter((s) => s.status === "running")
      .map((s) => s.description || s.task || s.agent)
      .filter((v): v is string => Boolean(v));
    const summary = summarizeTodos(this.snapshot.todoPhases, runningDescs);
    this.snapshot.todoDone = summary.done;
    this.snapshot.todoTotal = summary.total;
    this.snapshot.todoActive = summary.active;
  }

  private applyQueuedMessages(raw: unknown): boolean {
    if (!raw || typeof raw !== "object") return false;
    const rec = raw as Record<string, unknown>;
    const steering = Array.isArray(rec.steering)
      ? rec.steering.filter((s): s is string => typeof s === "string")
      : [];
    const followUp = Array.isArray(rec.followUp)
      ? rec.followUp.filter((s): s is string => typeof s === "string")
      : [];
    const liveSteered = typeof rec.liveSteered === "number" ? rec.liveSteered : 0;
    const next: QueuedMessagesSnapshot = { steering, followUp, liveSteered };
    this.snapshot.queuedMessages = next;
    return true;
  }

  /**
   * Projects one decoded upstream `omp --mode rpc` frame onto the store.
   */
  applyRpcFrame(frame: Record<string, unknown>, deferSettlement = false): StateProjectionResult {
    const result: StateProjectionResult = {
      changed: false,
      todosChanged: false,
      statusFileDirty: false,
    };
    const type = frame.type;

    // OMP 19.8.7+: edits from /todo, set_todos and nested tools have no tool_execution_end.
    if (type === "todo_updated" && Array.isArray(frame.phases)) {
      this.snapshot.todoPhases = normalizeTodoPhases(frame.phases);
      this.refreshTodoSummary();
      this.snapshot.updatedAt = Date.now();
      return { changed: true, todosChanged: true, statusFileDirty: true };
    }

    if (type === "session" && typeof frame.id === "string" && frame.id) {
      if (this.snapshot.sessionId !== frame.id) {
        this.setSessionMeta({ sessionId: frame.id });
        result.changed = true;
        result.statusFileDirty = true;
      }
      this.snapshot.updatedAt = Date.now();
      return result;
    }

    if (type === "response") {
      const cmd = frame.command;
      if (frame.success === true && frame.data && typeof frame.data === "object") {
        const data = frame.data as Record<string, unknown>;
        if (cmd === "get_state") {
          if (typeof data.sessionId === "string" && data.sessionId) {
            this.setSessionMeta({ sessionId: data.sessionId });
          }
          if (typeof data.planModeEnabled === "boolean") {
            this.snapshot.planModeEnabled = data.planModeEnabled;
          }
          if (typeof data.sessionFile === "string" && data.sessionFile) {
            this.snapshot.sessionFile = data.sessionFile;
          }
          const { model, thinking } = formatModelFromState(data);
          if (model) this.snapshot.model = model;
          if (thinking) this.snapshot.thinking = thinking;
          if (Array.isArray(data.todoPhases)) {
            this.snapshot.todoPhases = normalizeTodoPhases(data.todoPhases);
            this.refreshTodoSummary();
            result.todosChanged = true;
          }
          if (data.queuedMessages) {
            this.applyQueuedMessages(data.queuedMessages);
          }
          if (typeof data.isStreaming === "boolean" && this.snapshot.status !== "tui_lease") {
            if (data.isStreaming && this.snapshot.status !== "running") {
              this.setStatus("running", this.snapshot.activePromptId);
            } else if (
              !data.isStreaming &&
              data.isSettled !== false &&
              this.snapshot.status === "running" &&
              !this.snapshot.activePromptId
            ) {
              this.setStatus("idle");
            }
          }
          this.snapshot.updatedAt = Date.now();
          result.changed = true;
          result.statusFileDirty = true;
          return result;
        }
        if (cmd === "set_todos" && Array.isArray(data.todoPhases)) {
          this.snapshot.todoPhases = normalizeTodoPhases(data.todoPhases);
          this.refreshTodoSummary();
          this.snapshot.updatedAt = Date.now();
          result.changed = true;
          result.todosChanged = true;
          result.statusFileDirty = true;
          return result;
        }
        if (cmd === "get_subagents" && Array.isArray(data.subagents)) {
          const nextSubs: SubagentEntry[] = [];
          for (const rawSub of data.subagents) {
            if (!rawSub || typeof rawSub !== "object") continue;
            const s = rawSub as Record<string, unknown>;
            if (typeof s.id !== "string") continue;
            const prog = s.progress as Record<string, unknown> | undefined;
            nextSubs.push({
              id: s.id,
              index: typeof s.index === "number" ? s.index : nextSubs.length,
              agent: typeof s.agent === "string" ? s.agent : "task",
              description: typeof s.description === "string" ? s.description : undefined,
              status: typeof s.status === "string" ? s.status : "running",
              task: typeof s.task === "string" ? s.task : undefined,
              currentTool: typeof prog?.currentTool === "string" ? prog.currentTool : undefined,
              lastUpdate: typeof s.lastUpdate === "number" ? s.lastUpdate : Date.now(),
            });
          }
          this.snapshot.subagents = nextSubs;
          this.refreshTodoSummary();
          this.snapshot.updatedAt = Date.now();
          result.changed = true;
          result.statusFileDirty = true;
          return result;
        }
      }
      return result;
    }

    if (type === "queue_update") {
      if (this.applyQueuedMessages(frame)) {
        this.snapshot.updatedAt = Date.now();
        result.changed = true;
        result.statusFileDirty = true;
      }
      return result;
    }

    if (type === "subagent_lifecycle" || type === "subagent_progress") {
      const id =
        (typeof frame.subagentId === "string" && frame.subagentId) ||
        (typeof frame.id === "string" && frame.id) ||
        "";
      if (!id) return result;
      const prog = frame.progress as Record<string, unknown> | undefined;
      const existingIdx = this.snapshot.subagents.findIndex((s) => s.id === id);
      const prev = existingIdx >= 0 ? this.snapshot.subagents[existingIdx] : undefined;
      const status =
        (typeof frame.status === "string" && frame.status) ||
        (typeof prog?.status === "string" && prog.status) ||
        (frame.event === "completed" || frame.event === "done"
          ? "completed"
          : frame.event === "error" || frame.event === "failed"
            ? "error"
            : frame.event === "aborted" || frame.event === "cancelled"
              ? "aborted"
              : prev?.status || "running");
      const entry: SubagentEntry = {
        id,
        index: typeof frame.index === "number" ? frame.index : prev?.index ?? this.snapshot.subagents.length,
        agent:
          (typeof frame.agent === "string" && frame.agent) ||
          (typeof prog?.agent === "string" && prog.agent) ||
          prev?.agent ||
          "task",
        description:
          (typeof frame.description === "string" && frame.description) ||
          (typeof prog?.description === "string" && prog.description) ||
          prev?.description,
        status,
        task:
          (typeof frame.task === "string" && frame.task) ||
          (typeof prog?.task === "string" && prog.task) ||
          prev?.task,
        currentTool:
          (typeof frame.currentTool === "string" && frame.currentTool) ||
          (typeof prog?.currentTool === "string" && prog.currentTool) ||
          prev?.currentTool,
        lastUpdate: Date.now(),
      };
      if (existingIdx >= 0) {
        this.snapshot.subagents[existingIdx] = entry;
      } else {
        this.snapshot.subagents.push(entry);
        this.pushActivity({
          kind: "subagent",
          text: `Subagent ${entry.agent}${entry.description ? `: ${entry.description}` : ""} started`,
        });
      }
      if (prev && prev.status === "running" && status !== "running") {
        this.pushActivity({
          kind: "subagent",
          text: `Subagent ${entry.agent}${entry.description ? `: ${entry.description}` : ""} ${status}`,
          isError: status === "error",
        });
      }
      this.refreshTodoSummary();
      this.snapshot.updatedAt = Date.now();
      result.changed = true;
      result.statusFileDirty = true;
      return result;
    }

    if (type === "agent_start") {
      if (this.snapshot.status === "idle") {
        this.setStatus("running", this.snapshot.activePromptId);
        result.changed = true;
        result.statusFileDirty = true;
      }
      return result;
    }
    if (type === "tool_execution_start") {
      const toolName = typeof frame.toolName === "string" ? frame.toolName : "tool";
      const detail = summarizeToolArgs(toolName, frame.args);
      this.snapshot.activityLabel = detail ? `${toolName}: ${detail}` : `Running ${toolName}...`;
      this.snapshot.activityItalic = false;
      if (this.snapshot.status === "idle") {
        this.setStatus("running", this.snapshot.activePromptId);
        result.statusFileDirty = true;
      }
      this.pushActivity({
        kind: "tool_start",
        text: detail ? `${toolName}  ${detail}` : toolName,
      });
      this.snapshot.updatedAt = Date.now();
      result.changed = true;
      return result;
    }

    if (type === "tool_execution_end") {
      const toolName = typeof frame.toolName === "string" ? frame.toolName : "tool";
      const isError = frame.isError === true;
      if (isError) {
        this.pushActivity({ kind: "tool_end", text: `${toolName} failed`, isError: true });
      }
      if (toolName === "todo" && !isError) {
        const toolResult = frame.result as Record<string, unknown> | undefined;
        const details = toolResult?.details as Record<string, unknown> | undefined;
        if (details && Array.isArray(details.phases)) {
          this.snapshot.todoPhases = normalizeTodoPhases(details.phases);
          this.refreshTodoSummary();
          result.todosChanged = true;
          result.statusFileDirty = true;
          if (Array.isArray(details.completedTasks)) {
            const completed: TodoCompletionTransition[] = [];
            for (const ct of details.completedTasks) {
              if (!ct || typeof ct !== "object") continue;
              const rec = ct as Record<string, unknown>;
              if (typeof rec.content === "string" && rec.content.trim()) {
                completed.push({
                  phase: typeof rec.phase === "string" ? rec.phase : "",
                  content: rec.content.trim(),
                });
                this.pushActivity({ kind: "todo", text: `✓ ${rec.content.trim()}` });
              }
            }
            if (completed.length > 0) result.completedTasks = completed;
          } else {
            this.pushActivity({
              kind: "todo",
              text: `Todos updated (${this.snapshot.todoDone}/${this.snapshot.todoTotal})`,
            });
          }
        }
      }
      this.snapshot.activityLabel = "Working...";
      this.snapshot.activityItalic = false;
      this.snapshot.updatedAt = Date.now();
      result.changed = true;
      return result;
    }

    if (type === "message_start" || type === "message_end") {
      const msg = frame.message as Record<string, unknown> | undefined;
      if (msg && msg.role === "assistant") {
        if (typeof msg.model === "string" && msg.model) {
          this.snapshot.model =
            typeof msg.provider === "string" && msg.provider
              ? `${msg.provider}/${msg.model}`
              : msg.model;
          result.changed = true;
          result.statusFileDirty = true;
        }
        if (type === "message_end" && msg.stopReason === "error" && typeof msg.errorMessage === "string") {
          this.pushActivity({ kind: "error", text: msg.errorMessage, isError: true });
          result.changed = true;
        }
      }
      this.snapshot.updatedAt = Date.now();
      return result;
    }

    if (type === "message_update") {
      const ev = frame.assistantMessageEvent as Record<string, unknown> | undefined;
      if (!ev) return result;
      if (this.snapshot.status === "idle") {
        this.setStatus("running", this.snapshot.activePromptId);
        result.statusFileDirty = true;
      }
      const et = ev.type;
      if (et === "thinking_start") {
        this.thinkingBuf = "";
        this.snapshot.activityLabel = "Thinking...";
        this.snapshot.activityItalic = true;
        this.snapshot.updatedAt = Date.now();
        result.changed = true;
      } else if (et === "thinking_delta" && typeof ev.delta === "string") {
        this.thinkingBuf += ev.delta;
        const lines = this.thinkingBuf.split("\n");
        for (let i = lines.length - 1; i >= 0; i--) {
          const candidate = lines[i].replace(/\*\*/g, "").trim();
          if (candidate.length >= 4) {
            this.snapshot.activityLabel = `Thinking: ${candidate.slice(0, 72)}`;
            this.snapshot.activityItalic = true;
            this.snapshot.updatedAt = Date.now();
            result.changed = true;
            break;
          }
        }
        if (this.thinkingBuf.length > 2048) {
          this.thinkingBuf = this.thinkingBuf.slice(-512);
        }
      } else if (et === "thinking_end") {
        this.snapshot.activityLabel = "Working...";
        this.snapshot.activityItalic = false;
        this.snapshot.updatedAt = Date.now();
        result.changed = true;
      } else if (et === "toolcall_start") {
        this.snapshot.activityLabel = "Preparing tool...";
        this.snapshot.activityItalic = false;
        this.snapshot.updatedAt = Date.now();
        result.changed = true;
      } else if (et === "text_delta" && typeof ev.delta === "string") {
        this.appendStreamText(ev.delta);
        this.snapshot.activityLabel = "Responding...";
        this.snapshot.activityItalic = false;
        this.snapshot.updatedAt = Date.now();
        result.changed = true;
      }
      return result;
    }

    if (type === "btw_delta") {
      const recordId = typeof frame.recordId === "string" ? frame.recordId : "btw";
      const delta = typeof frame.delta === "string" ? frame.delta : "";
      if (!this.snapshot.btw || this.snapshot.btw.recordId !== recordId) {
        this.snapshot.btw = {
          recordId,
          question: "",
          answer: delta,
          status: "streaming",
          updatedAt: Date.now(),
        };
      } else {
        this.snapshot.btw.answer += delta;
        this.snapshot.btw.status = "streaming";
        this.snapshot.btw.updatedAt = Date.now();
      }
      this.snapshot.updatedAt = Date.now();
      result.changed = true;
      return result;
    }

    if (type === "btw_record") {
      const rec = frame.record as Record<string, unknown> | undefined;
      if (rec) {
        const recordId = typeof rec.id === "string" ? rec.id : this.snapshot.btw?.recordId || "btw";
        const status =
          rec.status === "complete" || rec.status === "cancelled" || rec.status === "error"
            ? rec.status
            : "started";
        const turns = Array.isArray(rec.turns) ? rec.turns : [];
        const lastTurn = turns.length > 0 ? (turns[turns.length - 1] as Record<string, unknown>) : undefined;
        const question =
          (typeof lastTurn?.question === "string" && lastTurn.question) ||
          this.snapshot.btw?.question ||
          "";
        const answer =
          (typeof lastTurn?.answer === "string" && lastTurn.answer) ||
          this.snapshot.btw?.answer ||
          "";
        this.snapshot.btw = {
          recordId,
          question,
          answer,
          status,
          updatedAt: Date.now(),
        };
        if (status === "complete") {
          this.pushActivity({ kind: "btw", text: `btw: ${question || "answered"}` });
        }
        this.snapshot.updatedAt = Date.now();
        result.changed = true;
      }
      return result;
    }

    if (type === "extension_ui_request" && frame.method === "notify") {
      const msg = typeof frame.message === "string" ? frame.message.trim() : "";
      if (msg) {
        this.pushActivity({
          kind: "notify",
          text: msg,
          isError: frame.notifyType === "error" || frame.level === "error",
        });
        this.snapshot.updatedAt = Date.now();
        result.changed = true;
      }
      return result;
    }

    if (type === "prompt_result") {
      const promptId = typeof frame.id === "string" ? frame.id : undefined;
      if (this.snapshot.activePromptId && promptId && promptId !== this.snapshot.activePromptId) {
        return result;
      }
      this.promptResultSeen = true;
      if (this.streamPartialLine) {
        this.snapshot.streamTail.push(this.streamPartialLine);
        this.streamPartialLine = "";
      }
      // A resident prompt keeps ownership until the supervisor decides whether to retry.
      if (!deferSettlement && frame.sessionSettled !== false && this.snapshot.status === "running") {
        this.setStatus("idle");
        result.statusFileDirty = true;
      }
      this.snapshot.updatedAt = Date.now();
      result.changed = true;
      return result;
    }

    if (type === "session_settled") {
      if (
        !deferSettlement && this.snapshot.status === "running" &&
        (!this.snapshot.activePromptId || this.promptResultSeen)
      ) {
        this.setStatus("idle");
        result.changed = true;
        result.statusFileDirty = true;
      }
      return result;
    }

    return result;
  }
}
