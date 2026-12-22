#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { StreamingMarkdownRenderer } from "./markdown.ts";
import { splitModelSpec } from "./models.ts";
import {
  RpcFrameDecoder,
  extractPromptImages,
  extractPromptResultError,
  handleExtensionUiRequest,
  isFireAndForgetUiMethod,
  type RpcExtensionUIRequest,
} from "./rpc-ui.ts";
import {
  extractSessionIdFromFile,
  findSessionFile,
  readSessionModel,
  writeStateFile,
} from "./session.ts";
import {
  computeRetryDelayMs,
  formatRetryDuration,
  formatRetryReason,
  isRetryableError,
  parseRetryAfterMs,
  resolveRetryPolicy,
  sleepWithCountdown,
} from "./retry.ts";
import { ENV_TERM_COMMANDS } from "./term-context.ts";
import { detectScrollbackBackend } from "./next/scrollback.ts";
import { isLiveWorkLabel, paintWorkingLabel, statusShimmerEnabled, STATUS_SWEEP_STEPS } from "./next/status-shimmer.ts";
import { isFallbackEligible } from "./next/routing.ts";

const RESET = "\x1b[0m";
const DIM_GREY = "\x1b[2;38;5;245m";
const DIM_ITALIC = "\x1b[2;3;38;5;245m";
const RED = "\x1b[31m";
const DIM_RED = "\x1b[2;31m";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface CliArgs {
  sessionId?: string;
  noSession: boolean;
  model?: string;
  thinking?: string;
  stateFile?: string;
  resolveSession?: string;
  approvalMode?: string;
  fallbackModels?: string[];
  tools?: string;
  skills?: string;
  serviceTier?: string;
  addDirs: string[];
  systemPrompt?: string;
  appendSystemPrompt?: string;
  allowHome: boolean;
  advisor: boolean;
  prewalk: boolean;
  prewalkInto?: string;
  planYolo: boolean;
  planYoloInto?: string;
  promptFile?: string;
  prompt: string;
}

export function parseArgs(argv: string[]): CliArgs {
  const result: CliArgs = {
    noSession: false,
    addDirs: [],
    allowHome: false,
    advisor: false,
    prewalk: false,
    planYolo: false,
    prompt: "",
  };
  const positional: string[] = [];
  let afterDash = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (afterDash) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDash = true;
    } else if (arg === "--session" && i + 1 < argv.length) {
      result.sessionId = argv[++i];
    } else if (arg === "--no-session") {
      result.noSession = true;
    } else if (arg === "--model" && i + 1 < argv.length) {
      result.model = argv[++i];
    } else if (arg === "--fallback-model" && i + 1 < argv.length) {
      (result.fallbackModels ??= []).push(argv[++i]!);
    } else if (arg === "--thinking" && i + 1 < argv.length) {
      result.thinking = argv[++i];
    } else if (arg === "--state-file" && i + 1 < argv.length) {
      result.stateFile = argv[++i];
    } else if (arg === "--resolve-session" && i + 1 < argv.length) {
      result.resolveSession = argv[++i];
    } else if (arg === "--approval-mode" && i + 1 < argv.length) {
      result.approvalMode = argv[++i];
    } else if (arg === "--tools" && i + 1 < argv.length) {
      result.tools = argv[++i];
    } else if (arg === "--skills" && i + 1 < argv.length) {
      result.skills = argv[++i];
    } else if (arg === "--service-tier" && i + 1 < argv.length) {
      result.serviceTier = argv[++i];
    } else if (arg === "--add-dir" && i + 1 < argv.length) {
      result.addDirs.push(argv[++i]);
    } else if (arg === "--system-prompt" && i + 1 < argv.length) {
      result.systemPrompt = argv[++i];
    } else if (arg === "--append-system-prompt" && i + 1 < argv.length) {
      result.appendSystemPrompt = argv[++i];
    } else if (arg === "--allow-home") {
      result.allowHome = true;
    } else if (arg === "--advisor") {
      result.advisor = true;
    } else if (arg === "--prewalk") {
      result.prewalk = true;
    } else if (arg === "--prewalk-into" && i + 1 < argv.length) {
      result.prewalk = true;
      result.prewalkInto = argv[++i];
    } else if (arg === "--plan-yolo") {
      result.planYolo = true;
    } else if (arg === "--plan-yolo-into" && i + 1 < argv.length) {
      result.planYolo = true;
      result.planYoloInto = argv[++i];
    } else if (arg === "--prompt-file" && i + 1 < argv.length) {
      result.promptFile = argv[++i];
    } else {
      positional.push(arg);
    }
  }

  result.prompt = positional.join(" ");
  return result;
}

export function buildRunnerOmpCmd(
  args: CliArgs,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const ompCmd = ["omp", "--mode", "rpc"];
  if (args.noSession) {
    ompCmd.push("--no-session");
  } else if (args.sessionId) {
    ompCmd.push("--resume", args.sessionId);
  }
  let emittedThinking = false;
  if (args.model) {
    const { model, thinking } = splitModelSpec(args.model);
    if (model) ompCmd.push("--model", model);
    if (thinking) {
      ompCmd.push("--thinking", thinking);
      emittedThinking = true;
    }
  }
  if (!emittedThinking && args.thinking?.trim()) {
    ompCmd.push("--thinking", args.thinking.trim());
  }
  if (args.allowHome || env.OMP_ZSH_ALLOW_HOME === "1") {
    ompCmd.push("--allow-home");
  }
  const approvalMode = args.approvalMode || env.OMP_ZSH_APPROVAL_MODE?.trim();
  if (approvalMode) {
    ompCmd.push("--approval-mode", approvalMode);
  }
  const serviceTier = args.serviceTier || env.OMP_ZSH_SERVICE_TIER?.trim();
  if (serviceTier) {
    ompCmd.push("--service-tier", serviceTier);
  }
  for (const dir of args.addDirs) {
    if (dir.trim()) ompCmd.push("--add-dir", dir);
  }
  if (args.tools) {
    ompCmd.push("--tools", args.tools);
  }
  if (args.skills) {
    ompCmd.push("--skills", args.skills);
  }
  if (args.systemPrompt) {
    ompCmd.push("--system-prompt", args.systemPrompt);
  } else if (args.appendSystemPrompt) {
    ompCmd.push("--append-system-prompt", args.appendSystemPrompt);
  }
  if (args.advisor) {
    ompCmd.push("--advisor");
  }
  if (args.prewalkInto?.trim()) {
    ompCmd.push("--prewalk-into", args.prewalkInto.trim());
  } else if (args.prewalk) {
    ompCmd.push("--prewalk");
  }
  if (args.planYolo) {
    ompCmd.push("--plan-yolo");
    if (args.planYoloInto?.trim()) {
      ompCmd.push("--plan-yolo-into", args.planYoloInto.trim());
    }
  }
  if (
    env[ENV_TERM_COMMANDS] ||
    env.OMP_ZSH_ORCH === "1" ||
    env.OMP_ZSH_WRITE_GUARD === "1" ||
    env.OMP_ZSH_RULES_INJECTOR === "1" ||
    detectScrollbackBackend(env) !== null
  ) {
    const extPath = fileURLToPath(new URL("./term-context-ext.ts", import.meta.url));
    ompCmd.push("-e", extPath);
  }
  return ompCmd;
}

class StatusSpinner {
  private readonly enabled: boolean;
  private timer: ReturnType<typeof setInterval> | undefined;
  private frame = 0;
  private shimmerFrame = 0;
  private readonly shimmerEnabled = statusShimmerEnabled();
  private label = "Working...";
  private italic = false;
  private active = false;

  constructor(enabled: boolean) {
    this.enabled = enabled;
  }

  start(label: string, italic = false): void {
    this.label = label;
    this.italic = italic;
    if (!this.enabled) return;
    this.active = true;
    this.render();
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.frame = (this.frame + 1) % SPINNER_FRAMES.length;
        this.shimmerFrame = (this.shimmerFrame + 1) % STATUS_SWEEP_STEPS;
        this.render();
      }, 80);
    }
  }

  update(label: string, italic = false): void {
    this.label = label;
    this.italic = italic;
    if (!this.enabled) return;
    if (!this.active) {
      this.start(label, italic);
    } else {
      this.render();
    }
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.enabled && this.active) {
      process.stderr.write("\r\x1b[2K");
    }
    this.active = false;
  }

  private render(): void {
    const cols = process.stderr.columns || 80;
    const prefix = `${SPINNER_FRAMES[this.frame]} `;
    const maxLen = Math.max(10, cols - prefix.length - 1);
    const clean = this.label.replace(/[\r\n\t]+/g, " ").trim();
    const shown = clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
    const style = this.italic ? DIM_ITALIC : DIM_GREY;
    const label = this.shimmerEnabled && isLiveWorkLabel(clean)
      ? paintWorkingLabel(shown, this.shimmerFrame, this.italic)
      : shown;
    process.stderr.write(`\r\x1b[2K${style}${prefix}${label}${RESET}`);
  }
}

function summarizeToolArgs(toolName: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const rec = args as Record<string, unknown>;
  const pick =
    rec.command ??
    rec.path ??
    rec.pattern ??
    rec.query ??
    rec.url ??
    rec.toolSummary ??
    rec.i;
  if (typeof pick === "string" && pick.trim()) {
    const oneLine = pick.replace(/\s+/g, " ").trim();
    return oneLine.length > 72 ? `${oneLine.slice(0, 71)}…` : oneLine;
  }
  return toolName === "bash" ? "" : "";
}

function formatStateModel(data: Record<string, unknown>): string | undefined {
  const modelObj = data.model as Record<string, unknown> | undefined;
  if (!modelObj || typeof modelObj.id !== "string" || !modelObj.id) return undefined;
  const base =
    typeof modelObj.provider === "string" && modelObj.provider
      ? `${modelObj.provider}/${modelObj.id}`
      : modelObj.id;
  const thinking =
    (typeof data.configuredThinkingLevel === "string" && data.configuredThinkingLevel) ||
    (typeof data.thinkingLevel === "string" && data.thinkingLevel) ||
    "";
  return thinking && !base.includes(":") ? `${base}:${thinking}` : base;
}

interface SingleAttemptResult {
  exitCode: number;
  interrupted: boolean;
  emittedText: boolean;
  sessionId?: string;
  sessionFile?: string;
  model?: string;
  errorObj?: unknown;
  errorMessage?: string;
  stderrText?: string;
}

async function runSingleAttempt(
  args: CliArgs,
  ompCmd: string[],
  retryPromptOverride?: string,
): Promise<SingleAttemptResult> {
  const isStdoutTTY = Boolean(process.stdout.isTTY);
  const isStderrTTY = Boolean(process.stderr.isTTY);
  const showFullThinking = process.env.OMP_ZSH_SHOW_THINKING === "1";

  const spinner = new StatusSpinner(isStderrTTY);
  const renderer = new StreamingMarkdownRenderer({ isTTY: isStdoutTTY });
  const decoder = new RpcFrameDecoder();

  let capturedSessionId: string | undefined = args.sessionId;
  let capturedSessionFile: string | undefined;
  let capturedModel: string | undefined;
  let emittedText = false;
  let lastStdoutEndedWithNewline = true;
  let printedError = false;
  let capturedErrorObj: unknown;
  let capturedErrorMessage: string | undefined;
  const writeStdout = (text: string) => {
    if (!text) return;
    process.stdout.write(text);
    emittedText = true;
    lastStdoutEndedWithNewline = text.endsWith("\n");
  };
  let thinkingLineBuf = "";
  let inThinkingStream = false;
  let interrupted = false;
  let sigintCount = 0;
  let promptDone = false;
  let stateRequested = false;
  let stdinClosed = false;
  let promptExitCode = 0;
  let closeSafetyTimer: ReturnType<typeof setTimeout> | undefined;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

  const activeUiAborts = new Map<string, AbortController>();
  let uiChain: Promise<void> = Promise.resolve();

  const proc = Bun.spawn(ompCmd, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const sendFrame = (frame: Record<string, unknown>) => {
    if (stdinClosed) return;
    try {
      proc.stdin.write(`${JSON.stringify(frame)}\n`);
    } catch {
      stdinClosed = true;
    }
  };
  const closeStdin = () => {
    clearTimeout(closeSafetyTimer);
    closeSafetyTimer = undefined;
    if (stdinClosed) return;
    stdinClosed = true;
    try {
      proc.stdin.end();
    } catch {
      // ignore if already closed
    }
  };

  const requestFinalState = () => {
    if (stateRequested) return;
    stateRequested = true;
    sendFrame({ id: "state-final", type: "get_state" });
    closeSafetyTimer = setTimeout(() => {
      closeStdin();
    }, 3000);
  };

  const persistState = () => {
    if (args.noSession || !args.stateFile || !capturedSessionId) return;
    const sessionFile = capturedSessionFile || findSessionFile(capturedSessionId) || undefined;
    const modelFromFile = sessionFile ? readSessionModel(sessionFile) : null;
    writeStateFile(args.stateFile, {
      sessionId: capturedSessionId,
      sessionFile,
      model: capturedModel || modelFromFile || undefined,
    });
  };

  const onSigint = () => {
    sigintCount++;
    interrupted = true;
    spinner.stop();
    for (const ctrl of activeUiAborts.values()) {
      ctrl.abort();
    }
    activeUiAborts.clear();

    if (sigintCount === 1 && !stdinClosed) {
      sendFrame({ id: "abort-1", type: "abort" });
      forceKillTimer = setTimeout(() => {
        closeStdin();
        try {
          proc.kill("SIGINT");
        } catch {
          // ignore
        }
      }, 2000);
    } else {
      closeStdin();
      try {
        proc.kill("SIGINT");
      } catch {
        // ignore if already exited
      }
    }
  };
  process.on("SIGINT", onSigint);

  spinner.start("Working...");

  // Collect stderr in background in case omp fails outside RPC JSON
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

  const handleJsonEvent = (obj: Record<string, unknown>) => {
    const type = obj.type;

    if (type === "ready") {
      const supported = Array.isArray(obj.supportedProtocolVersions)
        ? obj.supportedProtocolVersions
        : [];
      if (supported.includes(2)) {
        sendFrame({ id: "proto-1", type: "negotiate_protocol", protocolVersion: 2 });
      }
      const effectivePrompt = retryPromptOverride ?? args.prompt;
      const { message, images } = extractPromptImages(effectivePrompt);
      const promptCmd: Record<string, unknown> = {
        id: "prompt-1",
        type: "prompt",
        message,
      };
      if (images.length > 0) {
        promptCmd.images = images;
      }
      sendFrame(promptCmd);
      return;
    }

    if (type === "response") {
      const id = obj.id;
      if (id === "prompt-1") {
        if (obj.success === false) {
          spinner.stop();
          const msg = typeof obj.error === "string" && obj.error ? obj.error : "Prompt failed";
          capturedErrorMessage = msg;
          capturedErrorObj = obj.error;
          process.stderr.write(`${RED}${msg}${RESET}\n`);
          printedError = true;
          promptExitCode = 1;
          promptDone = true;
          requestFinalState();
        } else {
          const data = obj.data as Record<string, unknown> | undefined;
          if (data && data.agentInvoked === false) {
            promptDone = true;
            requestFinalState();
          }
        }
        return;
      }
      if (id === "state-final") {
        if (obj.success === true && obj.data && typeof obj.data === "object") {
          const data = obj.data as Record<string, unknown>;
          if (typeof data.sessionId === "string" && data.sessionId) {
            capturedSessionId = data.sessionId;
          }
          if (typeof data.sessionFile === "string" && data.sessionFile) {
            capturedSessionFile = data.sessionFile;
          }
          const stateModel = formatStateModel(data);
          if (stateModel) {
            capturedModel = stateModel;
          }
        }
        closeStdin();
        return;
      }
      return;
    }

    if (type === "prompt_result") {
      if (obj.id && obj.id !== "prompt-1") return;
      promptDone = true;
      spinner.stop();
      if (obj.status === "error") {
        promptExitCode = 1;
        capturedErrorObj = obj.error;
        const errMsg = extractPromptResultError(obj.error);
        if (errMsg) capturedErrorMessage = errMsg;
        if (!printedError && errMsg) {
          const flushed = renderer.flush();
          if (flushed) {
            writeStdout(flushed);
          }
          process.stderr.write(`${RED}${errMsg}${RESET}\n`);
          printedError = true;
        }
      } else if (obj.status === "aborted") {
        promptExitCode = 130;
      }
      if (obj.sessionSettled !== false) {
        requestFinalState();
      }
      return;
    }

    if (type === "session_settled") {
      if (promptDone) {
        requestFinalState();
      }
      return;
    }

    if (type === "command_output") {
      const text =
        typeof obj.output === "string"
          ? obj.output
          : typeof obj.text === "string"
            ? obj.text
            : typeof obj.content === "string"
              ? obj.content
              : "";
      if (text) {
        spinner.stop();
        const flushed = renderer.flush();
        if (flushed) writeStdout(flushed);
        writeStdout(text.endsWith("\n") ? text : `${text}\n`);
      }
      return;
    }

    if (type === "extension_ui_request") {
      const req = obj as unknown as RpcExtensionUIRequest;
      if (req.method === "cancel") {
        if (typeof req.targetId === "string") {
          const ctrl = activeUiAborts.get(req.targetId);
          if (ctrl) {
            ctrl.abort();
            activeUiAborts.delete(req.targetId);
          }
        }
        return;
      }

      if (isFireAndForgetUiMethod(req.method)) {
        void handleExtensionUiRequest(req);
        return;
      }

      const ctrl = new AbortController();
      activeUiAborts.set(req.id, ctrl);

      uiChain = uiChain.then(async () => {
        if (ctrl.signal.aborted || stdinClosed) {
          activeUiAborts.delete(req.id);
          return;
        }
        spinner.stop();
        const flushed = renderer.flush();
        if (flushed) {
          writeStdout(flushed);
        }
        try {
          const resp = await handleExtensionUiRequest(req, { signal: ctrl.signal });
          if (resp && !stdinClosed && !ctrl.signal.aborted) {
            sendFrame(resp as unknown as Record<string, unknown>);
          }
        } finally {
          activeUiAborts.delete(req.id);
          if (!promptDone && !interrupted && !stdinClosed) {
            spinner.start("Working...");
          }
        }
      });
      return;
    }

    if (type === "session" && typeof obj.id === "string") {
      capturedSessionId = obj.id;
      return;
    }

    if (type === "message_start" || type === "message_end") {
      const msg = obj.message as Record<string, unknown> | undefined;
      if (msg && msg.role === "assistant") {
        if (typeof msg.model === "string" && msg.model) {
          capturedModel =
            typeof msg.provider === "string" && msg.provider
              ? `${msg.provider}/${msg.model}`
              : msg.model;
        }
        if (type === "message_end" && msg.stopReason === "error" && typeof msg.errorMessage === "string") {
          capturedErrorMessage = msg.errorMessage;
          spinner.stop();
          const flushed = renderer.flush();
          if (flushed) writeStdout(flushed);
          process.stderr.write(`${RED}${msg.errorMessage}${RESET}\n`);
          printedError = true;
        }
      }
      return;
    }

    if (type === "message_update") {
      const ev = obj.assistantMessageEvent as Record<string, unknown> | undefined;
      if (!ev) return;
      const et = ev.type;

      if (et === "thinking_start") {
        thinkingLineBuf = "";
        if (showFullThinking && isStderrTTY) {
          spinner.stop();
          inThinkingStream = true;
          process.stderr.write(`${DIM_ITALIC}Thinking…\n${RESET}`);
        } else {
          spinner.update("Thinking...", true);
        }
      } else if (et === "thinking_delta" && typeof ev.delta === "string") {
        if (showFullThinking && isStderrTTY) {
          process.stderr.write(`${DIM_ITALIC}${ev.delta}${RESET}`);
        } else {
          thinkingLineBuf += ev.delta;
          const lines = thinkingLineBuf.split("\n");
          for (let i = lines.length - 1; i >= 0; i--) {
            const candidate = lines[i].replace(/\*\*/g, "").trim();
            if (candidate.length >= 4) {
              spinner.update(`Thinking: ${candidate}`, true);
              break;
            }
          }
          if (thinkingLineBuf.length > 2048) {
            thinkingLineBuf = thinkingLineBuf.slice(-512);
          }
        }
      } else if (et === "thinking_end") {
        if (inThinkingStream && isStderrTTY) {
          process.stderr.write("\n");
          inThinkingStream = false;
        }
        spinner.update("Working...");
      } else if (et === "toolcall_start") {
        if (inThinkingStream && isStderrTTY) {
          process.stderr.write("\n");
          inThinkingStream = false;
        }
        spinner.update("Preparing tool...");
      } else if (et === "text_start") {
        if (inThinkingStream && isStderrTTY) {
          process.stderr.write("\n");
          inThinkingStream = false;
        }
        spinner.stop();
      } else if (et === "text_delta" && typeof ev.delta === "string") {
        spinner.stop();
        const chunk = renderer.push(ev.delta);
        if (chunk) {
          writeStdout(chunk);
        }
      }
      return;
    }

    if (type === "tool_execution_start") {
      const toolName = typeof obj.toolName === "string" ? obj.toolName : "tool";
      const summary = summarizeToolArgs(toolName, obj.args);
      const flushed = renderer.flush();
      if (flushed) {
        spinner.stop();
        writeStdout(flushed);
      }
      spinner.stop();
      if (isStderrTTY) {
        const detail = summary ? `  ${summary}` : "";
        process.stderr.write(`${DIM_GREY}  ↳ ${toolName}${detail}${RESET}\n`);
      }
      spinner.start(`Running ${toolName}...`);
      return;
    }

    if (type === "tool_execution_end") {
      const toolName = typeof obj.toolName === "string" ? obj.toolName : "tool";
      if (obj.isError === true && isStderrTTY) {
        spinner.stop();
        process.stderr.write(`${DIM_RED}  ✗ ${toolName} failed${RESET}\n`);
      }
      spinner.start("Working...");
      return;
    }

    if (type === "agent_end") {
      spinner.stop();
    }
  };

  const processLine = (line: string) => {
    if (!line.startsWith("{")) return;
    try {
      const raw = JSON.parse(line) as Record<string, unknown>;
      const frame = decoder.push(raw);
      if (frame) handleJsonEvent(frame);
    } catch {
      // ignore non-JSON or malformed frame line
    }
  };

  // Stream stdout NDJSON lines
  const stdoutReader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";

  try {
    while (true) {
      const { value, done } = await stdoutReader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        processLine(line);
      }
    }
    if (buf.trim()) {
      processLine(buf.trim());
    }
  } finally {
    clearTimeout(closeSafetyTimer);
    clearTimeout(forceKillTimer);
    for (const ctrl of activeUiAborts.values()) {
      ctrl.abort();
    }
    activeUiAborts.clear();
    await uiChain;
    closeStdin();
    spinner.stop();
    process.off("SIGINT", onSigint);
  }

  const tail = renderer.flush();
  if (tail) {
    writeStdout(tail);
  }
  if (emittedText && !lastStdoutEndedWithNewline) {
    process.stdout.write("\n");
  }
  const exitCode = await proc.exited;
  await stderrPromise;
  persistState();

  if (interrupted) {
    return {
      exitCode: 130,
      interrupted: true,
      emittedText,
      sessionId: capturedSessionId,
      sessionFile: capturedSessionFile,
      model: capturedModel,
    };
  }

  const errText = stderrChunks.join("").trim();
  if ((promptExitCode !== 0 || exitCode !== 0) && !emittedText && !printedError) {
    if (errText) {
      process.stderr.write(`${RED}${errText}${RESET}\n`);
    }
  }

  return {
    exitCode: promptExitCode !== 0 ? promptExitCode : exitCode,
    interrupted: false,
    emittedText,
    sessionId: capturedSessionId,
    sessionFile: capturedSessionFile,
    model: capturedModel,
    errorObj: capturedErrorObj,
    errorMessage: capturedErrorMessage || (errText || undefined),
    stderrText: errText || undefined,
  };
}

async function run(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));

  // Helper mode for `:resume <id-prefix>`
  if (args.resolveSession) {
    const file = findSessionFile(args.resolveSession);
    if (!file) {
      process.stderr.write(`${RED}Session not found: ${args.resolveSession}${RESET}\n`);
      return 1;
    }
    const id = extractSessionIdFromFile(file);
    const model = readSessionModel(file) || undefined;
    if (args.stateFile && id) {
      writeStateFile(args.stateFile, { sessionId: id, sessionFile: file, model });
    }
    return 0;
  }

  if (args.promptFile && !args.prompt) {
    try {
      args.prompt = readFileSync(args.promptFile, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`${RED}Failed to read prompt file: ${msg}${RESET}\n`);
      return 1;
    }
  }

  if (!args.prompt.trim()) {
    return 0;
  }

  const policy = resolveRetryPolicy(process.env);
  const isStderrTTY = Boolean(process.stderr.isTTY);
  let currentArgs: CliArgs = { ...args };
  let retryPromptOverride: string | undefined;
  let fallbackIndex = 0;

  for (let attempt = 0; ; attempt++) {
    const ompCmd = buildRunnerOmpCmd(currentArgs, process.env);
    const res = await runSingleAttempt(currentArgs, ompCmd, retryPromptOverride);
    if (res.exitCode === 0 || res.interrupted) {
      return res.exitCode;
    }

    if (
      !policy.enabled ||
      attempt >= policy.maxAttempts ||
      !isRetryableError({
        error: res.errorObj,
        message: res.errorMessage || res.stderrText,
        exitCode: res.exitCode,
      })
    ) {
      return res.exitCode;
    }

    const nextModel = args.fallbackModels?.[fallbackIndex];
    if (nextModel && isFallbackEligible({ error: res.errorObj, message: res.errorMessage || res.stderrText })) {
      fallbackIndex++;
      currentArgs = { ...currentArgs, model: nextModel };
      process.stderr.write(`${DIM_GREY}↪ Switching to fallback model ${nextModel}${RESET}\n`);
    }

    // If the failed attempt created or resumed a persisted session, continue via `/retry`
    // on that session so we don't duplicate the user message in session history.
    if (!currentArgs.noSession && res.sessionId) {
      currentArgs = { ...currentArgs, sessionId: res.sessionId };
      const sessFile = res.sessionFile || findSessionFile(res.sessionId);
      if (sessFile) {
        retryPromptOverride = "/retry";
      }
    }

    const retryAfterMs = parseRetryAfterMs({
      error: res.errorObj,
      message: res.errorMessage || res.stderrText,
    });
    const delayMs = computeRetryDelayMs(attempt, policy, { retryAfterMs });
    const attemptLabel = `${attempt + 1}/${policy.maxAttempts}`;
    const retryReason = formatRetryReason({ error: res.errorObj, message: res.errorMessage || res.stderrText });
    const renderRetryLabel = (remainingMs: number) =>
      `Retrying (${attemptLabel}) in ${formatRetryDuration(remainingMs)} · ${retryReason} (Ctrl-C to cancel)...`;
    const sleepAbort = new AbortController();
    const onSleepSigint = () => sleepAbort.abort();
    process.on("SIGINT", onSleepSigint);

    const waitSpinner = new StatusSpinner(isStderrTTY);
    if (!isStderrTTY) {
      process.stderr.write(`${DIM_GREY}⟳ ${renderRetryLabel(delayMs)}${RESET}\n`);
    } else {
      waitSpinner.start(renderRetryLabel(delayMs));
    }
    let slept = false;
    try {
      slept = await sleepWithCountdown(delayMs, {
        signal: sleepAbort.signal,
        onTick: isStderrTTY
          ? (remainingMs) => {
              waitSpinner.update(renderRetryLabel(remainingMs));
            }
          : undefined,
      });
    } finally {
      waitSpinner.stop();
      process.off("SIGINT", onSleepSigint);
    }
    if (!slept) {
      return 130;
    }
  }
}

if (import.meta.main) {
  const code = await run();
  process.exit(code);
}
