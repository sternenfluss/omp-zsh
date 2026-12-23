import { fileURLToPath } from "node:url";
import { StreamingMarkdownRenderer } from "../markdown.ts";
import { splitModelSpec } from "../models.ts";
import {
  RpcFrameDecoder,
  extractPromptResultError,
  handleExtensionUiRequest,
  isFireAndForgetUiMethod,
  type RpcExtensionUIRequest,
} from "../rpc-ui.ts";
import { extractSessionIdFromFile, findSessionFile, readSessionModel } from "../session.ts";
import { ENV_TERM_COMMANDS } from "../term-context.ts";
import { detectScrollbackBackend } from "./scrollback.ts";

export interface RpcTurnOptions {
  prompt: string;
  cwd: string;
  sessionId?: string;
  noSession?: boolean;
  model?: string;
  thinking?: string;
  tools?: string;
  approvalMode?: string;
  serviceTier?: string;
  addDirs?: string[];
  allowHome?: boolean;
  appendSystemPrompt?: string;
  systemPrompt?: string;
  streamOutput?: boolean;
  env?: Record<string, string | undefined>;
  ompBin?: string;
  signal?: AbortSignal;
  onToolStart?: (toolName: string, args: unknown) => void;
  onTextDelta?: (delta: string) => void;
}

export interface RpcTurnResult {
  ok: boolean;
  status: "completed" | "aborted" | "error";
  text: string;
  error?: string;
  sessionId?: string;
  sessionFile?: string;
  model?: string;
  toolCalls: number;
}

export type TurnExecutor = (opts: RpcTurnOptions) => Promise<RpcTurnResult>;

export function buildRpcTurnCmd(opts: RpcTurnOptions): string[] {
  const env = opts.env || process.env;
  const bin = opts.ompBin || env.OMP_ZSH_OMP_BIN?.trim() || "omp";
  const cmd = [bin, "--mode", "rpc"];
  if (opts.noSession) {
    cmd.push("--no-session");
  } else if (opts.sessionId) {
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
  if (env.OMP_ZSH_TEAM_SOCKET && env.OMP_ZSH_TEAM_RUN) {
    cmd.push("-e", fileURLToPath(new URL("./team/tools.ts", import.meta.url)));
  }
  if (opts.systemPrompt) {
    cmd.push("--system-prompt", opts.systemPrompt);
  } else if (opts.appendSystemPrompt) {
    cmd.push("--append-system-prompt", opts.appendSystemPrompt);
  }
  if (
    env[ENV_TERM_COMMANDS] ||
    env.OMP_ZSH_ORCH === "1" ||
    env.OMP_ZSH_WRITE_GUARD === "1" ||
    env.OMP_ZSH_RULES_INJECTOR === "1" ||
    detectScrollbackBackend(env) !== null
  ) {
    const extPath = fileURLToPath(new URL("../term-context-ext.ts", import.meta.url));
    cmd.push("-e", extPath);
  }
  return cmd;
}

/**
 * Executes one complete `omp --mode rpc` prompt turn, streaming optional output
 * and returning captured assistant text + session metadata cleanly.
 */
export async function executeRpcTurn(opts: RpcTurnOptions): Promise<RpcTurnResult> {
  const env = opts.env || process.env;
  const cmd = buildRpcTurnCmd(opts);
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: env as Record<string, string>,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const decoder = new RpcFrameDecoder();
  const isTTY = Boolean(process.stdout.isTTY);
  const renderer = opts.streamOutput ? new StreamingMarkdownRenderer({ isTTY }) : null;

  let stdinClosed = false;
  let promptSent = false;
  let promptResultSeen = false;
  let finalStatus: "completed" | "aborted" | "error" = "completed";
  let finalError: string | undefined;
  let sessionId = opts.sessionId;
  let sessionFile: string | undefined;
  let model: string | undefined;
  let toolCalls = 0;
  let capturedText = "";
  let currentMsgText = "";
  let stderrBuf = "";

  const sendFrame = (frame: Record<string, unknown>) => {
    if (stdinClosed) return;
    try {
      proc.stdin.write(`${JSON.stringify(frame)}\n`);
    } catch {
      stdinClosed = true;
    }
  };

  const closeStdin = () => {
    if (stdinClosed) return;
    stdinClosed = true;
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
  };

  const onAbort = () => {
    finalStatus = "aborted";
    sendFrame({ id: "orch-abort", type: "abort" });
    setTimeout(() => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }, 300);
  };
  if (opts.signal) {
    if (opts.signal.aborted) {
      onAbort();
    } else {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const activeUi = new Map<string, AbortController>();
  let uiChain: Promise<void> = Promise.resolve();
  const promptId = "orch-prompt-1";

  const pumpStderr = (async () => {
    const reader = proc.stderr.getReader();
    const td = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        stderrBuf += td.decode(value, { stream: true });
      }
    } catch {
      // ignore
    }
  })();

  const handleFrame = (frame: Record<string, unknown>) => {
    const type = frame.type;
    if (type === "ready" && !promptSent) {
      if (opts.signal?.aborted) return closeStdin();
      promptSent = true;
      const supported = Array.isArray(frame.supportedProtocolVersions) ? frame.supportedProtocolVersions : [];
      if (supported.includes(2)) {
        sendFrame({ id: "orch-proto", type: "negotiate_protocol", protocolVersion: 2 });
      }
      sendFrame({ id: "orch-state-pre", type: "get_state" });
      sendFrame({ id: promptId, type: "prompt", message: opts.prompt });
      return;
    }

    if (type === "response") {
      if (frame.id === promptId && frame.success === false) {
        finalStatus = "error";
        finalError = typeof frame.error === "string" ? frame.error : "Prompt request failed";
        closeStdin();
        return;
      }
      if (frame.command === "get_state" && frame.success !== false && frame.data && typeof frame.data === "object") {
        const data = frame.data as Record<string, unknown>;
        if (typeof data.sessionId === "string" && data.sessionId) sessionId = data.sessionId;
        if (typeof data.sessionFile === "string" && data.sessionFile) sessionFile = data.sessionFile;
        if (data.model && typeof data.model === "object") {
          const m = data.model as Record<string, unknown>;
          if (typeof m.id === "string" && m.id) {
            model = typeof m.provider === "string" && m.provider ? `${m.provider}/${m.id}` : m.id;
          }
        }
        if (promptResultSeen) {
          closeStdin();
        }
      }
      return;
    }

    if (type === "extension_ui_request") {
      const req = frame as unknown as RpcExtensionUIRequest;
      if (req.method === "cancel") {
        if (req.targetId) activeUi.get(req.targetId)?.abort();
        return;
      }
      if (isFireAndForgetUiMethod(req.method)) return;
      const ctrl = new AbortController();
      activeUi.set(req.id, ctrl);
      uiChain = uiChain.then(async () => {
        const signal = opts.signal ? AbortSignal.any([ctrl.signal, opts.signal]) : ctrl.signal;
        try {
          if (signal.aborted || stdinClosed) return;
          const response = await handleExtensionUiRequest(req, {
            tty: opts.streamOutput && process.stdout.isTTY ? undefined : null,
            signal,
          });
          if (response && !signal.aborted) sendFrame(response as unknown as Record<string, unknown>);
        } finally {
          activeUi.delete(req.id);
        }
      });
      return;
    }

    if (type === "tool_execution_start") {
      toolCalls++;
      const name = typeof frame.toolName === "string" ? frame.toolName : "tool";
      opts.onToolStart?.(name, frame.args);
      return;
    }

    if (type === "message_start") {
      currentMsgText = "";
      return;
    }

    if (type === "message_update") {
      const ev = frame.assistantMessageEvent as Record<string, unknown> | undefined;
      if (ev && ev.type === "text_delta" && typeof ev.delta === "string") {
        currentMsgText += ev.delta;
        capturedText += ev.delta;
        opts.onTextDelta?.(ev.delta);
        if (renderer) {
          const chunk = renderer.push(ev.delta);
          if (chunk) process.stdout.write(chunk);
        }
      }
      return;
    }

    if (type === "message_end") {
      const msg = frame.message as Record<string, unknown> | undefined;
      if (msg && msg.role === "assistant" && !currentMsgText && Array.isArray(msg.content)) {
        const fallback = msg.content
          .filter((b): b is { type: string; text: string } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"))
          .map((b) => b.text)
          .join("");
        if (fallback) {
          capturedText += (capturedText ? "\n" : "") + fallback;
          opts.onTextDelta?.(fallback);
          if (renderer) {
            const chunk = renderer.push(fallback);
            if (chunk) process.stdout.write(chunk);
          }
        }
      }
      return;
    }

    if (type === "prompt_result") {
      promptResultSeen = true;
      if (frame.status === "aborted") {
        finalStatus = "aborted";
      } else if (frame.status === "error") {
        finalStatus = "error";
        finalError = extractPromptResultError(frame.error) || "Turn failed";
      }
      sendFrame({ id: "orch-state-post", type: "get_state" });
      setTimeout(() => closeStdin(), 400);
      return;
    }

    if (type === "session_settled" && promptResultSeen) {
      closeStdin();
    }
  };

  let buf = "";
  const reader = proc.stdout.getReader();
  const td = new TextDecoder();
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
        try {
          const raw = JSON.parse(line) as Record<string, unknown>;
          const decoded = decoder.push(raw);
          if (decoded) handleFrame(decoded);
        } catch {
          // skip malformed line
        }
      }
    }
  } finally {
    for (const ctrl of activeUi.values()) ctrl.abort();
    if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
  }

  await uiChain;
  const exitCode = await proc.exited;
  await pumpStderr;

  if (renderer) {
    const tail = renderer.flush();
    if (tail) process.stdout.write(tail);
    if (capturedText && !capturedText.endsWith("\n")) {
      process.stdout.write("\n");
    }
  }

  if (!opts.noSession) {
    if (!sessionFile && sessionId) sessionFile = findSessionFile(sessionId) || undefined;
    if (!sessionId && sessionFile) sessionId = extractSessionIdFromFile(sessionFile) || undefined;
    if (!model && sessionFile) model = readSessionModel(sessionFile) || undefined;
  }

  if (finalStatus === "completed" && !promptResultSeen) {
    finalStatus = "error";
    finalError = stderrBuf.trim().slice(0, 400) || `omp exited without a prompt result (code ${exitCode})`;
  }

  return {
    ok: finalStatus === "completed",
    status: finalStatus,
    text: capturedText.trim(),
    error: finalError,
    sessionId,
    sessionFile,
    model,
    toolCalls,
  };
}
