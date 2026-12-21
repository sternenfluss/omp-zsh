#!/usr/bin/env bun
import { createConnection, type Socket } from "node:net";
import { extractPromptImages, handleExtensionUiRequest, type RpcExtensionUIRequest } from "../rpc-ui.ts";
import {
  encodeFrame,
  getDaemonSocketPath,
  type DaemonClientRequest,
  type DaemonServerFrame,
  targetFromSnapshot,
  type DaemonSnapshot,
} from "../daemon/protocol.ts";
import {
  focusOwnerPane,
  normalizeHudAutoclose,
  shouldAutocloseHud,
  type HudAutoclosePolicy,
} from "../tmux/layout.ts";
import { buildHudScreenBuffer, renderHudLines, type ComposerMode } from "./render.ts";
import { statusShimmerEnabled } from "../next/status-shimmer.ts";

interface HudCliArgs {
  shellPid: number;
  socketPath: string;
  ownerPaneId?: string;
  streamMode: boolean;
  autoclose: HudAutoclosePolicy;
}

function parseHudArgs(argv: string[]): HudCliArgs {
  let shellPid = Number.parseInt(process.env.OMP_ZSH_OWNER_PID || String(process.ppid), 10);
  let socketPath = "";
  let ownerPaneId: string | undefined;
  let streamMode = false;
  let autoclose = normalizeHudAutoclose(process.env.OMP_ZSH_TMUX_TODO_AUTOCLOSE);

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--shell-pid" && i + 1 < argv.length) {
      shellPid = Number.parseInt(argv[++i], 10);
    } else if (a === "--socket" && i + 1 < argv.length) {
      socketPath = argv[++i];
    } else if (a === "--owner-pane" && i + 1 < argv.length) {
      ownerPaneId = argv[++i];
    } else if (a === "--stream") {
      streamMode = true;
    } else if (a === "--autoclose" && i + 1 < argv.length) {
      autoclose = normalizeHudAutoclose(argv[++i]);
    }
  }

  return {
    shellPid,
    socketPath: socketPath || getDaemonSocketPath(shellPid),
    ownerPaneId,
    streamMode,
    autoclose,
  };
}

class HudApp {
  private readonly args: HudCliArgs;
  private socket: Socket | null = null;
  private reqSeq = 0;
  private readonly pendingReqs = new Map<
    string,
    { resolve: (frame: DaemonServerFrame) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  private snapshot: DaemonSnapshot;
  private composerMode: ComposerMode = "steer";
  private composerText = "";
  private composerCursor = 0;
  private expandedTodos = false;
  private spinnerFrame = 0;
  private readonly statusShimmer = statusShimmerEnabled();
  private flashMessage: string | undefined;
  private flashTimer: ReturnType<typeof setTimeout> | undefined;
  private autocloseTimer: ReturnType<typeof setTimeout> | undefined;
  private renderTimer: ReturnType<typeof setTimeout> | undefined;
  private spinnerTimer: ReturnType<typeof setInterval> | undefined;
  private inApprovalModal = false;
  private exiting = false;
  private buf = "";

  constructor(args: HudCliArgs) {
    this.args = args;
    this.snapshot = {
      daemonPid: 0,
      shellPid: args.shellPid,
      status: "idle",
      cwd: process.cwd(),
      activityLabel: "Connecting to omp-zshd...",
      activityItalic: false,
      todoPhases: [],
      todoDone: 0,
      todoTotal: 0,
      queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
      subagents: [],
      pendingApprovals: [],
      recentActivity: [],
      streamTail: [],
      updatedAt: Date.now(),
    };
  }

  async run(): Promise<number> {
    await this.connect();

    this.enterAltScreen();
    this.setupKeyboard();
    this.setupSignals();

    this.spinnerTimer = setInterval(() => {
      if (this.inApprovalModal) return;
      if (this.snapshot.status === "running" || this.snapshot.subagents.some((s) => s.status === "running")) {
        this.spinnerFrame = (this.spinnerFrame + 1) % 10;
        this.scheduleRender();
      }
    }, 100);

    await this.sendRequest({ reqId: this.nextId(), type: "subscribe", replay: this.args.streamMode, role: "hud" });
    if (process.env.TMUX_PANE) {
      void this.sendRequest({ reqId: this.nextId(), type: "set_hud_pane", paneId: process.env.TMUX_PANE }).catch(() => {});
    }

    this.renderNow();

    await new Promise<void>((resolve) => {
      this.onExitResolve = resolve;
    });

    this.cleanup();
    return 0;
  }

  private onExitResolve: (() => void) | null = null;

  private exit(): void {
    if (this.exiting) return;
    this.exiting = true;
    if (process.env.TMUX_PANE && this.socket && !this.socket.destroyed) {
      try {
        this.socket.write(encodeFrame({ reqId: this.nextId(), type: "set_hud_pane" }));
      } catch {
        // ignore
      }
    }
    this.onExitResolve?.();
  }

  private nextId(): string {
    return `hud-${++this.reqSeq}`;
  }

  private connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = createConnection(this.args.socketPath);
      sock.once("connect", () => {
        this.socket = sock;
        sock.on("data", (chunk) => this.onSocketData(chunk.toString("utf8")));
        sock.on("close", () => this.exit());
        sock.on("error", () => this.exit());
        resolve();
      });
      sock.once("error", (err) => reject(err));
    });
  }

  private sendRequest(req: DaemonClientRequest, timeoutMs = 10000): Promise<DaemonServerFrame> {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(new Error("Daemon socket closed"));
        return;
      }
      const timer = setTimeout(() => {
        this.pendingReqs.delete(req.reqId);
        reject(new Error(`Request timeout: ${req.type}`));
      }, timeoutMs);
      this.pendingReqs.set(req.reqId, { resolve, reject, timer });
      try {
        this.socket.write(encodeFrame(req));
      } catch (err) {
        clearTimeout(timer);
        this.pendingReqs.delete(req.reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private onSocketData(chunk: string): void {
    this.buf += chunk;
    while (true) {
      const nl = this.buf.indexOf("\n");
      if (nl === -1) break;
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let frame: DaemonServerFrame;
      try {
        frame = JSON.parse(line) as DaemonServerFrame;
      } catch {
        continue;
      }
      this.handleFrame(frame);
    }
  }

  private handleFrame(frame: DaemonServerFrame): void {
    if (frame.type === "response") {
      const pending = this.pendingReqs.get(frame.reqId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingReqs.delete(frame.reqId);
        pending.resolve(frame);
      }
      return;
    }

    if (frame.type === "snapshot" || frame.type === "state_update") {
      this.snapshot = frame.snapshot;
      this.evaluateAutoclose();
      this.scheduleRender();
      return;
    }

    if (frame.type === "turn_started") {
      this.cancelAutoclose();
      this.scheduleRender();
      return;
    }

    if (frame.type === "turn_ended") {
      this.evaluateAutoclose();
      this.scheduleRender();
      return;
    }

    if (frame.type === "ui_request_parked") {
      this.cancelAutoclose();
      this.setFlash("⚠ Approval requested — press Ctrl-A to respond");
      this.scheduleRender();
      return;
    }

    if (frame.type === "daemon_shutdown") {
      this.exit();
    }
  }

  private setFlash(msg: string, ms = 3000): void {
    this.flashMessage = msg;
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => {
      this.flashMessage = undefined;
      this.scheduleRender();
    }, ms);
  }

  private cancelAutoclose(): void {
    if (this.autocloseTimer) {
      clearTimeout(this.autocloseTimer);
      this.autocloseTimer = undefined;
    }
  }

  private evaluateAutoclose(): void {
    const wantClose = shouldAutocloseHud(
      this.args.autoclose,
      this.snapshot,
      this.composerText.length > 0 || this.inApprovalModal,
    );
    if (!wantClose) {
      this.cancelAutoclose();
      return;
    }
    if (this.autocloseTimer) return;
    const graceMs = Number.parseInt(process.env.OMP_ZSH_TMUX_AUTOCLOSE_MS || "6000", 10) || 6000;
    this.autocloseTimer = setTimeout(() => {
      this.autocloseTimer = undefined;
      if (
        shouldAutocloseHud(
          this.args.autoclose,
          this.snapshot,
          this.composerText.length > 0 || this.inApprovalModal,
        )
      ) {
        this.exit();
      }
    }, graceMs);
  }

  private enterAltScreen(): void {
    if (process.stdout.isTTY) {
      process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H");
    }
  }

  private leaveAltScreen(): void {
    if (process.stdout.isTTY) {
      process.stdout.write("\x1b[?25h\x1b[?1049l");
    }
  }

  private scheduleRender(): void {
    if (this.inApprovalModal || this.exiting) return;
    if (this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      this.renderNow();
    }, 45);
  }

  private renderNow(): void {
    if (this.inApprovalModal || this.exiting) return;
    const width = process.stdout.columns || 40;
    const height = process.stdout.rows || 14;
    const lines = renderHudLines({
      snapshot: this.snapshot,
      width,
      height,
      spinnerFrame: this.spinnerFrame,
      composerMode: this.composerMode,
      composerText: this.composerText,
      composerCursor: this.composerCursor,
      expandedTodos: this.expandedTodos,
      streamMode: this.args.streamMode,
      flashMessage: this.flashMessage,
      statusShimmer: this.statusShimmer,
    });
    process.stdout.write(buildHudScreenBuffer(lines));
  }

  private readonly onStdinData = (chunk: Buffer) => {
    if (this.inApprovalModal || this.exiting) return;
    const str = chunk.toString("utf8");
    this.handleKeyInput(str);
  };

  private setupKeyboard(): void {
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode?.(true);
      } catch {
        // ignore
      }
      process.stdin.resume();
      process.stdin.on("data", this.onStdinData);
    }
  }

  private setupSignals(): void {
    process.on("SIGWINCH", () => this.scheduleRender());
    process.on("SIGTERM", () => this.exit());
    process.on("SIGINT", () => this.exit());
  }

  private handleKeyInput(input: string): void {
    // Handle common escape sequences first
    if (input === "\x1b[D") {
      // Left arrow
      if (this.composerCursor > 0) this.composerCursor--;
      this.scheduleRender();
      return;
    }
    if (input === "\x1b[C") {
      // Right arrow
      if (this.composerCursor < this.composerText.length) this.composerCursor++;
      this.scheduleRender();
      return;
    }
    if (input === "\x1b[H" || input === "\x1bOH") {
      this.composerCursor = 0;
      this.scheduleRender();
      return;
    }
    if (input === "\x1b[F" || input === "\x1bOF") {
      this.composerCursor = this.composerText.length;
      this.scheduleRender();
      return;
    }
    if (input === "\x1b[3~") {
      // Delete
      if (this.composerCursor < this.composerText.length) {
        this.composerText =
          this.composerText.slice(0, this.composerCursor) +
          this.composerText.slice(this.composerCursor + 1);
        this.evaluateAutoclose();
        this.scheduleRender();
      }
      return;
    }
    if (
      input === "\x1b[1;3D" ||
      input === "\x1b[1;3:1D" ||
      input === "\x1b[1;5D" ||
      input === "\x1bb" ||
      input === "\x1bB" ||
      /^\x1b\[(?:98|66)(?::\d+)*;(?:3|4)(?::[12])?u$/.test(input) ||
      /^\x1b\[27;(?:3|4);(?:98|66)~$/.test(input)
    ) {
      // Alt-Left / Ctrl-Left / Alt-B (legacy, CSI-u, modifyOtherKeys) -> focus back to owner Zsh pane
      focusOwnerPane(this.args.ownerPaneId);
      return;
    }
    if (/^\x1b\[(?:99|67)(?::\d+)*;5(?::[12])?u$/.test(input) || /^\x1b\[27;5;(?:99|67)~$/.test(input)) {
      this.exit();
      return;
    }
    if (/^\x1b\[\d+(?::\d+)*;\d+:3u$/.test(input)) {
      // Ignore Kitty/CSI-u key release events
      return;
    }
    if (input === "\x1b") {
      // Bare Escape: clear draft, or jump back to shell pane if already empty
      if (this.composerText.length > 0) {
        this.composerText = "";
        this.composerCursor = 0;
        this.evaluateAutoclose();
        this.scheduleRender();
      } else {
        focusOwnerPane(this.args.ownerPaneId);
      }
      return;
    }

    // Single-byte control keys and printable characters
    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      const code = ch.charCodeAt(0);

      if (code === 3) {
        // Ctrl-C -> close HUD
        this.exit();
        return;
      }
      if (code === 4) {
        // Ctrl-D -> close HUD if empty, else delete char
        if (this.composerText.length === 0) {
          this.exit();
          return;
        }
        if (this.composerCursor < this.composerText.length) {
          this.composerText =
            this.composerText.slice(0, this.composerCursor) +
            this.composerText.slice(this.composerCursor + 1);
        }
        continue;
      }
      if (code === 9) {
        // Tab -> cycle composer mode: steer -> queue -> btw
        this.composerMode =
          this.composerMode === "steer"
            ? "queue"
            : this.composerMode === "queue"
              ? "btw"
              : "steer";
        this.scheduleRender();
        continue;
      }
      if (code === 13 || code === 10) {
        // Enter -> submit composer
        void this.submitComposer();
        continue;
      }
      if (code === 127 || code === 8) {
        // Backspace
        if (this.composerCursor > 0) {
          this.composerText =
            this.composerText.slice(0, this.composerCursor - 1) +
            this.composerText.slice(this.composerCursor);
          this.composerCursor--;
          this.evaluateAutoclose();
        }
        continue;
      }
      if (code === 21) {
        // Ctrl-U -> clear composer line
        this.composerText = "";
        this.composerCursor = 0;
        this.evaluateAutoclose();
        continue;
      }
      if (code === 23) {
        // Ctrl-W -> delete previous word
        const before = this.composerText.slice(0, this.composerCursor).replace(/\S+\s*$/, "");
        const after = this.composerText.slice(this.composerCursor);
        this.composerText = before + after;
        this.composerCursor = before.length;
        this.evaluateAutoclose();
        continue;
      }
      if (code === 1) {
        // Ctrl-A -> claim & respond to pending approval if any; else Home
        if (this.snapshot.pendingApprovals.length > 0) {
          void this.handleApproveInHud();
        } else {
          this.composerCursor = 0;
        }
        continue;
      }
      if (code === 5) {
        // Ctrl-E -> End
        this.composerCursor = this.composerText.length;
        continue;
      }
      if (code === 20) {
        // Ctrl-T -> toggle compact/expanded todos
        this.expandedTodos = !this.expandedTodos;
        continue;
      }
      if (code === 24) {
        // Ctrl-X -> abort active turn
        void this.sendRequest({ reqId: this.nextId(), type: "abort", target: targetFromSnapshot(this.snapshot) })
          .then(() => this.setFlash("Sent abort to omp"))
          .catch((e) => this.setFlash(`Abort failed: ${e.message}`));
        continue;
      }
      if (code === 16) {
        // Ctrl-P -> promote oldest follow-up to steering
        const firstFu = this.snapshot.queuedMessages.followUp[0];
        if (firstFu) {
          void this.sendRequest({
            reqId: this.nextId(),
            type: "promote_queued_message",
            message: firstFu,
            target: targetFromSnapshot(this.snapshot),
          })
            .then(() => this.setFlash("Promoted queued follow-up → steer"))
            .catch((e) => this.setFlash(`Promote failed: ${e.message}`));
        } else {
          this.setFlash("No follow-up message to promote");
        }
        continue;
      }
      if (code === 11) {
        // Ctrl-K -> pop newest queued follow-up (or non-live steering)
        const fu = this.snapshot.queuedMessages.followUp;
        const st = this.snapshot.queuedMessages.steering;
        if (fu.length > 0) {
          const msg = fu[fu.length - 1];
          void this.sendRequest({
            reqId: this.nextId(),
            type: "remove_queued_message",
            message: msg,
            queue: "followUp",
            target: targetFromSnapshot(this.snapshot),
          })
            .then(() => this.setFlash("Removed queued follow-up"))
            .catch((e) => this.setFlash(`Remove failed: ${e.message}`));
        } else if (st.length > this.snapshot.queuedMessages.liveSteered) {
          const msg = st[st.length - 1];
          void this.sendRequest({
            reqId: this.nextId(),
            type: "remove_queued_message",
            message: msg,
            queue: "steering",
            target: targetFromSnapshot(this.snapshot),
          })
            .then(() => this.setFlash("Removed queued steering message"))
            .catch((e) => this.setFlash(`Remove failed: ${e.message}`));
        } else {
          this.setFlash("No removable queued message");
        }
        continue;
      }

      // Skip unhandled control chars (NOTE: Ctrl-B=2 and Ctrl-S=19 are intentionally ignored!)
      if (code < 32) continue;

      this.composerText =
        this.composerText.slice(0, this.composerCursor) + ch + this.composerText.slice(this.composerCursor);
      this.composerCursor++;
      this.cancelAutoclose();
    }

    this.scheduleRender();
  }

  private async submitComposer(): Promise<void> {
    const raw = this.composerText.trim();
    if (!raw) return;

    this.composerText = "";
    this.composerCursor = 0;
    this.scheduleRender();

    // Support quick prefix overrides even while in default steer mode
    let mode = this.composerMode;
    let text = raw;
    if (mode === "steer" && text.startsWith("+ ")) {
      mode = "queue";
      text = text.slice(2).trim();
    } else if (mode === "steer" && text.startsWith("; ")) {
      mode = "btw";
      text = text.slice(2).trim();
    }
    if (!text) return;

    try {
      if (mode === "btw") {
        const res = await this.sendRequest({ reqId: this.nextId(), type: "btw", question: text, target: targetFromSnapshot(this.snapshot) });
        if (res.type === "response" && !res.ok) {
          this.setFlash(`btw error: ${res.error}`);
        } else {
          this.setFlash("Sent /btw side question");
        }
        return;
      }

      const { message, images } = extractPromptImages(text, this.snapshot.cwd);
      if (mode === "queue" && this.snapshot.status === "running") {
        const res = await this.sendRequest({
          reqId: this.nextId(),
          type: "follow_up",
          message,
          images: images.length > 0 ? images : undefined,
          target: targetFromSnapshot(this.snapshot),
        });
        if (res.type === "response" && !res.ok) {
          this.setFlash(`Queue error: ${res.error}`);
        } else {
          this.setFlash("Queued follow-up");
        }
        return;
      }

      if (this.snapshot.status === "running") {
        const res = await this.sendRequest({
          reqId: this.nextId(),
          type: "steer",
          message,
          images: images.length > 0 ? images : undefined,
          target: targetFromSnapshot(this.snapshot),
        });
        if (res.type === "response" && !res.ok) {
          this.setFlash(`Steer error: ${res.error}`);
        } else {
          this.setFlash("↪ Steered active turn");
        }
      } else {
        const res = await this.sendRequest({
          reqId: this.nextId(),
          type: "submit",
          prompt: message,
          images: images.length > 0 ? images : undefined,
          spawn: {
            cwd: this.snapshot.cwd,
            sessionId: this.snapshot.sessionId,
            model: this.snapshot.model,
          },
          target: targetFromSnapshot(this.snapshot),
        });
        if (res.type === "response" && !res.ok) {
          this.setFlash(`Submit error: ${res.error}`);
        } else {
          this.setFlash("Started turn");
        }
      }
    } catch (err) {
      this.setFlash(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.scheduleRender();
    }
  }

  private async handleApproveInHud(): Promise<void> {
    if (this.inApprovalModal) return;
    const first = this.snapshot.pendingApprovals[0];
    if (!first) return;

    const claimResp = await this.sendRequest({
      reqId: this.nextId(),
      type: "ui_claim",
      requestId: first.id,
    }).catch(() => null);
    if (!claimResp || claimResp.type !== "response" || !claimResp.ok || !claimResp.data?.granted) {
      this.setFlash("Approval already claimed by another pane");
      this.scheduleRender();
      return;
    }
    const uiReq = claimResp.data.request as RpcExtensionUIRequest;

    this.inApprovalModal = true;
    if (process.stdin.isTTY) {
      process.stdin.off("data", this.onStdinData);
      try {
        process.stdin.setRawMode?.(false);
      } catch {
        // ignore
      }
    }
    this.leaveAltScreen();

    try {
      const response = await handleExtensionUiRequest(uiReq);
      if (response) {
        await this.sendRequest({
          reqId: this.nextId(),
          type: "ui_response",
          requestId: uiReq.id,
          response,
        });
        this.setFlash("Approval sent");
      } else {
        await this.sendRequest({ reqId: this.nextId(), type: "ui_release", requestId: uiReq.id }).catch(() => {});
      }
    } catch {
      await this.sendRequest({ reqId: this.nextId(), type: "ui_release", requestId: uiReq.id }).catch(() => {});
    } finally {
      this.inApprovalModal = false;
      this.enterAltScreen();
      if (process.stdin.isTTY) {
        try {
          process.stdin.setRawMode?.(true);
        } catch {
          // ignore
        }
        process.stdin.on("data", this.onStdinData);
      }
      this.renderNow();
    }
  }

  private cleanup(): void {
    this.cancelAutoclose();
    if (this.flashTimer) clearTimeout(this.flashTimer);
    if (this.renderTimer) clearTimeout(this.renderTimer);
    if (this.spinnerTimer) clearInterval(this.spinnerTimer);
    if (process.stdin.isTTY) {
      process.stdin.off("data", this.onStdinData);
      try {
        process.stdin.setRawMode?.(false);
      } catch {
        // ignore
      }
      process.stdin.pause();
    }
    this.leaveAltScreen();
    if (this.socket && !this.socket.destroyed) {
      this.socket.end();
    }
  }
}

if (import.meta.main) {
  const args = parseHudArgs(process.argv.slice(2));
  const app = new HudApp(args);
  const code = await app.run().catch((err) => {
    process.stderr.write(`omp-zsh HUD error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  });
  process.exit(code);
}
