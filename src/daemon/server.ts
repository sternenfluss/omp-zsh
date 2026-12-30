#!/usr/bin/env bun
import { chmodSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { GOAL_RPC_CONFIG } from "../goal.ts";
import { compileAgentRunnerArgs, discoverAgents, findAgentByName } from "../agents.ts";
import { splitModelSpec } from "../models.ts";
import {
  RpcFrameDecoder,
  extractPromptResultError,
  isFireAndForgetUiMethod,
  type RpcExtensionUIRequest,
} from "../rpc-ui.ts";
import { extractSessionIdFromFile, findSessionFile, getAgentDir, readSessionModel } from "../session.ts";
import {
  computeRetryDelayMs,
  formatRetryDuration,
  formatRetryReason,
  isRetryableError,
  parseRetryAfterMs,
  resolveRetryPolicy,
} from "../retry.ts";
import { ENV_TERM_COMMANDS } from "../term-context.ts";
import { detectScrollbackBackend } from "../next/scrollback.ts";
import { Predictions, type PredictionEvent } from "../next/predictions.ts";
import { Kibitzer } from "../next/kibitzer.ts";
import { TEAM_TOOLS } from "../next/team/api.ts";
import { TeamService } from "../next/team/service.ts";
import { runHyperplan, stages } from "../next/team/hyperplan.ts";
import { formatPlanSummary } from "../next/plan-workflow.ts";
import { sendOrchestrationNotification } from "../next/notify.ts";
import { planExecutionError, readBoulderState, readLoopRecord, readPlan, stopAllOrchestration, stopBoulderPlan, stopLoopById } from "../next/orch-state.ts";
import { resolveLoopGate } from "../next/workflow-options.ts";
import { isFallbackEligible } from "../next/routing.ts";
import { captureOmpRuntime, localHandoffPath, requireLocalHandoff, type OmpRuntime } from "../next/local-handoff.ts";
import { runBoulderExecute, runRalphLoop } from "../next/orchestrator.ts";
import {
  computeSpawnSignature,
  encodeFrame,
  ensureDaemonDir,
  formatStatusFile,
  getDaemonSocketPath,
  getDaemonStatusPath,
  isNativePlanPrompt,
  type DaemonClientRequest,
  type DaemonServerFrame,
  type DaemonTarget,
  SCROLLBACK_ENV_KEYS,
  type OmpSpawnOptions,
  type OrchestrationSummary,
  type TanWorkerSummary,
} from "./protocol.ts";
import { DaemonStateStore } from "./state.ts";
import { UiBroker } from "./ui-broker.ts";

interface ConnectedClient {
  id: string;
  socket: Socket;
  subscribed: boolean;
  predicting?: boolean;
  role?: "attach" | "hud" | "watch" | "approve";
  hyperplan?: AbortController;
  buffer: string;
}

interface PendingRpcCall {
  resolve: (frame: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}
interface TanWorkerHandle {
  summary: TanWorkerSummary;
  proc: ReturnType<typeof Bun.spawn> | null;
  stdinClosed: boolean;
  decoder: RpcFrameDecoder;
  fullText: string;
}

export interface DaemonOptions {
  shellPid: number;
  cwd?: string;
  socketPath?: string;
  statusPath?: string;
  reapIntervalMs?: number;
  ompBin?: string;
  env?: Record<string, string | undefined>;
}

function childEnvironment(opts: OmpSpawnOptions, env: Record<string, string | undefined>) {
  const child = { ...env, ...opts.termContextEnv };
  if (opts.scrollbackEnv) {
    for (const key of SCROLLBACK_ENV_KEYS) {
      const value = opts.scrollbackEnv[key];
      if (value) child[key] = value;
      else delete child[key];
    }
  }
  return child;
}

export function buildDaemonOmpCmd(
  opts: OmpSpawnOptions,
  env: Record<string, string | undefined> = process.env,
  ompBin?: string,
): string[] {
  const bin = ompBin || env.OMP_ZSH_OMP_BIN?.trim() || "omp";
  // Continuation is a startup setting. A warm child must already support :goal --bg.
  const cmd = [bin, "--mode", "rpc", "--config", GOAL_RPC_CONFIG];
  if (opts.sessionId) {
    cmd.push("--resume", opts.sessionId);
  }
  let emittedThinking = false;
  if (opts.model) {
    const { model, thinking } = splitModelSpec(opts.model);
    if (model) cmd.push("--model", model);
    if (thinking) {
      cmd.push("--thinking", thinking);
      emittedThinking = true;
    }
  }
  if (!emittedThinking && opts.thinking?.trim()) {
    cmd.push("--thinking", opts.thinking.trim());
  }
  if (opts.allowHome || env.OMP_ZSH_ALLOW_HOME === "1") {
    cmd.push("--allow-home");
  }
  const approvalMode = opts.approvalMode || env.OMP_ZSH_APPROVAL_MODE?.trim();
  if (approvalMode) {
    cmd.push("--approval-mode", approvalMode);
  }
  const serviceTier = opts.serviceTier || env.OMP_ZSH_SERVICE_TIER?.trim();
  if (serviceTier) {
    cmd.push("--service-tier", serviceTier);
  }
  for (const dir of opts.addDirs || []) {
    if (dir.trim()) cmd.push("--add-dir", dir);
  }
  if (opts.tools) {
    cmd.push("--tools", opts.tools);
  }
  if (opts.skills) {
    cmd.push("--skills", opts.skills);
  }
  if (opts.systemPrompt) {
    cmd.push("--system-prompt", opts.systemPrompt);
  } else if (opts.appendSystemPrompt) {
    cmd.push("--append-system-prompt", opts.appendSystemPrompt);
  }
  if (opts.advisor) {
    cmd.push("--advisor");
  }
  if (opts.prewalkInto?.trim()) {
    cmd.push("--prewalk-into", opts.prewalkInto.trim());
  } else if (opts.prewalk) {
    cmd.push("--prewalk");
  }
  if (opts.planYolo) {
    cmd.push("--plan-yolo");
    if (opts.planYoloInto?.trim()) {
      cmd.push("--plan-yolo-into", opts.planYoloInto.trim());
    }
  }
  if (opts.predictNext) cmd.push("-e", fileURLToPath(new URL("../next/prediction-ext.ts", import.meta.url)));
  if (opts.teamTools && !opts.tools) {
    cmd.push("-e", fileURLToPath(new URL("../next/team/tools.ts", import.meta.url)));
  }
  const effectiveEnv = childEnvironment(opts, env);
  if (
    effectiveEnv[ENV_TERM_COMMANDS] ||
    effectiveEnv.OMP_ZSH_ORCH === "1" ||
    effectiveEnv.OMP_ZSH_WRITE_GUARD === "1" ||
    effectiveEnv.OMP_ZSH_RULES_INJECTOR === "1" ||
    detectScrollbackBackend(effectiveEnv) !== null
  ) {
    const extPath = fileURLToPath(new URL("../term-context-ext.ts", import.meta.url));
    cmd.push("-e", extPath);
  }
  return cmd;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

export class OmpZshDaemon {
  private readonly shellPid: number;
  private readonly socketPath: string;
  private readonly statusPath: string;
  private readonly reapIntervalMs: number;
  private readonly ompBin?: string;
  private readonly env: Record<string, string | undefined>;

  readonly state: DaemonStateStore;
  readonly uiBroker = new UiBroker();

  private server: Server | null = null;
  private readonly clients = new Map<string, ConnectedClient>();
  private clientSeq = 0;
  private rpcSeq = 0;

  private ompProc: ReturnType<typeof Bun.spawn> | null = null;
  private ompRuntime?: OmpRuntime;
  private ompStdinClosed = false;
  private ompReady = false;
  private ompReadyWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private currentSpawnSig = "";
  private currentScrollbackEnv?: OmpSpawnOptions["scrollbackEnv"];
  private supportsNativePlan?: boolean;
  private currentSpawnPlanYolo = false;
  private currentSpawnSessionId: string | undefined;
  private currentSpawnModel: string | undefined;
  private currentSpawnThinking: string | undefined;
  private currentSpawnTier: string | undefined;
  private ompDecoder = new RpcFrameDecoder();
  private readonly pendingRpcCalls = new Map<string, PendingRpcCall>();
  private readonly pendingPromptAcks = new Set<string>();

  private activePromptId: string | undefined;
  private pendingSettlement?: Record<string, unknown>;
  private leaseHeldByTui = false;
  private lastAssistantErrorMessage: string | undefined;
  private activeTurnPromptText: string | undefined;
  private activeTurnImages: Array<{ type: "image"; mimeType: string; data: string }> | undefined;
  private activeTurnSpawnOpts: OmpSpawnOptions | undefined;
  private retryAttempt = 0;
  private retryFallbackIndex = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTickTimer: ReturnType<typeof setInterval> | undefined;
  private retryActive = false;
  private shuttingDown = false;
  private reapTimer: ReturnType<typeof setInterval> | undefined;
  private stateBroadcastTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly tanWorkers = new Map<string, TanWorkerHandle>();
  private teams?: TeamService;
  private leadToken?: string;
  private predictions?: Predictions;
  private predictionHost = false;
  private nextAnswer = "";
  private kibitzer?: Kibitzer;
  private recallBudget = 0;
  private tanSeq = 0;
  private activeOrchAbort: AbortController | null = null;
  private activeOrchPromise: Promise<void> | null = null;
  // Request IDs are connection-local. Hold the actual request across asynchronous child transitions.
  private pendingRunStart?: DaemonClientRequest;

  constructor(opts: DaemonOptions) {
    this.shellPid = opts.shellPid;
    this.env = opts.env || process.env;
    ensureDaemonDir(this.env);
    this.socketPath = opts.socketPath || getDaemonSocketPath(this.shellPid, this.env);
    this.statusPath = opts.statusPath || getDaemonStatusPath(this.shellPid, this.env);
    this.reapIntervalMs = opts.reapIntervalMs ?? 5000;
    this.ompBin = opts.ompBin;
    this.state = new DaemonStateStore({
      daemonPid: process.pid,
      shellPid: this.shellPid,
      cwd: opts.cwd || process.cwd(),
    });
  }

  getSocketPath(): string {
    return this.socketPath;
  }

  getStatusPath(): string {
    return this.statusPath;
  }

  async start(): Promise<void> {
    if (existsSync(this.socketPath)) {
      try {
        rmSync(this.socketPath, { force: true });
      } catch {
        // ignore stale unlink errors
      }
    }

    await new Promise<void>((resolve, reject) => {
      const srv = createServer((socket) => this.handleConnection(socket));
      srv.on("error", reject);
      srv.listen(this.socketPath, () => {
        this.server = srv;
        try {
          chmodSync(this.socketPath, 0o600);
        } catch {
          // ignore on filesystems without chmod support
        }
        resolve();
      });
    });

    this.writeStatusFile();

    if (this.reapIntervalMs > 0) {
      this.reapTimer = setInterval(() => {
        if (!isProcessAlive(this.shellPid)) {
          void this.shutdown("parent_shell_exited");
        }
      }, this.reapIntervalMs);
      this.reapTimer.unref?.();
    }
  }

  async shutdown(reason = "requested"): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;

    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = undefined;
    }
    if (this.stateBroadcastTimer) {
      clearTimeout(this.stateBroadcastTimer);
      this.stateBroadcastTimer = undefined;
    }
    this.cancelPendingRetry();

    this.broadcast({ type: "daemon_shutdown", reason });

    for (const client of this.clients.values()) {
      try {
        client.socket.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();

    if (this.activeOrchAbort) {
      this.activeOrchAbort.abort();
      this.activeOrchAbort = null;
    }
    this.stopAllTanWorkers();
    this.predictions?.cancel();
    await this.teams?.stop();
    await this.stopOmpChild();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    try {
      rmSync(this.socketPath, { force: true });
    } catch {
      // ignore
    }
    try {
      rmSync(this.statusPath, { force: true });
    } catch {
      // ignore
    }
  }

  writeStatusFile(): void {
    if (this.shuttingDown) return;
    const tmp = `${this.statusPath}.tmp.${process.pid}`;
    try {
      writeFileSync(tmp, formatStatusFile(this.state.getSnapshot()), { mode: 0o600 });
      renameSync(tmp, this.statusPath);
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
    }
  }

  private sendToClient(client: ConnectedClient, frame: DaemonServerFrame): void {
    if (client.socket.destroyed) return;
    try {
      client.socket.write(encodeFrame(frame));
    } catch {
      // ignore broken pipe; close handler cleans up
    }
  }

  private broadcast(frame: DaemonServerFrame, predicate?: (c: ConnectedClient) => boolean): void {
    const encoded = encodeFrame(frame);
    for (const client of this.clients.values()) {
      if (!client.subscribed || client.socket.destroyed) continue;
      if (predicate && !predicate(client)) continue;
      try {
        client.socket.write(encoded);
      } catch {
        // ignore
      }
    }
  }

  private scheduleStateBroadcast(immediate = false): void {
    if (immediate) {
      if (this.stateBroadcastTimer) {
        clearTimeout(this.stateBroadcastTimer);
        this.stateBroadcastTimer = undefined;
      }
      this.broadcast({ type: "state_update", snapshot: this.state.getSnapshot() });
      return;
    }
    if (this.stateBroadcastTimer) return;
    this.stateBroadcastTimer = setTimeout(() => {
      this.stateBroadcastTimer = undefined;
      this.broadcast({ type: "state_update", snapshot: this.state.getSnapshot() });
    }, 50);
  }

  private handleConnection(socket: Socket): void {
    const client: ConnectedClient = {
      id: `c-${++this.clientSeq}`,
      socket,
      subscribed: false,
      buffer: "",
    };
    this.clients.set(client.id, client);

    socket.on("data", (chunk) => {
      client.buffer += chunk.toString("utf8");
      while (true) {
        const nl = client.buffer.indexOf("\n");
        if (nl === -1) break;
        const line = client.buffer.slice(0, nl).trim();
        client.buffer = client.buffer.slice(nl + 1);
        if (!line) continue;
        let parsed: DaemonClientRequest;
        try {
          parsed = JSON.parse(line) as DaemonClientRequest;
        } catch {
          continue;
        }
        void this.handleClientRequest(client, parsed);
      }
    });

    const onDisconnect = () => {
      this.clients.delete(client.id);
      const released = this.uiBroker.releaseAllForClient(client.id);
      if (released.length > 0) {
        this.state.setPendingApprovals(this.uiBroker.listSummaries());
        this.writeStatusFile();
        for (const req of released) {
          this.broadcast({
            type: "ui_request_parked",
            request: req,
            pendingCount: this.uiBroker.getPendingCount(),
          });
        }
        this.scheduleStateBroadcast(true);
      }
    };

    socket.on("close", onDisconnect);
    socket.on("error", onDisconnect);
  }

  private staleTarget(target?: DaemonTarget): string | undefined {
    if (!target) return undefined;
    const snap = this.state.getSnapshot();
    if (target.sessionId !== undefined && target.sessionId !== (snap.sessionId ?? "")) {
      return "The target session changed. Refresh the live state and retry the command.";
    }
    if (target.sessionFile !== undefined && target.sessionFile !== (snap.sessionFile ?? "")) {
      return "The target session file changed. Refresh the live state and retry the command.";
    }
    if (target.promptId !== undefined && target.promptId !== (snap.activePromptId ?? "")) {
      return "The target turn changed or finished. Refresh the live state and retry the command.";
    }
    if (target.orchestrationId !== undefined && target.orchestrationId !== (snap.orchestration?.id ?? "")) {
      return "The target workflow changed or finished. Refresh the live state and retry the command.";
    }
    return undefined;
  }

  private isWorkflowActive(): boolean {
    const status = this.state.getSnapshot().orchestration?.status;
    return !!this.activeOrchAbort || status === "running" || status === "verifying" || status === "paused";
  }

  private rejectStaleTarget(target?: DaemonTarget, replyErr?: (error: string, code?: string) => void): boolean {
    const error = this.staleTarget(target);
    if (!error) return false;
    replyErr?.(error, "stale_target");
    return true;
  }

  private predictor(): Predictions {
    return this.predictions ??= new Predictions(this.env, (frame, ms) => this.sendRpcAndWait(frame, ms),
      message => {
        // The child may have exited between settlement and dispatch.
        try { this.ompProc?.send(message); } catch { /* optional prediction channel closed */ }
      }, () => {
        for (const client of this.clients.values()) {
          if (client.predicting) this.sendToClient(client, { type: "prediction_clear" });
        }
      });
  }

  private recall(text: string): void {
    const owner = this.activePromptId;
    if (!owner || !this.activeTurnSpawnOpts?.kibitzer || !text || this.recallBudget <= 0) return;
    const { sessionId, sessionFile, cwd } = this.state.getSnapshot();
    if (!sessionId) return;
    this.recallBudget--;
    this.kibitzer ??= new Kibitzer();
    void this.kibitzer.recall({ sessionId, sessionFile, cwd, text }).then(note => {
      if (!note || owner !== this.activePromptId || this.state.getSnapshot().sessionId !== sessionId || this.recallBudget < 0) return;
      this.recallBudget = -1;
      // Local advisory only: never append untrusted memory to a model prompt.
      const event = { type: "extension_ui_request", method: "notify", notifyType: "info", message: `Kibitzer ${note}`, source: "kibitzer" };
      this.state.applyRpcFrame(event);
      this.state.pushReplayEvent(event);
      this.broadcast({ type: "rpc_event", event });
      this.scheduleStateBroadcast(true);
    });
  }

  private async teamRequest(req: Extract<DaemonClientRequest, { type: "team" }>): Promise<unknown> {
    const snap = this.state.getSnapshot();
    if (req.token !== undefined) {
      if (!req.token || !TEAM_TOOLS.includes(req.action)) throw new Error("Invalid team tool request.");
      if (req.runId) {
        if (!this.teams?.active) throw new Error("Team run is no longer active.");
        return this.teams.request(req);
      }
      if (req.token !== this.leadToken || !this.activePromptId || !this.ompProc || snap.planModeEnabled || req.cwd !== snap.cwd) {
        throw new Error("The team lead is not the current execution turn.");
      }
      req = { ...req, token: undefined, sessionId: snap.sessionId, model: snap.model };
    } else if (req.runId || (req.action !== "team_stop" && snap.sessionId && req.sessionId !== snap.sessionId)) {
      throw new Error("The team target is stale. Refresh the session before continuing.");
    }
    if (req.action === "team_create" && (snap.planModeEnabled || this.leaseHeldByTui || this.isWorkflowActive() || this.shuttingDown)) {
      throw new Error("Finish planning or the current workflow before creating a team.");
    }
    this.teams ??= new TeamService({ socketPath: this.socketPath, env: this.env, ompBin: this.ompBin });
    return this.teams.request(req);
  }

  private async hyperplan(client: ConnectedClient, req: Extract<DaemonClientRequest, { type: "hyperplan" }>): Promise<string> {
    const snap = this.state.getSnapshot();
    if (!req.topic?.trim() || (snap.sessionId && req.sessionId !== snap.sessionId) ||
        (snap.sessionFile && req.sessionFile !== snap.sessionFile) || (req.sessionFile && extractSessionIdFromFile(req.sessionFile) !== req.sessionId)) {
      throw new Error("Missing topic or stale planning session.");
    }
    if (snap.status !== "idle" || snap.planModeEnabled || this.isWorkflowActive() || this.pendingRunStart || this.teams?.active) {
      throw new Error("Finish the current turn, team or workflow before starting :hyperplan.");
    }
    const controller = new AbortController();
    this.activeOrchAbort = client.hyperplan = controller;
    const abort = () => controller.abort();
    client.socket.once("close", abort);
    const job: OrchestrationSummary = {
      id: `hyperplan-${this.nextRpcId("run")}`, kind: "hyperplan", status: "running", objective: req.topic,
      iteration: 0, maxIterations: stages.length,
    };
    const progress = (iteration: number) => {
      if (this.activeOrchAbort !== controller) return;
      job.iteration = iteration;
      this.state.setOrchestration({ ...job });
      this.writeStatusFile();
      this.scheduleStateBroadcast(true);
    };
    progress(0);
    try {
      const result = await runHyperplan(req, {
        env: this.env, socketPath: this.socketPath, ompBin: this.ompBin, signal: controller.signal, progress,
      });
      controller.signal.throwIfAborted();
      if (!result.ok || !result.plan) throw new Error(result.error || "Planning failed.");
      job.status = "completed";
      return formatPlanSummary(result.plan, false);
    } finally {
      client.socket.off("close", abort);
      if (client.hyperplan === controller) client.hyperplan = undefined;
      if (this.activeOrchAbort === controller) {
        if (job.status !== "completed") job.status = controller.signal.aborted ? "stopped" : "failed";
        progress(job.iteration);
        this.activeOrchAbort = null;
      }
    }
  }

  private async handleClientRequest(client: ConnectedClient, req: DaemonClientRequest): Promise<void> {
    const replyOk = (data?: Record<string, unknown>) =>
      this.sendToClient(client, { type: "response", reqId: req.reqId, ok: true, data });
    const replyErr = (error: string, code?: string) =>
      this.sendToClient(client, { type: "response", reqId: req.reqId, ok: false, error, code });

    try {
      switch (req.type) {
        case "ping": {
          replyOk({
            daemonPid: process.pid,
            shellPid: this.shellPid,
            status: this.state.getSnapshot().status,
            capabilities: ["handoff", "local_handoff", "abort_compaction", "team", "hyperplan", "predict"],
          });
          return;
        }

        case "team": {
          replyOk({ result: await this.teamRequest(req) });
          return;
        }
        case "cancel_hyperplan": {
          // Only the connection that started this run can signal it. The
          // original request resolves after children have stopped and the
          // session has actually become available again.
          client.hyperplan?.abort();
          replyOk();
          return;
        }
        case "hyperplan": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          replyOk({ summary: await this.hyperplan(client, req) });
          return;
        }
        case "predict": {
          const snap = this.state.getSnapshot();
          const proc = this.ompProc;
          if (snap.cwd !== req.cwd || (snap.sessionId || "") !== (req.sessionId || "") || this.leaseHeldByTui ||
              (req.kind !== "intent" && (!proc || !this.ompReady || this.ompStdinClosed))) {
            // Distinguish an unavailable resident from a real native miss
            // (including spelling.autocomplete: off). Never retry a miss.
            replyOk({ suffix: "", unavailable: true });
            return;
          }
          if (req.kind === "next") {
            client.predicting = true;
            if (snap.status === "idle" && this.predictions?.pending) {
              this.sendToClient(client, { type: "prediction_pending" });
            }
            const choices = snap.status === "idle" ? await this.predictor().choices() : [];
            const now = this.state.getSnapshot();
            replyOk({ choices: proc === this.ompProc && now.status === "idle" && snap.sessionId === now.sessionId && snap.cwd === now.cwd ? choices : [] });
            return;
          }
          const suffix = await this.predictor().predict(req).catch(() => "");
          const current = this.state.getSnapshot();
          replyOk({ suffix: proc === this.ompProc && snap.sessionId === current.sessionId && snap.cwd === current.cwd ? suffix : "" });
          return;
        }
        case "get_snapshot": {
          replyOk({ snapshot: this.state.getSnapshot() });
          return;
        }

        case "plan_status": {
          const sessionId = this.state.getSnapshot().sessionId;
          if (req.sessionId && sessionId && req.sessionId !== sessionId) {
            replyErr("The requested session is not the active session.", "stale_target");
            return;
          }
          if (!this.ompProc) {
            replyOk({ planModeEnabled: false });
            return;
          }
          const state = await this.readNativePlanState(req.sessionId || sessionId);
          replyOk({ planModeEnabled: state.planModeEnabled });
          return;
        }

        case "subscribe": {
          client.subscribed = true;
          client.role = req.role;
          replyOk({ clientId: client.id, snapshot: this.state.getSnapshot() });
          this.sendToClient(client, { type: "snapshot", snapshot: this.state.getSnapshot() });
          if (req.replay) {
            for (const ev of this.state.getReplayEvents()) {
              this.sendToClient(client, { type: "rpc_event", event: ev, replay: true });
            }
          }
          for (const pending of this.uiBroker.listRequests()) {
            this.sendToClient(client, {
              type: "ui_request_parked",
              request: pending,
              pendingCount: this.uiBroker.getPendingCount(),
            });
          }
          return;
        }

        case "unsubscribe": {
          client.subscribed = false;
          replyOk();
          return;
        }

        case "set_hud_pane": {
          this.state.setHudPaneId(req.paneId);
          this.writeStatusFile();
          this.scheduleStateBroadcast(true);
          replyOk({ hudPaneId: req.paneId || null });
          return;
        }

        case "sync_session": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (this.pendingRunStart || this.state.getSnapshot().status === "running" || this.isWorkflowActive()) {
            replyErr("Cannot change session while work owns it.", "busy");
            return;
          }
          this.pendingRunStart = req;
          const prevId = this.state.getSnapshot().sessionId;
          if (!req.sessionId) {
            await this.stopOmpChild();
            this.state.resetForNewSession(req.cwd);
          } else if (req.sessionId !== prevId) {
            await this.stopOmpChild();
            this.state.resetForNewSession(req.cwd);
            this.state.setSessionMeta({
              sessionId: req.sessionId,
              sessionFile: req.sessionFile,
              model: req.model,
              cwd: req.cwd,
            });
          } else {
            this.state.setSessionMeta({
              sessionFile: req.sessionFile,
              model: req.model,
              cwd: req.cwd,
            });
          }
          this.writeStatusFile();
          this.scheduleStateBroadcast(true);
          replyOk({ snapshot: this.state.getSnapshot() });
          return;
        }

        case "release_lease": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (req.target?.planModeEnabled === false && this.teams?.active) {
            replyErr("Stop the team before moving its lead session (:team stop).", "busy");
            return;
          }
          if (req.target?.planModeEnabled === false && this.state.getSnapshot().planModeEnabled) {
            replyErr("Native planning is active. Finish it or run :plan native off before moving the session.", "busy");
            return;
          }
          if (this.pendingRunStart || this.isWorkflowActive()) {
            replyErr("A workflow owns this session. Stop or finish it before releasing the TUI lease.", "busy");
            return;
          }
          if (this.state.getSnapshot().status === "running" && !req.force) {
            replyErr("A turn is still running in omp-zshd. Run :abort or wait for it to finish before releasing the session lease.", "busy");
            return;
          }
          if (this.state.getSnapshot().status === "running" && req.force) {
            this.cancelPendingRetry();
            this.sendOmpFrame({ id: this.nextRpcId("abort"), type: "abort" });
          }
          this.pendingRunStart = req;
          this.cancelPendingRetry();
          await this.stopOmpChild();
          this.leaseHeldByTui = true;
          this.state.setStatus("tui_lease");
          this.writeStatusFile();
          this.scheduleStateBroadcast(true);
          replyOk({ released: true });
          return;
        }

        case "acquire_lease": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (!this.leaseHeldByTui || this.pendingRunStart || this.state.getSnapshot().status === "running" || this.isWorkflowActive()) {
            replyErr("Cannot acquire a stale or busy TUI session lease.", "busy");
            return;
          }
          this.leaseHeldByTui = false;
          const prevId = this.state.getSnapshot().sessionId;
          if (req.sessionId === "") {
            this.state.resetForNewSession(req.cwd);
          } else if (req.sessionId && req.sessionId !== prevId) {
            this.state.resetForNewSession(req.cwd);
          }
          this.state.setSessionMeta({
            sessionId: req.sessionId,
            sessionFile: req.sessionFile,
            model: req.model,
            cwd: req.cwd,
          });
          this.state.setStatus("idle");
          this.writeStatusFile();
          this.scheduleStateBroadcast(true);
          replyOk({ acquired: true, snapshot: this.state.getSnapshot() });
          return;
        }

        case "submit": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (this.leaseHeldByTui) {
            replyErr("Session lease is currently held by :tui.", "tui_lease");
            return;
          }
          const before = this.state.getSnapshot();
          if (this.pendingRunStart || before.status === "running" || this.isWorkflowActive()) {
            replyErr("Work already owns this session. Wait for it to finish or use its scoped control.", "busy");
            return;
          }
          const nativePlan = isNativePlanPrompt(req.prompt);
          const planning = before.planModeEnabled && !this.currentSpawnPlanYolo;
          if (req.target?.planModeEnabled !== undefined && req.target.planModeEnabled !== before.planModeEnabled) {
            replyErr("Native plan mode changed. Refresh the active session before submitting.", "stale_target");
            return;
          }
          if ((nativePlan || planning) && before.sessionId && req.spawn?.sessionId !== undefined && req.spawn.sessionId !== before.sessionId) {
            replyErr("Switch to the requested session before submitting.", "stale_target");
            return;
          }
          if (nativePlan && req.spawn?.planYolo) {
            replyErr("Native /plan is unavailable with --plan-yolo.", "invalid_request");
            return;
          }
          this.pendingRunStart = req;
          this.cancelPendingRetry();
          const spawnOpts: OmpSpawnOptions = { cwd: before.cwd, ...req.spawn };
          // A user-created team opts its lead in for ordinary turns, never
          // widening an actor allowlist or a native planning turn.
          spawnOpts.teamTools = !spawnOpts.tools && !nativePlan && !planning && !spawnOpts.planYolo &&
            !!(spawnOpts.teamTools || this.teams?.active);
          // Leaving must remain possible even if the shell's cwd or launch flags changed.
          if (!(nativePlan && planning && /^\/plan[\s:]+off\s*$/i.test(req.prompt))) {
            await this.ensureOmpChild(spawnOpts);
          }
          if (nativePlan || planning) {
            const live = await this.readNativePlanState(spawnOpts.sessionId || before.sessionId, nativePlan);
            if (live.isStreaming || live.isCompacting || live.isSettled === false) {
              replyErr("OMP is busy. Wait for it to finish before submitting.", "busy");
              return;
            }
            if (planning && !live.planModeEnabled) {
              replyErr("Native plan mode ended. Refresh the active session before submitting.", "stale_target");
              return;
            }
          }
          if (this.state.getSnapshot().status !== "idle") {
            replyErr("Work already owns this session.", "busy");
            return;
          }
          const promptId = this.nextRpcId("prompt");
          this.activePromptId = promptId;
          this.pendingSettlement = undefined;
          this.lastAssistantErrorMessage = undefined;
          this.activeTurnPromptText = req.prompt;
          this.activeTurnImages = req.images;
          this.activeTurnSpawnOpts = spawnOpts;
          this.predictions?.cancel();
          this.nextAnswer = "";
          this.recallBudget = spawnOpts.kibitzer && !req.prompt.startsWith("/") ? 4 : 0;
          this.retryAttempt = 0;
          this.retryFallbackIndex = 0;
          this.state.clearReplayForNewTurn();
          this.state.setStatus("running", promptId);
          this.writeStatusFile();
          const turnStartedAt = this.state.getSnapshot().turnStartedAt || Date.now();
          this.broadcast({ type: "turn_started", promptId, turnStartedAt });
          this.scheduleStateBroadcast(true);

          const cmd: Record<string, unknown> = {
            id: promptId,
            type: "prompt",
            message: req.prompt,
          };
          if (req.images && req.images.length > 0) {
            cmd.images = req.images;
          }
          // omp v19.4.1+ parks `prompt` in `#waitOutAgentStartedRuns()` while an
          // autonomous IRC/background turn finishes, which can exceed 15s.
          this.pendingPromptAcks.add(promptId);
          if (!this.sendOmpFrame(cmd)) {
            this.pendingPromptAcks.delete(promptId);
            const msg = "Failed to send prompt to omp process";
            this.finishTurn(promptId, "error", msg, true);
            replyErr(msg);
            return;
          }
          replyOk({ promptId, agentInvoked: true });
          this.recall(req.prompt);
          return;
        }

        case "steer": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (this.state.getSnapshot().status !== "running" || this.isWorkflowActive()) {
            replyErr("No steerable resident turn owns this session.", "not_running");
            return;
          }
          if (!this.ompProc || this.ompStdinClosed) {
            replyErr("No active omp process to steer.", "not_running");
            return;
          }
          const cmd: Record<string, unknown> = {
            id: this.nextRpcId("steer"),
            type: "steer",
            message: req.message,
          };
          if (req.images && req.images.length > 0) cmd.images = req.images;
          const resp = await this.sendRpcAndWait(cmd, 10000);
          if (resp.success === false) {
            replyErr(typeof resp.error === "string" ? resp.error : "Steer failed");
            return;
          }
          void this.refreshStateFromOmp();
          replyOk({ steered: true });
          return;
        }

        case "follow_up": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (this.state.getSnapshot().status !== "running" || this.isWorkflowActive()) {
            replyErr("No resident turn owns this session queue.", "not_running");
            return;
          }
          if (!this.ompProc || this.ompStdinClosed) {
            replyErr("No active omp process to queue follow-up.", "not_running");
            return;
          }
          const cmd: Record<string, unknown> = {
            id: this.nextRpcId("followup"),
            type: "follow_up",
            message: req.message,
          };
          if (req.images && req.images.length > 0) cmd.images = req.images;
          const resp = await this.sendRpcAndWait(cmd, 10000);
          if (resp.success === false) {
            replyErr(typeof resp.error === "string" ? resp.error : "Follow-up failed");
            return;
          }
          void this.refreshStateFromOmp();
          replyOk({ queued: true });
          return;
        }

        case "remove_queued_message": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (!this.ompProc || this.ompStdinClosed) {
            replyErr("No active omp process.", "not_running");
            return;
          }
          const resp = await this.sendRpcAndWait(
            {
              id: this.nextRpcId("rmq"),
              type: "remove_queued_message",
              message: req.message,
              queue: req.queue,
            },
            10000,
          );
          if (resp.success === false) {
            replyErr(typeof resp.error === "string" ? resp.error : "Remove queued message failed");
            return;
          }
          void this.refreshStateFromOmp();
          replyOk((resp.data as Record<string, unknown>) || { removed: true });
          return;
        }

        case "promote_queued_message": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (!this.ompProc || this.ompStdinClosed) {
            replyErr("No active omp process.", "not_running");
            return;
          }
          const resp = await this.sendRpcAndWait(
            {
              id: this.nextRpcId("promq"),
              type: "promote_queued_message",
              message: req.message,
            },
            10000,
          );
          if (resp.success === false) {
            replyErr(typeof resp.error === "string" ? resp.error : "Promote queued message failed");
            return;
          }
          void this.refreshStateFromOmp();
          replyOk((resp.data as Record<string, unknown>) || { promoted: true });
          return;
        }

        case "abort": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (this.pendingRunStart) {
            replyErr("Work is starting. Wait for its owner before aborting.", "busy");
            return;
          }
          if (this.retryActive) {
            const pid = this.activePromptId;
            this.cancelPendingRetry();
            this.finishTurn(pid, "aborted", undefined, true);
            replyOk({ aborted: true });
            return;
          }
          if (!this.ompProc || this.ompStdinClosed) {
            replyOk({ aborted: false });
            return;
          }
          this.sendOmpFrame({ id: this.nextRpcId("abort"), type: "abort" });
          replyOk({ aborted: true });
          return;
        }

        case "abort_compaction": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (!this.ompProc || this.ompStdinClosed) {
            replyOk({ aborted: false });
            return;
          }
          this.sendOmpFrame({ id: this.nextRpcId("abort-compact"), type: "abort_compaction" });
          replyOk({ aborted: true });
          return;
        }

        case "handoff": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (this.pendingRunStart || this.isWorkflowActive()) {
            replyErr("A workflow owns this session. Stop or finish it before :handoff.", "busy");
            return;
          }
          if (this.leaseHeldByTui) {
            replyErr("Session lease is currently held by :tui.", "tui_lease");
            return;
          }
          if (this.state.getSnapshot().status === "running") {
            replyErr("A turn is already running in omp-zshd. Wait for it to finish or run :abort before :handoff.", "busy");
            return;
          }
          if (req.local) {
            if (req.customInstructions !== undefined) {
              replyErr("Local handoff does not take custom instructions.");
              return;
            }
            const sessionId = req.spawn?.sessionId ?? req.target?.sessionId;
            const active = this.state.getSnapshot().sessionId;
            if (!sessionId || (active && sessionId !== active)) {
              replyErr("No matching active session for local handoff.", "stale_target");
              return;
            }
            this.pendingRunStart = req;
            const savedPath = await this.saveLocalHandoff(sessionId, req.spawn?.cwd);
            replyOk({ data: { savedPath }, snapshot: this.state.getSnapshot() });
            return;
          }
          this.pendingRunStart = req;
          const spawnOpts: OmpSpawnOptions = {
            cwd: req.spawn?.cwd || this.state.getSnapshot().cwd,
            ...req.spawn,
          };
          await this.ensureOmpChild(spawnOpts);
          const cmd: Record<string, unknown> = req.customInstructions
            ? { id: this.nextRpcId("handoff"), type: "handoff", customInstructions: req.customInstructions }
            : { id: this.nextRpcId("handoff"), type: "handoff" };
          const resp = await this.sendRpcAndWait(cmd, 0);
          if (resp.success === false) {
            replyErr(typeof resp.error === "string" && resp.error ? resp.error : "Handoff failed");
            return;
          }
          await this.refreshStateFromOmp();
          this.writeStatusFile();
          this.scheduleStateBroadcast(true);
          replyOk({
            data: (resp.data && typeof resp.data === "object" ? resp.data : {}) as Record<string, unknown>,
            snapshot: this.state.getSnapshot(),
          });
          return;
        }
        case "abort_and_prompt": {
          if (this.pendingRunStart) {
            replyErr("Work is starting. Wait for its owner before aborting.", "busy");
            return;
          }
          if (!this.ompProc || this.ompStdinClosed) {
            replyErr("No active omp process.", "not_running");
            return;
          }
          const promptId = this.nextRpcId("prompt");
          this.predictions?.cancel();
          this.activePromptId = promptId;
          this.pendingSettlement = undefined;
          this.state.setStatus("running", promptId);
          this.writeStatusFile();
          const cmd: Record<string, unknown> = {
            id: promptId,
            type: "abort_and_prompt",
            message: req.message,
          };
          if (req.images && req.images.length > 0) cmd.images = req.images;
          this.pendingPromptAcks.add(promptId);
          if (!this.sendOmpFrame(cmd)) {
            this.pendingPromptAcks.delete(promptId);
            const msg = "Failed to send abort_and_prompt to omp process";
            this.finishTurn(promptId, "error", msg, true);
            replyErr(msg);
            return;
          }
          replyOk({ promptId });
          return;
        }

        case "btw": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (this.pendingRunStart) {
            replyErr("Work is starting. Wait before opening a side question.", "busy");
            return;
          }
          if (!this.ompProc || this.ompStdinClosed) {
            if (this.leaseHeldByTui) {
              replyErr("Session lease is held by :tui.", "tui_lease");
              return;
            }
            this.pendingRunStart = req;
            const snap = this.state.getSnapshot();
            await this.ensureOmpChild({
              cwd: snap.cwd,
              sessionId: snap.sessionId,
              model: snap.model,
            });
          }
          const cmd: Record<string, unknown> = {
            id: this.nextRpcId("btw"),
            type: "btw",
            question: req.question,
          };
          if (req.recordId) cmd.recordId = req.recordId;
          const resp = await this.sendRpcAndWait(cmd, 15000);
          if (resp.success === false) {
            replyErr(typeof resp.error === "string" ? resp.error : "btw failed");
            return;
          }
          replyOk((resp.data as Record<string, unknown>) || {});
          return;
        }

        case "btw_cancel": {
          if (!this.ompProc || this.ompStdinClosed) {
            replyOk({ cancelled: false });
            return;
          }
          const cmd: Record<string, unknown> = {
            id: this.nextRpcId("btw-cancel"),
            type: "btw_cancel",
          };
          if (req.recordId) cmd.recordId = req.recordId;
          const resp = await this.sendRpcAndWait(cmd, 10000);
          replyOk((resp.data as Record<string, unknown>) || { cancelled: true });
          return;
        }

        case "set_todos": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (!this.ompProc || this.ompStdinClosed) {
            replyErr("No active omp process.", "not_running");
            return;
          }
          const resp = await this.sendRpcAndWait(
            { id: this.nextRpcId("todos"), type: "set_todos", phases: req.phases },
            10000,
          );
          if (resp.success === false) {
            replyErr(typeof resp.error === "string" ? resp.error : "set_todos failed");
            return;
          }
          replyOk((resp.data as Record<string, unknown>) || {});
          return;
        }

        case "get_subagents": {
          if (!this.ompProc || this.ompStdinClosed) {
            replyOk({ subagents: this.state.getSnapshot().subagents });
            return;
          }
          const resp = await this.sendRpcAndWait({ id: this.nextRpcId("sub"), type: "get_subagents" }, 10000);
          if (resp.success === false) {
            replyOk({ subagents: this.state.getSnapshot().subagents });
            return;
          }
          replyOk((resp.data as Record<string, unknown>) || { subagents: [] });
          return;
        }

        case "steer_subagent": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (!this.ompProc || this.ompStdinClosed) {
            replyErr("No active omp process.", "not_running");
            return;
          }
          const resp = await this.sendRpcAndWait(
            {
              id: this.nextRpcId("steer-sub"),
              type: "steer_subagent",
              subagentId: req.subagentId,
              message: req.message,
            },
            10000,
          );
          if (resp.success === false) {
            replyErr(typeof resp.error === "string" ? resp.error : "steer_subagent failed");
            return;
          }
          replyOk({ steered: true });
          return;
        }

        case "cancel_subagent": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (!this.ompProc || this.ompStdinClosed) {
            replyErr("No active omp process.", "not_running");
            return;
          }
          const resp = await this.sendRpcAndWait(
            {
              id: this.nextRpcId("cancel-sub"),
              type: "cancel_subagent",
              subagentId: req.subagentId,
            },
            10000,
          );
          if (resp.success === false) {
            replyErr(typeof resp.error === "string" ? resp.error : "cancel_subagent failed");
            return;
          }
          replyOk((resp.data as Record<string, unknown>) || { cancelled: true });
          return;
        }
        case "get_subagent_messages": {
          if (!this.ompProc || this.ompStdinClosed) {
            replyErr("No active omp process.", "not_running");
            return;
          }
          const payload: Record<string, unknown> = {
            id: this.nextRpcId("sub-msgs"),
            type: "get_subagent_messages",
          };
          if (req.subagentId) payload.subagentId = req.subagentId;
          if (req.sessionFile) payload.sessionFile = req.sessionFile;
          if (typeof req.fromByte === "number") payload.fromByte = req.fromByte;
          const resp = await this.sendRpcAndWait(payload, 10000);
          if (resp.success === false) {
            replyErr(typeof resp.error === "string" ? resp.error : "get_subagent_messages failed");
            return;
          }
          replyOk((resp.data as Record<string, unknown>) || {});
          return;
        }

        case "goal": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (this.leaseHeldByTui) {
            replyErr("Session lease is currently held by :tui.", "tui_lease");
            return;
          }
          const startsGoal = req.op === "create" || req.op === "resume";
          const snap = this.state.getSnapshot();
          if (this.pendingRunStart && !startsGoal) {
            replyErr("Work is starting. Wait for its owner before controlling a goal.", "busy");
            return;
          }
          if (this.isWorkflowActive() && snap.orchestration?.kind !== "goal") {
            replyErr("Another workflow owns this session.", "busy");
            return;
          }
          const resumesPausedGoal = req.op === "resume" && snap.orchestration?.kind === "goal" && snap.orchestration.status === "paused";
          if (startsGoal && (this.pendingRunStart || (this.isWorkflowActive() && !resumesPausedGoal))) {
            replyErr("Another workflow owns this session. Finish or stop it before starting a goal.", "busy");
            return;
          }
          if (startsGoal && snap.status === "running") {
            replyErr("A turn is already running. Wait for it to finish or use :stop.", "busy");
            return;
          }
          if (startsGoal && snap.sessionId && req.spawn?.sessionId && req.spawn.sessionId !== snap.sessionId) {
            replyErr("The requested goal session is no longer the active session.", "stale_target");
            return;
          }
          if (snap.status === "running") {
            if (startsGoal || (req.spawn?.sessionId && req.spawn.sessionId !== snap.sessionId)) {
              replyErr("A turn is already running. Wait for it to finish or use :stop.", "busy");
              return;
            }
            // Status, pause and drop must target the live child, not respawn it.
          } else {
            this.pendingRunStart = req;
            await this.ensureOmpChild({ cwd: snap.cwd, ...req.spawn });
          }
          const goalId = this.nextRpcId("goal");
          const goalFrame: Record<string, unknown> = {
            id: goalId,
            type: "goal",
            op: req.op,
          };
          if (req.objective) goalFrame.objective = req.objective;
          if (typeof req.tokenBudget === "number" && req.tokenBudget > 0) {
            goalFrame.token_budget = req.tokenBudget;
          }
          if (startsGoal) {
            this.predictions?.cancel();
            // Goal continuations are autonomous: session_settled ends the run,
            // and no prompt_result will ever carry the goal command's ID.
            this.pendingSettlement = undefined;
            this.state.clearReplayForNewTurn();
            this.state.setStatus("running");
            this.state.setOrchestration({
              kind: "goal",
              id: goalId,
              status: "running",
              objective: req.objective || "goal",
              iteration: 1,
              maxIterations: 0,
            });
            this.writeStatusFile();
            this.scheduleStateBroadcast(true);
          }
          let resp: Record<string, unknown>;
          try {
            resp = await this.sendRpcAndWait(goalFrame);
            if (resp.success === false) {
              throw new Error(typeof resp.error === "string" ? resp.error : `goal ${req.op} failed`);
            }
          } catch (error) {
            if (startsGoal && this.state.getSnapshot().orchestration?.id === goalId) {
              this.finishTurn(undefined, "error", error instanceof Error ? error.message : String(error), true);
            }
            throw error;
          }
          if (req.op === "pause" && this.state.getSnapshot().orchestration?.kind === "goal") {
            const current = this.state.getSnapshot().orchestration!;
            this.state.setOrchestration({ ...current, status: "paused" });
            this.writeStatusFile();
            this.scheduleStateBroadcast(true);
          } else if (req.op === "drop") {
            this.state.setOrchestration(undefined);
            this.writeStatusFile();
            this.scheduleStateBroadcast(true);
          }
          replyOk((resp.data as Record<string, unknown>) || { ok: true });
          return;
        }

        case "tan_spawn": {
          const prompt = req.prompt.trim();
          if (!prompt) {
            replyErr("tan_spawn requires a non-empty prompt.");
            return;
          }
          const worker = this.spawnTanWorker(prompt, req.cwd || this.state.getSnapshot().cwd, req.model, req.agent);
          replyOk({ worker });
          return;
        }

        case "tan_list": {
          replyOk({ workers: this.listTanSummaries() });
          return;
        }

        case "tan_show": {
          const handle = this.tanWorkers.get(req.workerId);
          if (!handle) {
            replyErr(`Unknown tan worker '${req.workerId}'.`, "not_found");
            return;
          }
          replyOk({ worker: { ...handle.summary }, output: handle.fullText || handle.summary.outputTail });
          return;
        }

        case "tan_steer": {
          const handle = this.tanWorkers.get(req.workerId);
          if (!handle) {
            replyErr(`Unknown tan worker '${req.workerId}'.`, "not_found");
            return;
          }
          if (handle.summary.status !== "running" || !handle.proc || handle.stdinClosed) {
            replyErr(`Tan worker '${req.workerId}' is not running (${handle.summary.status}).`, "not_running");
            return;
          }
          try {
            const stdin = handle.proc.stdin;
            if (stdin && typeof stdin !== "number") {
              stdin.write(`${JSON.stringify({ id: this.nextRpcId("tan-steer"), type: "steer", message: req.message })}\n`);
            }
            replyOk({ steered: true, workerId: req.workerId });
          } catch (err) {
            replyErr(err instanceof Error ? err.message : String(err));
          }
          return;
        }

        case "tan_inject": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (this.pendingRunStart || this.isWorkflowActive()) {
            replyErr(this.pendingRunStart
              ? "Work is starting. Wait for its owner before injecting worker output."
              : "The main session is owned by a persistent workflow; inspect or stop that workflow before injecting worker output.", "busy");
            return;
          }
          const handle = this.tanWorkers.get(req.workerId);
          if (!handle) {
            replyErr(`Unknown tan worker '${req.workerId}'.`, "not_found");
            return;
          }
          const excerpt = (handle.fullText || handle.summary.outputTail || "").trim().slice(-4000);
          if (!excerpt) {
            replyErr(`Tan worker '${req.workerId}' has no output to inject yet.`);
            return;
          }
          const injectedMsg = `[Tangential worker ${handle.summary.id} (${handle.summary.status}) result for: ${handle.summary.prompt}]\n${excerpt}`;
          if (this.ompProc && !this.ompStdinClosed) {
            const snap = this.state.getSnapshot();
            const rpcType = snap.status === "running" ? "follow_up" : "prompt";
            this.sendOmpFrame({ id: this.nextRpcId("tan-inject"), type: rpcType, message: injectedMsg });
            replyOk({ injected: true, mode: rpcType, workerId: req.workerId });
            return;
          }
          replyOk({ injected: false, text: injectedMsg, workerId: req.workerId });
          return;
        }

        case "tan_cancel": {
          const handle = this.tanWorkers.get(req.workerId);
          if (!handle) {
            replyErr(`Unknown tan worker '${req.workerId}'.`, "not_found");
            return;
          }
          this.cancelTanWorker(handle);
          replyOk({ cancelled: true, workerId: req.workerId });
          return;
        }

        case "orch_start": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (this.pendingRunStart || this.state.getSnapshot().status === "running" || this.isWorkflowActive()) {
            replyErr("A turn is already running. Wait for it to finish before starting a workflow.", "busy");
            return;
          }
          if (this.activeOrchAbort) {
            replyErr("An orchestration loop is already running in this daemon. Run :stop first.", "busy");
            return;
          }
          const orchCwd = req.cwd || this.state.getSnapshot().cwd;
          const verifyGate = resolveLoopGate(req.kind, req);
          let planSlug = req.planSlug;
          if (req.kind === "ulw-execute") {
            planSlug ??= readBoulderState(orchCwd)?.activePlan;
            const plan = planSlug && readPlan(orchCwd, planSlug);
            if (!plan) {
              replyErr(planSlug ? `Plan '${planSlug}' not found.` : "No active boulder plan.", "not_found");
              return;
            }
            const error = planExecutionError(plan, this.state.getSnapshot().sessionFile);
            if (error) {
              replyErr(error, "invalid_request");
              return;
            }
          } else if (!req.objective?.trim()) {
            replyErr("Ralph requires an objective.", "invalid_request");
            return;
          }
          const controller = new AbortController();
          this.activeOrchAbort = controller;

          const initial: OrchestrationSummary = {
            kind: req.kind,
            id: `${req.kind}-${Date.now().toString(36)}`,
            status: "running",
            objective: req.objective || planSlug || req.kind,
            iteration: 0,
            maxIterations: req.maxIterations ?? 5,
            planSlug,
          };
          this.state.setOrchestration(initial);
          this.writeStatusFile();
          this.scheduleStateBroadcast(true);

          const snapSession = this.state.getSnapshot().sessionId;
          const snapSessionFile = this.state.getSnapshot().sessionFile;

          this.activeOrchPromise = (async () => {
            try {
              const onProgress = (rec: {
                id: string;
                kind: "ralph" | "goal" | "ulw-execute" | "autoresearch";
                status: OrchestrationSummary["status"];
                objective: string;
                iteration: number;
                maxIterations: number;
                planSlug?: string;
              }) => {
                const plan = rec.planSlug ? readPlan(orchCwd, rec.planSlug) : null;
                this.state.setOrchestration({
                  kind: rec.kind,
                  id: rec.id,
                  status: rec.status,
                  objective: rec.objective,
                  iteration: rec.iteration,
                  maxIterations: rec.maxIterations,
                  planSlug: rec.planSlug,
                  planDone: plan?.doneCount,
                  planTotal: plan?.totalCount,
                });
                this.writeStatusFile();
                this.scheduleStateBroadcast(true);
              };

              if (req.kind === "ralph") {
                const res = await runRalphLoop({
                  cwd: orchCwd,
                  objective: req.objective!,
                  completionPromise: req.completionPromise,
                  maxIterations: req.maxIterations,
                  verifyGate,
                  includeQa: req.includeQa,
                  checkCommands: req.checkCommands,
                  model: req.model,
                  sessionId: snapSession,
                  streamOutput: false,
                  signal: controller.signal,
                  onProgress,
                });
                if (res.sessionId) {
                  this.state.setSessionMeta({ sessionId: res.sessionId, sessionFile: res.sessionFile, model: res.model });
                }
              } else {
                const res = await runBoulderExecute({
                  cwd: orchCwd,
                  planSlug,
                  worktreePath: req.worktreePath,
                  verifyGate,
                  includeQa: req.includeQa,
                  checkCommands: req.checkCommands,
                  makePr: req.makePr,
                  ship: req.ship,
                  maxIterations: req.maxIterations,
                  model: req.model,
                  sessionId: snapSession,
                  sessionFile: snapSessionFile,
                  streamOutput: false,
                  signal: controller.signal,
                  onProgress,
                });
                if (res.sessionId) {
                  this.state.setSessionMeta({ sessionId: res.sessionId, sessionFile: res.sessionFile, model: res.model });
                }
              }
            } finally {
              if (this.activeOrchAbort === controller) {
                this.activeOrchAbort = null;
              }
              this.activeOrchPromise = null;
              this.writeStatusFile();
              this.scheduleStateBroadcast(true);
            }
          })();

          replyOk({ started: true, orchestration: this.state.getSnapshot().orchestration });
          return;
        }

        case "orch_status": {
          replyOk({
            orchestration: this.state.getSnapshot().orchestration || null,
            tanWorkers: this.listTanSummaries(),
          });
          return;
        }

        case "orch_stop": {
          if (this.rejectStaleTarget(req.target, replyErr)) return;
          if (this.pendingRunStart) {
            replyErr("Work is starting. Wait for its owner to appear before stopping it.", "busy");
            return;
          }
          const reason = req.reason || "stop_command";
          if (req.workflowId) {
            const snap = this.state.getSnapshot();
            const current = snap.orchestration;
            const cwd = snap.cwd;
            const record = readLoopRecord(cwd, req.workflowId);
            const ownsWorkflow = current?.id === req.workflowId || current?.planSlug === req.workflowId;
            const ownsLoopRecord = !!this.activeOrchAbort && !!record && current?.kind === record.kind &&
              current.objective === record.objective && record.sessionId === snap.sessionId;
            const activeOwner = ownsWorkflow || ownsLoopRecord;
            const livePlan = !!this.activeOrchAbort && ownsWorkflow && current?.kind === "ulw-execute";
            let stoppedLoop = false;
            let abortedTurn = false;
            if (activeOwner && this.activeOrchAbort) {
              this.activeOrchAbort.abort();
              this.activeOrchAbort = null;
              stoppedLoop = true;
            } else {
              stoppedLoop = Boolean(stopLoopById(cwd, req.workflowId, reason));
            }
            const stoppedPlan = livePlan ? null : stopBoulderPlan(cwd, req.workflowId);
            if (activeOwner && current) {
              if (current.kind === "goal" && this.ompProc && !this.ompStdinClosed) {
                if (this.state.getSnapshot().status === "running") {
                  this.sendOmpFrame({ id: this.nextRpcId("abort"), type: "abort" });
                  abortedTurn = true;
                }
                this.sendOmpFrame({ id: this.nextRpcId("goal-stop"), type: "goal", op: "pause" });
              }
              this.state.setOrchestration({ ...current, status: "stopped" });
            }
            if (!activeOwner && !stoppedLoop && !stoppedPlan) {
              replyErr(`No active workflow '${req.workflowId}'.`, "not_found");
              return;
            }
            this.writeStatusFile();
            this.scheduleStateBroadcast(true);
            replyOk({ abortedTurn, stoppedLoop, stoppedBoulder: stoppedPlan?.activePlan || null, cancelledTan: 0, workflowId: req.workflowId });
            return;
          }
          let abortedTurn = false;
          if (this.state.getSnapshot().status === "running" && this.ompProc && !this.ompStdinClosed) {
            this.sendOmpFrame({ id: this.nextRpcId("abort"), type: "abort" });
            abortedTurn = true;
          }
          let stoppedLoop = false;
          if (this.activeOrchAbort) {
            this.activeOrchAbort.abort();
            this.activeOrchAbort = null;
            stoppedLoop = true;
          }
          if (this.ompProc && !this.ompStdinClosed && this.state.getSnapshot().orchestration?.kind === "goal") {
            this.sendOmpFrame({ id: this.nextRpcId("goal-pause"), type: "goal", op: "pause" });
          }
          const cancelledTan = this.stopAllTanWorkers();
          const stoppedTeam = this.teams?.active ?? false;
          this.predictions?.cancel();
          if (stoppedTeam) await this.teams!.stop();
          const fsStopped = stopAllOrchestration(this.state.getSnapshot().cwd, reason);
          const curOrch = this.state.getSnapshot().orchestration;
          if (curOrch && (curOrch.status === "running" || curOrch.status === "verifying" || curOrch.status === "paused")) {
            this.state.setOrchestration({ ...curOrch, status: "stopped" });
          }
          this.writeStatusFile();
          this.scheduleStateBroadcast(true);
          replyOk({
            abortedTurn,
            stoppedLoop,
            cancelledTan,
            stoppedTeam,
            stoppedLoops: fsStopped.stoppedLoops,
            stoppedBoulder: fsStopped.stoppedBoulder || null,
          });
          return;
        }

        case "ui_list": {
          replyOk({
            requests: this.uiBroker.listRequests(),
            summaries: this.uiBroker.listSummaries(),
          });
          return;
        }

        case "ui_claim": {
          const claim = this.uiBroker.claim(req.requestId, client.id);
          if (!claim.granted) {
            replyOk({ granted: false, reason: claim.reason, claimedByClientId: claim.claimedByClientId });
            return;
          }
          this.state.setPendingApprovals(this.uiBroker.listSummaries());
          this.broadcast({
            type: "ui_request_claimed",
            requestId: req.requestId,
            claimedByClientId: client.id,
          });
          this.scheduleStateBroadcast(true);
          replyOk({ granted: true, request: claim.request });
          return;
        }

        case "ui_release": {
          const released = this.uiBroker.release(req.requestId, client.id);
          if (released) {
            this.state.setPendingApprovals(this.uiBroker.listSummaries());
            this.broadcast({
              type: "ui_request_parked",
              request: released,
              pendingCount: this.uiBroker.getPendingCount(),
            });
            this.scheduleStateBroadcast(true);
          }
          replyOk({ released: Boolean(released) });
          return;
        }

        case "ui_response": {
          const resolved = this.uiBroker.resolve(req.requestId, client.id, req.response);
          if (!resolved.ok) {
            replyErr(resolved.reason);
            return;
          }
          this.sendOmpFrame(resolved.response as unknown as Record<string, unknown>);
          this.state.setPendingApprovals(this.uiBroker.listSummaries());
          this.writeStatusFile();
          this.broadcast({
            type: "ui_request_resolved",
            requestId: req.requestId,
            pendingCount: this.uiBroker.getPendingCount(),
          });
          this.scheduleStateBroadcast(true);
          replyOk({ resolved: true });
          return;
        }

        case "shutdown": {
          replyOk({ shuttingDown: true });
          setTimeout(() => {
            void this.shutdown("client_requested");
          }, 10);
          return;
        }
      }
    } catch (err) {
      replyErr(err instanceof Error ? err.message : String(err));
    } finally {
      if (this.pendingRunStart === req) this.pendingRunStart = undefined;
    }
  }

  private nextRpcId(prefix: string): string {
    return `${prefix}-${++this.rpcSeq}`;
  }

  private sendOmpFrame(frame: Record<string, unknown>): boolean {
    if (!this.ompProc || this.ompStdinClosed) return false;
    try {
      const stdin = this.ompProc.stdin;
      if (stdin && typeof stdin !== "number") {
        stdin.write(`${JSON.stringify(frame)}\n`);
        return true;
      }
      return false;
    } catch {
      this.ompStdinClosed = true;
      return false;
    }
  }

  private sendRpcAndWait(frame: Record<string, unknown>, timeoutMs = 15000): Promise<Record<string, unknown>> {
    const id = typeof frame.id === "string" && frame.id ? frame.id : this.nextRpcId("rpc");
    frame.id = id;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pendingRpcCalls.delete(id);
              reject(new Error(`RPC timeout waiting for response to ${String(frame.type)}`));
            }, timeoutMs)
          : undefined;
      this.pendingRpcCalls.set(id, { resolve, reject, timer });
      if (!this.sendOmpFrame(frame)) {
        clearTimeout(timer);
        this.pendingRpcCalls.delete(id);
        reject(new Error(`Failed to send ${String(frame.type)} to omp process`));
      }
    });
  }

  private async saveLocalHandoff(sessionId: string, cwd?: string): Promise<string> {
    // A synced shell may have no resident child yet. Don't start a persistent
    // session or reconfigure a warm child's model, tier or tools for a save.
    const proc = this.ompProc;
    if (!proc) {
      const { saveLocalHandoff } = await import("../rpc-cmd.ts");
      const bin = this.ompBin || this.env.OMP_ZSH_OMP_BIN?.trim() || "omp";
      return saveLocalHandoff(sessionId, captureOmpRuntime(bin, cwd || this.state.getSnapshot().cwd, this.env));
    }
    await requireLocalHandoff(this.ompRuntime!);
    if (this.ompProc !== proc || !this.ompReady || this.ompStdinClosed || this.state.getSnapshot().sessionId !== sessionId) {
      throw new Error("OMP session changed before the local handoff.");
    }
    return localHandoffPath(await this.sendRpcAndWait({ type: "handoff", local: true }));
  }

  private async ensureOmpChild(opts: OmpSpawnOptions): Promise<void> {
    const requestedSession = opts.sessionId || undefined;
    const snapshot = this.state.getSnapshot();
    // A launch ID can fill in missing get_state data only for a live child.
    // After :new or a cleared lease, only the daemon snapshot can authorize resume.
    const activeSession = snapshot.sessionId || (this.ompProc ? this.currentSpawnSessionId : undefined);
    const planning = snapshot.planModeEnabled && !this.currentSpawnPlanYolo;
    const explicitNewSession = opts.sessionId === "";
    // HUD/approval clients do not own the terminal. If they omit a snapshot,
    // keep the lead's last one, including an explicit empty (disabled) target.
    const effectiveOpts: OmpSpawnOptions = {
      ...opts,
      sessionId: requestedSession || (explicitNewSession ? "" : activeSession),
      scrollbackEnv: opts.scrollbackEnv ?? this.currentScrollbackEnv,
      // Don't restart a planning child just to suppress a per-turn side request.
      predictNext: this.predictionHost || opts.predictNext,
    };
    const nextSig = computeSpawnSignature(effectiveOpts);
    const modelChange = opts.model && opts.model !== this.currentSpawnModel ? splitModelSpec(opts.model) : undefined;

    const needsRestart =
      !this.ompProc ||
      this.ompStdinClosed ||
      nextSig !== this.currentSpawnSig ||
      // Only the CLI resolves unqualified model selectors. RPC needs a provider and exact ID.
      (modelChange && !modelChange.model.includes("/")) ||
      // Terminal deltas need a fresh process. Leave them unacknowledged for the next
      // non-planning turn rather than losing the resident's plan tools and approval handler.
      (!planning && Boolean(effectiveOpts.termContextEnv?.[ENV_TERM_COMMANDS])) ||
      (requestedSession !== undefined && activeSession !== undefined && requestedSession !== activeSession) ||
      (explicitNewSession && activeSession !== undefined);

    if (needsRestart) {
      if (planning) {
        throw new Error("These options would restart OMP and lose native plan mode. Use :plan native off first.");
      }
      await this.stopOmpChild();
      await this.spawnOmpChild(effectiveOpts, nextSig);
      return;
    }
    // Warm resident reuse: apply dynamic model / thinking / tier changes over RPC
    const thinking = modelChange?.thinking || opts.thinking;
    if (modelChange) {
      const slash = modelChange.model.indexOf("/");
      const response = await this.sendRpcAndWait({
        id: this.nextRpcId("set-model"), type: "set_model",
        provider: modelChange.model.slice(0, slash), modelId: modelChange.model.slice(slash + 1),
        thinkingLevel: thinking,
      }, 10000);
      if (response.success !== true) throw new Error(String(response.error || `Could not select ${opts.model}`));
      this.currentSpawnModel = opts.model;
      this.currentSpawnThinking = thinking;
    } else if (opts.thinking && !splitModelSpec(opts.model || "").thinking && opts.thinking !== this.currentSpawnThinking) {
      const response = await this.sendRpcAndWait(
        { id: this.nextRpcId("set-thinking"), type: "set_thinking_level", level: opts.thinking },
        10000,
      );
      if (response.success !== true) throw new Error(String(response.error || `Could not select ${opts.thinking}`));
      this.currentSpawnThinking = opts.thinking;
    }
    const desiredTier = opts.serviceTier || "";
    if (desiredTier !== (this.currentSpawnTier || "")) {
      const wantFast = desiredTier === "priority" || desiredTier === "fast" || desiredTier === "ultrafast";
      const wantSlow = desiredTier === "flex" || desiredTier === "slow";
      await this.sendRpcAndWait({ id: this.nextRpcId("fast"), type: "set_fast_mode", enabled: wantFast }, 5000).catch(() => {});
      await this.sendRpcAndWait({ id: this.nextRpcId("slow"), type: "set_slow_mode", enabled: wantSlow }, 5000).catch(() => {});
      this.currentSpawnTier = desiredTier;
    }
  }

  private async spawnOmpChild(opts: OmpSpawnOptions, spawnSig: string): Promise<void> {
    const cmd = buildDaemonOmpCmd(opts, this.env, this.ompBin);
    const childEnv = childEnvironment(opts, this.env);
    this.ompDecoder = new RpcFrameDecoder();
    this.ompStdinClosed = false;
    this.ompReady = false;
    this.ompReadyWaiters = [];
    this.currentSpawnSig = spawnSig;
    this.currentScrollbackEnv = opts.scrollbackEnv;
    this.supportsNativePlan = undefined;
    this.currentSpawnPlanYolo = !!opts.planYolo;
    this.currentSpawnSessionId = opts.sessionId;
    this.currentSpawnModel = opts.model;
    this.currentSpawnThinking = opts.thinking;
    this.currentSpawnTier = opts.serviceTier;
    if (opts.cwd) {
      this.state.setSessionMeta({ cwd: opts.cwd });
    }

    const cwd = opts.cwd || this.state.getSnapshot().cwd;
    this.leadToken = opts.teamTools && !opts.tools ? crypto.randomUUID() : undefined;
    if (this.leadToken) {
      childEnv.OMP_ZSH_TEAM_ROOT = cwd;
      childEnv.OMP_ZSH_TEAM_SOCKET = this.socketPath;
      childEnv.OMP_ZSH_TEAM_TOKEN = this.leadToken;
      delete childEnv.OMP_ZSH_TEAM_RUN;
    }
    const runtime = captureOmpRuntime(cmd[0]!, cwd, childEnv);
    if (runtime.path) cmd[0] = runtime.path;
    this.predictionHost = !!opts.predictNext;
    const proc = Bun.spawn(cmd, {
      cwd,
      env: childEnv,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      serialization: "json",
      ipc: opts.predictNext ? (event: PredictionEvent, child) => {
        if (child === this.ompProc) this.predictor().receive(event);
      } : undefined,
    });
    this.ompProc = proc;
    this.ompRuntime = runtime;

    const readyPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for omp --mode rpc ready frame"));
      }, 20000);
      this.ompReadyWaiters.push({
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });

    void this.pumpOmpStdout(proc);
    void this.pumpOmpStderr(proc);
    void proc.exited.then((code) => {
      if (this.ompProc !== proc) return;
      this.handleOmpExit(code);
    });

    await readyPromise;
    // Drain initial get_state before returning so a cold `state-init` response
    // can never race with `submit` transitioning status to `running`.
    await this.sendRpcAndWait({ id: this.nextRpcId("state-init"), type: "get_state" }, 2000).catch(() => {});
  }

  private async stopOmpChild(): Promise<void> {
    this.predictions?.cancel();
    this.predictions = undefined;
    this.predictionHost = false;
    this.leadToken = undefined;
    const proc = this.ompProc;
    if (!proc) return;
    this.ompProc = null;
    if (proc.connected) proc.disconnect();
    this.ompRuntime = undefined;
    this.ompReady = false;
    this.state.clearPlanMode();

    for (const [id, pending] of this.pendingRpcCalls) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(new Error("omp RPC process stopped"));
      this.pendingRpcCalls.delete(id);
    }
    this.pendingPromptAcks.clear();
    const cancelledIds = this.uiBroker.clearAll();
    if (cancelledIds.length > 0) {
      this.state.setPendingApprovals([]);
      for (const reqId of cancelledIds) {
        this.broadcast({ type: "ui_request_cancelled", requestId: reqId, pendingCount: 0 });
      }
    }

    if (!this.ompStdinClosed) {
      this.ompStdinClosed = true;
      try {
        const stdin = proc.stdin;
        if (stdin && typeof stdin !== "number") {
          stdin.end();
        }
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
      await Promise.race([
        proc.exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
      ]);
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }

  private handleOmpExit(exitCode: number): void {
    const interruptedPlan = this.state.getSnapshot().planModeEnabled ||
      (this.activeTurnPromptText && isNativePlanPrompt(this.activeTurnPromptText));
    this.ompProc = null;
    this.predictions?.cancel();
    this.predictions = undefined;
    this.predictionHost = false;
    this.ompRuntime = undefined;
    this.ompStdinClosed = true;
    this.ompReady = false;
    this.state.clearPlanMode();
    this.scheduleStateBroadcast();

    for (const waiter of this.ompReadyWaiters) {
      waiter.reject(new Error(`omp --mode rpc exited before ready (code ${exitCode})`));
    }
    this.ompReadyWaiters = [];

    for (const [id, pending] of this.pendingRpcCalls) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(new Error(`omp --mode rpc exited (code ${exitCode})`));
      this.pendingRpcCalls.delete(id);
    }
    this.pendingPromptAcks.clear();

    const cancelledIds = this.uiBroker.clearAll();
    if (cancelledIds.length > 0) {
      this.state.setPendingApprovals([]);
      for (const reqId of cancelledIds) {
        this.broadcast({ type: "ui_request_cancelled", requestId: reqId, pendingCount: 0 });
      }
    }

    if (this.state.getSnapshot().status === "running") {
      const completed = exitCode === 0 && !interruptedPlan;
      this.finishTurn(
        this.activePromptId,
        completed ? "completed" : "error",
        completed ? undefined : `omp exited unexpectedly (code ${exitCode})`,
        true,
      );
    }
  }

  private async pumpOmpStderr(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
    const stderr = proc.stderr;
    if (!stderr || typeof stderr === "number") return;
    const reader = stderr.getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const text = dec.decode(value, { stream: true }).trim();
        if (text && this.ompProc === proc) {
          this.state.applyRpcFrame({
            type: "extension_ui_request",
            method: "notify",
            notifyType: "error",
            message: text.slice(0, 240),
          });
          this.scheduleStateBroadcast();
        }
      }
    } catch {
      // ignore closed stream
    }
  }

  private async pumpOmpStdout(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
    const stdout = proc.stdout;
    if (!stdout || typeof stdout === "number") return;
    const reader = stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (this.ompProc !== proc) return;
        if (done) break;
        buf += dec.decode(value, { stream: true });
        while (true) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line || !line.startsWith("{")) continue;
          this.processOmpLine(line);
        }
      }
      if (buf.trim().startsWith("{")) {
        this.processOmpLine(buf.trim());
      }
    } catch {
      // ignore stream read error on exit
    }
  }

  private processOmpLine(line: string): void {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    let frame: Record<string, unknown> | null;
    try {
      frame = this.ompDecoder.push(raw);
    } catch {
      return;
    }
    if (!frame) return;
    this.handleOmpFrame(frame);
  }

  private async readNativePlanState(sessionId?: string, requireCommand = false): Promise<Record<string, unknown>> {
    const proc = this.ompProc;
    if (!proc || !this.ompReady || this.ompStdinClosed) throw new Error("No ready OMP session for native plan mode.");
    // Older hosts may accept an unknown slash command as model input. Require both
    // the live state field and the UI-enabled builtin, not a namesake custom command.
    const response = await this.sendRpcAndWait({ type: "get_state" }, 5000);
    const data = response.data as Record<string, unknown> | undefined;
    if (response.success !== true || response.command !== "get_state" || typeof data?.planModeEnabled !== "boolean") {
      throw new Error("OMP did not report native plan mode (get_state.planModeEnabled).");
    }
    if (requireCommand && this.supportsNativePlan === undefined) {
      await this.sendRpcAndWait({ type: "get_available_commands" }, 5000);
    }
    if (requireCommand && !this.supportsNativePlan) {
      throw new Error("This OMP does not support native /plan. Use a UI-enabled RPC session.");
    }
    if (this.ompProc !== proc || (sessionId && data.sessionId !== sessionId) || this.state.getSnapshot().sessionId !== data.sessionId) {
      throw new Error("The active OMP session changed while checking native plan mode.");
    }
    return data;
  }

  private async finishLocalPlanCommand(promptId: string, prompt: string, error?: string): Promise<void> {
    // A consumed builtin has no prompt_result. Even a refusal (e.g. plan.enabled=false)
    // is acknowledged as success; the state, not localized command_output, decides.
    const before = this.state.getSnapshot();
    const args = prompt.slice("/plan".length + 1).trim().toLowerCase();
    const expected = args ? args !== "off" : !before.planModeEnabled;
    try {
      const live = await this.readNativePlanState(before.sessionId);
      if (live.planModeEnabled !== expected) error ??= "OMP did not apply the requested native plan mode.";
    } catch (err) {
      error ??= err instanceof Error ? err.message : String(err);
    }
    if (this.activePromptId === promptId) this.finishTurn(promptId, error ? "error" : "completed", error, true);
  }

  private async refreshStateFromOmp(): Promise<void> {
    if (!this.ompProc || this.ompStdinClosed || !this.ompReady) return;
    try {
      await this.sendRpcAndWait({ id: this.nextRpcId("state"), type: "get_state" }, 5000);
    } catch {
      // ignore transient state refresh timeout
    }
  }
  private cancelPendingRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.retryTickTimer) {
      clearInterval(this.retryTickTimer);
      this.retryTickTimer = undefined;
    }
    this.retryActive = false;
  }

  private scheduleTurnRetry(promptId: string | undefined, errObj: unknown, errMsg: string | undefined): boolean {
    // A refused slash command must never turn into /retry of an unrelated transcript turn.
    if (this.activeTurnPromptText && isNativePlanPrompt(this.activeTurnPromptText) && !this.state.getSnapshot().planModeEnabled) return false;
    const policy = resolveRetryPolicy(this.env);
    if (!policy.enabled || this.retryAttempt >= policy.maxAttempts || this.shuttingDown || this.leaseHeldByTui) {
      return false;
    }
    const combinedMsg = errMsg || this.lastAssistantErrorMessage;
    if (!isRetryableError({ error: errObj, message: combinedMsg })) {
      return false;
    }
    const nextModel = this.activeTurnSpawnOpts?.fallbackModels?.[this.retryFallbackIndex];
    const fallback = nextModel && isFallbackEligible({ error: errObj, message: combinedMsg }) ? nextModel : undefined;
    if (fallback) {
      this.retryFallbackIndex++;
      this.activeTurnSpawnOpts = { ...this.activeTurnSpawnOpts, model: fallback };
    }
    const retryAfterMs = parseRetryAfterMs({ error: errObj, message: combinedMsg });
    const delayMs = computeRetryDelayMs(this.retryAttempt, policy, { retryAfterMs });
    this.retryAttempt++;
    this.retryActive = true;
    if (promptId) this.activePromptId = promptId;
    if (this.state.getSnapshot().status !== "running") {
      this.state.setStatus("running", this.activePromptId);
      this.writeStatusFile();
    }
    const attemptLabel = `${this.retryAttempt}/${policy.maxAttempts}`;
    const retryReason = formatRetryReason({ error: errObj, message: combinedMsg });
    const deadline = Date.now() + delayMs;
    const emitCountdown = (remainingMs: number) => {
      const label = `Retrying (${attemptLabel}) in ${formatRetryDuration(remainingMs)} · ${retryReason} (Ctrl-C to cancel)...`;
      this.state.setActivity(label, true);
      this.scheduleStateBroadcast(true);
    };

    const notice = `Transient error: ${retryReason} — retrying${fallback ? ` on ${fallback}` : ""} (${attemptLabel}) in ${formatRetryDuration(delayMs)} (Ctrl-C / :abort to cancel)…`;
    const notifyFrame: Record<string, unknown> = {
      type: "extension_ui_request",
      method: "notify",
      notifyType: "warning",
      message: notice,
    };
    this.state.applyRpcFrame(notifyFrame);
    this.broadcast({ type: "rpc_event", event: notifyFrame });
    emitCountdown(delayMs);

    if (delayMs > 1_000) {
      this.retryTickTimer = setInterval(() => {
        const rem = deadline - Date.now();
        if (rem <= 0) return;
        emitCountdown(rem);
      }, 1_000);
    }

    this.retryTimer = setTimeout(() => {
      this.cancelPendingRetry();
      if (this.shuttingDown || this.leaseHeldByTui || this.state.getSnapshot().status !== "running") {
        return;
      }
      void this.dispatchRetryAttempt(promptId);
    }, delayMs);
    return true;
  }

  private async dispatchRetryAttempt(promptId: string | undefined): Promise<void> {
    const pid = promptId || this.activePromptId || this.nextRpcId("prompt");
    this.activePromptId = pid;
    this.pendingSettlement = undefined;
    this.lastAssistantErrorMessage = undefined;
    this.state.setActivity("Retrying turn...", false);
    this.scheduleStateBroadcast(true);

    try {
      const spawnOpts: OmpSpawnOptions = {
        ...(this.activeTurnSpawnOpts || {}),
        cwd: this.activeTurnSpawnOpts?.cwd || this.state.getSnapshot().cwd,
      };
      await this.ensureOmpChild(spawnOpts);
      const snap = this.state.getSnapshot();
      const hasPersistedSession = Boolean(
        snap.sessionId && (snap.sessionFile || findSessionFile(snap.sessionId)),
      );
      const cmd: Record<string, unknown> = {
        id: pid,
        type: "prompt",
        message: hasPersistedSession ? "/retry" : this.activeTurnPromptText || "/retry",
      };
      if (!hasPersistedSession && this.activeTurnImages && this.activeTurnImages.length > 0) {
        cmd.images = this.activeTurnImages;
      }
      this.pendingPromptAcks.add(pid);
      if (!this.sendOmpFrame(cmd)) {
        this.pendingPromptAcks.delete(pid);
        this.finishTurn(pid, "error", "Failed to send retry prompt to omp process", true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.finishTurn(pid, "error", msg, true);
    }
  }

  private finishTurn(
    promptId: string | undefined,
    status: "completed" | "aborted" | "error",
    error: string | undefined,
    sessionSettled: boolean,
  ): void {
    this.cancelPendingRetry();
    const snap = this.state.getSnapshot();
    let sessionId = snap.sessionId;
    let sessionFile = snap.sessionFile;
    if (!sessionFile && sessionId) {
      sessionFile = findSessionFile(sessionId) || undefined;
    }
    if (!sessionId && sessionFile) {
      sessionId = extractSessionIdFromFile(sessionFile) || undefined;
    }
    const model = snap.model || (sessionFile ? readSessionModel(sessionFile) || undefined : undefined);
    this.state.setSessionMeta({ sessionId, sessionFile, model });
    if (sessionSettled && !this.leaseHeldByTui) {
      if (status === "completed" && promptId && sessionId && this.activeTurnSpawnOpts?.predictNext && this.activeTurnPromptText && this.nextAnswer) {
        this.predictions?.afterTurn(promptId, sessionId, this.activeTurnPromptText, this.nextAnswer);
      }
      this.nextAnswer = "";
      if (snap.orchestration?.kind === "goal" && snap.orchestration.status !== "paused") this.state.setOrchestration(undefined);
      this.state.setStatus("idle");
      this.activePromptId = undefined;
      this.pendingSettlement = undefined;
      this.retryAttempt = 0;
      this.retryFallbackIndex = 0;
      this.activeTurnPromptText = undefined;
      this.activeTurnImages = undefined;
      this.activeTurnSpawnOpts = undefined;
    }
    this.writeStatusFile();
    this.broadcast({
      type: "turn_ended",
      promptId,
      status,
      error,
      sessionSettled,
      predictionPending: this.predictions?.pending,
      sessionId,
      sessionFile,
      model,
    });
    this.scheduleStateBroadcast(true);
  }

  private handleOmpFrame(frame: Record<string, unknown>): void {
    const type = frame.type;

    if (type === "ready") {
      this.ompReady = true;
      const supported = Array.isArray(frame.supportedProtocolVersions) ? frame.supportedProtocolVersions : [];
      if (supported.includes(2)) {
        this.sendOmpFrame({ id: this.nextRpcId("proto"), type: "negotiate_protocol", protocolVersion: 2 });
      }
      // Enable live subagent progress updates immediately on ready;
      // `spawnOmpChild` awaits initial `get_state` right after ready resolves.
      this.sendOmpFrame({ id: this.nextRpcId("sub-sub"), type: "set_subagent_subscription", level: "progress" });
      const waiters = this.ompReadyWaiters;
      this.ompReadyWaiters = [];
      for (const w of waiters) w.resolve();
      return;
    }

    if (type === "available_commands_update" || (type === "response" && frame.command === "get_available_commands")) {
      const commands = type === "available_commands_update" ? frame.commands : (frame.data as Record<string, unknown> | undefined)?.commands;
      this.supportsNativePlan = frame.success !== false && Array.isArray(commands) &&
        commands.some((cmd) => cmd?.name === "plan" && cmd.source === "builtin");
    }
    if (type === "tool_execution_end" && frame.toolName === "propose") {
      // Approval takes effect after OMP re-reads the file and restores tools, not on UI reply.
      void this.refreshStateFromOmp();
    }

    if (type === "response" && typeof frame.id === "string") {
      const pending = this.pendingRpcCalls.get(frame.id);
      if (pending) {
        if (pending.timer !== undefined) clearTimeout(pending.timer);
        this.pendingRpcCalls.delete(frame.id);
        pending.resolve(frame);
      }
      if (this.pendingPromptAcks.delete(frame.id)) {
        const planPrompt = this.activeTurnPromptText && isNativePlanPrompt(this.activeTurnPromptText) ? this.activeTurnPromptText : undefined;
        if (frame.success === false) {
          const msg = typeof frame.error === "string" && frame.error ? frame.error : "Prompt failed";
          if (this.activePromptId === frame.id) {
            if (planPrompt) void this.finishLocalPlanCommand(frame.id, planPrompt, msg);
            else if (!this.scheduleTurnRetry(frame.id, frame.error, msg)) this.finishTurn(frame.id, "error", msg, true);
          }
          return;
        }
        const data = frame.data as Record<string, unknown> | undefined;
        if (this.activePromptId !== frame.id) return;
        if (data?.agentInvoked === false) {
          if (planPrompt) void this.finishLocalPlanCommand(frame.id, planPrompt);
          else this.finishTurn(frame.id, "completed", undefined, true);
        } else if (planPrompt) {
          void this.refreshStateFromOmp();
        }
        return;
      }
    }

    // Intercept interactive extension_ui_request into UiBroker
    if (type === "extension_ui_request") {
      const req = frame as unknown as RpcExtensionUIRequest;
      if (req.method === "cancel") {
        if (typeof req.targetId === "string" && this.uiBroker.cancel(req.targetId)) {
          this.state.setPendingApprovals(this.uiBroker.listSummaries());
          this.writeStatusFile();
          this.broadcast({
            type: "ui_request_cancelled",
            requestId: req.targetId,
            pendingCount: this.uiBroker.getPendingCount(),
          });
          this.scheduleStateBroadcast(true);
        }
        return;
      }

      if (isFireAndForgetUiMethod(req.method)) {
        this.state.applyRpcFrame(frame);
        this.broadcast({ type: "rpc_event", event: frame });
        this.scheduleStateBroadcast();
        return;
      }

      this.uiBroker.park(req);
      this.state.setPendingApprovals(this.uiBroker.listSummaries());
      this.writeStatusFile();
      this.broadcast({
        type: "ui_request_parked",
        request: req,
        pendingCount: this.uiBroker.getPendingCount(),
      });
      this.scheduleStateBroadcast(true);
      sendOrchestrationNotification(
        "omp-zsh approval needed",
        req.title || req.message || req.method,
        { env: this.env },
      );
      return;
    }

    // OMP may follow an already-settled prompt_result with session_settled.
    // Only an explicitly unsettled prompt needs that second terminal signal.
    if (type === "session_settled" && this.activePromptId && !this.pendingSettlement) return;
    const wasRunning = this.state.getSnapshot().status === "running";
    // Prediction traffic belongs to the editor, never to a transcript, replay or HUD.
    if (type === "response" && typeof frame.command === "string" && frame.command.startsWith("predict_")) return;
    const projection = this.state.applyRpcFrame(frame, !!this.activePromptId);
    if (type === "tool_execution_start" && this.recallBudget > 0) {
      const path = (frame.args as { path?: string } | undefined)?.path;
      if (typeof path === "string") this.recall(path.slice(0, 512));
    }
    if (type === "agent_start" || type === "auto_compaction_start") this.predictions?.cancel();

    // Record streamable frames in replay buffer for late-attaching :watch / HUD clients
    if (
      type === "message_start" ||
      type === "message_update" ||
      type === "message_end" ||
      type === "tool_execution_start" ||
      type === "tool_execution_end" ||
      type === "command_output" ||
      type === "btw_delta" ||
      type === "btw_record"
    ) {
      this.state.pushReplayEvent(frame);
    }

    if (type === "message_end") {
      const msg = frame.message as Record<string, unknown> | undefined;
      if (this.activeTurnSpawnOpts?.predictNext && msg?.role === "assistant" && Array.isArray(msg.content)) {
        const text = msg.content.findLast(part => part.type === "text");
        this.nextAnswer = typeof text?.text === "string" && msg.stopReason !== "aborted" && msg.stopReason !== "error" ? text.text : "";
      }
      if (msg && msg.role === "assistant" && msg.stopReason === "error" && typeof msg.errorMessage === "string") {
        this.lastAssistantErrorMessage = msg.errorMessage;
      }
    }

    // Broadcast raw RPC event to subscribed clients (attach, watch, hud)
    if (type !== "response") {
      this.broadcast({ type: "rpc_event", event: frame });
    }

    if (type === "prompt_result" || type === "session_settled") {
      const outcome = type === "prompt_result" ? frame : this.pendingSettlement;
      const promptId = typeof outcome?.id === "string" ? outcome.id : this.activePromptId;
      if (this.activePromptId ? promptId !== this.activePromptId : !wasRunning) return;
      if (promptId) this.pendingPromptAcks.delete(promptId);
      if (type === "prompt_result" && frame.sessionSettled === false) {
        this.pendingSettlement = frame;
        return;
      }
      this.pendingSettlement = undefined;
      const status = outcome?.status === "aborted" ? "aborted" : outcome?.status === "error" ? "error" : "completed";
      const errMsg = status === "error" ? extractPromptResultError(outcome?.error) : undefined;
      const owner = this.activePromptId;
      void this.refreshStateFromOmp().finally(() => {
        if (this.activePromptId !== owner) return;
        if (status === "error" && this.scheduleTurnRetry(promptId, outcome?.error, errMsg)) return;
        this.finishTurn(promptId, status, errMsg, true);
      });
      return;
    }

    if (projection.statusFileDirty) {
      this.writeStatusFile();
    }
    if (projection.changed) {
      this.scheduleStateBroadcast(projection.todosChanged || projection.statusFileDirty);
    }
  }

  // ---------------------------------------------------------------------------
  // Background `:tan` Tangential Workers (§2.4)
  // ---------------------------------------------------------------------------

  private listTanSummaries(): TanWorkerSummary[] {
    return [...this.tanWorkers.values()].map((h) => ({ ...h.summary }));
  }

  private syncTanSnapshot(): void {
    this.state.setTanWorkers(this.listTanSummaries());
    this.writeStatusFile();
    this.scheduleStateBroadcast(true);
  }

  private spawnTanWorker(prompt: string, cwd: string, model?: string, agentName?: string): TanWorkerSummary {
    const id = `tan-${++this.tanSeq}`;
    const summary: TanWorkerSummary = {
      id,
      prompt: prompt.slice(0, 200),
      status: "running",
      startedAt: Date.now(),
      outputTail: "",
    };
    const bin = this.ompBin || this.env.OMP_ZSH_OMP_BIN?.trim() || "omp";
    const cmd = [bin, "--mode", "rpc", "--no-session"];
    if (agentName) {
      const agentDir = getAgentDir(this.env);
      const agent = findAgentByName(discoverAgents(cwd, agentDir), agentName);
      if (!agent || agent.disabled) throw new Error(`Unknown or disabled worker agent: ${agentName}`);
      const compiled = compileAgentRunnerArgs(agent, { cwd, agentDir, hasModelOverride: Boolean(model) });
      cmd.push(...compiled.runnerArgs);
      if (compiled.resolvedModel) {
        const spec = splitModelSpec(compiled.resolvedModel);
        if (spec.thinking) {
          cmd[cmd.indexOf("--model") + 1] = spec.model;
          cmd.push("--thinking", spec.thinking);
        }
      }
    }
    if (model) {
      const { model: m, thinking } = splitModelSpec(model);
      if (m) cmd.push("--model", m);
      if (thinking) cmd.push("--thinking", thinking);
    }
    const proc = Bun.spawn(cmd, {
      cwd,
      env: this.env as Record<string, string>,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const handle: TanWorkerHandle = {
      summary,
      proc,
      stdinClosed: false,
      decoder: new RpcFrameDecoder(),
      fullText: "",
    };
    this.tanWorkers.set(id, handle);
    this.syncTanSnapshot();

    const sendTanFrame = (frame: Record<string, unknown>) => {
      if (!handle.proc || handle.stdinClosed) return;
      try {
        const stdin = handle.proc.stdin;
        if (stdin && typeof stdin !== "number") {
          stdin.write(`${JSON.stringify(frame)}\n`);
        }
      } catch {
        handle.stdinClosed = true;
      }
    };

    void (async () => {
      const stdout = proc.stdout;
      if (!stdout || typeof stdout === "number") return;
      const reader = stdout.getReader();
      const td = new TextDecoder();
      let buf = "";
      let promptSent = false;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += td.decode(value, { stream: true });
          while (true) {
            const nl = buf.indexOf("\n");
            if (nl === -1) break;
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line || !line.startsWith("{")) continue;
            let frame: Record<string, unknown> | null = null;
            try {
              frame = handle.decoder.push(JSON.parse(line) as Record<string, unknown>);
            } catch {
              continue;
            }
            if (!frame) continue;
            if (frame.type === "ready" && !promptSent) {
              promptSent = true;
              sendTanFrame({ id: `${id}-p1`, type: "prompt", message: prompt });
            } else if (frame.type === "message_update") {
              const ev = frame.assistantMessageEvent as Record<string, unknown> | undefined;
              if (ev && ev.type === "text_delta" && typeof ev.delta === "string") {
                handle.fullText += ev.delta;
                if (handle.fullText.length > 32768) {
                  handle.fullText = handle.fullText.slice(-32768);
                }
                handle.summary.outputTail = handle.fullText.slice(-600);
              }
            } else if (frame.type === "prompt_result") {
              if (frame.status === "aborted") {
                handle.summary.status = "cancelled";
              } else if (frame.status === "error") {
                handle.summary.status = "failed";
                handle.summary.error = extractPromptResultError(frame.error) || "tan worker failed";
              } else {
                handle.summary.status = "completed";
              }
              handle.summary.endedAt = Date.now();
              handle.stdinClosed = true;
              try {
                const stdin = proc.stdin;
                if (stdin && typeof stdin !== "number") stdin.end();
              } catch {
                // ignore
              }
            }
          }
        }
      } catch {
        // ignore closed pipe
      }
      const exitCode = await proc.exited;
      handle.proc = null;
      if (handle.summary.status === "running") {
        handle.summary.status = exitCode === 0 ? "completed" : "failed";
        handle.summary.endedAt = Date.now();
        if (exitCode !== 0 && !handle.summary.error) {
          handle.summary.error = `exited with code ${exitCode}`;
        }
      }
      this.syncTanSnapshot();
      sendOrchestrationNotification(`omp-zsh ${id} ${handle.summary.status}`, handle.summary.prompt, {
        env: this.env,
      });
    })();

    return { ...summary };
  }

  private cancelTanWorker(handle: TanWorkerHandle): void {
    if (handle.summary.status !== "running") return;
    handle.summary.status = "cancelled";
    handle.summary.endedAt = Date.now();
    if (handle.proc) {
      try {
        if (!handle.stdinClosed && handle.proc.stdin && typeof handle.proc.stdin !== "number") {
          handle.proc.stdin.write(`${JSON.stringify({ id: "tan-abort", type: "abort" })}\n`);
        }
      } catch {
        // ignore
      }
      try {
        handle.proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    this.syncTanSnapshot();
  }

  private stopAllTanWorkers(): number {
    let count = 0;
    for (const handle of this.tanWorkers.values()) {
      if (handle.summary.status === "running") {
        this.cancelTanWorker(handle);
        count++;
      }
    }
    return count;
  }
}

function parseServerCliArgs(argv: string[]): DaemonOptions {
  let shellPid = process.ppid;
  let cwd = process.cwd();
  let socketPath: string | undefined;
  let statusPath: string | undefined;
  let reapIntervalMs = 5000;
  let ompBin: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--shell-pid" && i + 1 < argv.length) {
      shellPid = Number.parseInt(argv[++i], 10);
    } else if (a === "--cwd" && i + 1 < argv.length) {
      cwd = argv[++i];
    } else if (a === "--socket" && i + 1 < argv.length) {
      socketPath = argv[++i];
    } else if (a === "--status" && i + 1 < argv.length) {
      statusPath = argv[++i];
    } else if (a === "--reap-ms" && i + 1 < argv.length) {
      reapIntervalMs = Number.parseInt(argv[++i], 10);
    } else if (a === "--omp-bin" && i + 1 < argv.length) {
      ompBin = argv[++i];
    }
  }

  return { shellPid, cwd, socketPath, statusPath, reapIntervalMs, ompBin };
}

if (import.meta.main) {
  const opts = parseServerCliArgs(process.argv.slice(2));
  const daemon = new OmpZshDaemon(opts);
  await daemon.start();

  const onSignal = () => {
    void daemon.shutdown("signal").finally(() => process.exit(0));
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  process.on("SIGHUP", onSignal);
}
