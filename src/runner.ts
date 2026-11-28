#!/usr/bin/env bun
import { fileURLToPath } from "node:url";
import { StreamingMarkdownRenderer } from "./markdown.ts";
import { splitModelSpec } from "./models.ts";
import {
  extractSessionIdFromFile,
  findSessionFile,
  readSessionModel,
  writeStateFile,
} from "./session.ts";
import { ENV_TERM_COMMANDS } from "./term-context.ts";

const RESET = "\x1b[0m";
const DIM_GREY = "\x1b[2;38;5;245m";
const DIM_ITALIC = "\x1b[2;3;38;5;245m";
const RED = "\x1b[31m";
const DIM_RED = "\x1b[2;31m";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

interface CliArgs {
  sessionId?: string;
  model?: string;
  stateFile?: string;
  resolveSession?: string;
  allowHome: boolean;
  prompt: string;
}

function parseArgs(argv: string[]): CliArgs {
  const result: CliArgs = { allowHome: false, prompt: "" };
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
    } else if (arg === "--model" && i + 1 < argv.length) {
      result.model = argv[++i];
    } else if (arg === "--state-file" && i + 1 < argv.length) {
      result.stateFile = argv[++i];
    } else if (arg === "--resolve-session" && i + 1 < argv.length) {
      result.resolveSession = argv[++i];
    } else if (arg === "--allow-home") {
      result.allowHome = true;
    } else {
      positional.push(arg);
    }
  }

  result.prompt = positional.join(" ");
  return result;
}

class StatusSpinner {
  private readonly enabled: boolean;
  private timer: NodeJS.Timeout | null = null;
  private frame = 0;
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
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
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
    process.stderr.write(`\r\x1b[2K${style}${prefix}${shown}${RESET}`);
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

async function run(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));

  // Helper mode for `:/resume <id-prefix>`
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

  if (!args.prompt.trim()) {
    return 0;
  }

  const ompCmd = ["omp", "-p", "--mode", "json"];
  if (args.sessionId) {
    ompCmd.push("--resume", args.sessionId);
  }
  if (args.model) {
    const { model, thinking } = splitModelSpec(args.model);
    if (model) ompCmd.push("--model", model);
    if (thinking) ompCmd.push("--thinking", thinking);
  }
  if (args.allowHome || process.env.OMP_ZSH_ALLOW_HOME === "1") {
    ompCmd.push("--allow-home");
  }
  if (process.env[ENV_TERM_COMMANDS]) {
    const extPath = fileURLToPath(new URL("./term-context-ext.ts", import.meta.url));
    ompCmd.push("-e", extPath);
  }
  ompCmd.push("--", args.prompt);

  const isStdoutTTY = Boolean(process.stdout.isTTY);
  const isStderrTTY = Boolean(process.stderr.isTTY);
  const showFullThinking = process.env.OMP_ZSH_SHOW_THINKING === "1";

  const spinner = new StatusSpinner(isStderrTTY);
  const renderer = new StreamingMarkdownRenderer({ isTTY: isStdoutTTY });

  let capturedSessionId: string | undefined = args.sessionId;
  let capturedModel: string | undefined;
  let emittedText = false;
  let thinkingLineBuf = "";
  let inThinkingStream = false;
  let interrupted = false;

  const proc = Bun.spawn(ompCmd, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const persistState = () => {
    if (!args.stateFile || !capturedSessionId) return;
    const sessionFile = findSessionFile(capturedSessionId) || undefined;
    const modelFromFile = sessionFile ? readSessionModel(sessionFile) : null;
    writeStateFile(args.stateFile, {
      sessionId: capturedSessionId,
      sessionFile,
      model: modelFromFile || capturedModel,
    });
  };

  const onSigint = () => {
    interrupted = true;
    spinner.stop();
    try {
      proc.kill("SIGINT");
    } catch {
      // ignore if already exited
    }
  };
  process.on("SIGINT", onSigint);

  spinner.start("Working...");

  // Collect stderr in background in case omp fails outside JSON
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
          spinner.stop();
          const flushed = renderer.flush();
          if (flushed) process.stdout.write(flushed);
          process.stderr.write(`${RED}${msg.errorMessage}${RESET}\n`);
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
          // Pick the latest non-empty line as a compact greyed-out preview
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
          process.stdout.write(chunk);
          emittedText = true;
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
        process.stdout.write(flushed);
        emittedText = true;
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
        if (line.startsWith("{")) {
          try {
            handleJsonEvent(JSON.parse(line));
          } catch {
            // ignore non-JSON debug line
          }
        }
      }
    }
    if (buf.trim().startsWith("{")) {
      try {
        handleJsonEvent(JSON.parse(buf.trim()));
      } catch {
        // ignore
      }
    }
  } finally {
    spinner.stop();
    process.off("SIGINT", onSigint);
  }

  const tail = renderer.flush();
  if (tail) {
    process.stdout.write(tail);
    emittedText = true;
  }

  const exitCode = await proc.exited;
  await stderrPromise;
  persistState();

  if (interrupted) {
    return 130;
  }

  if (exitCode !== 0 && !emittedText) {
    const errText = stderrChunks.join("").trim();
    if (errText) {
      process.stderr.write(`${RED}${errText}${RESET}\n`);
    }
  }

  return exitCode;
}

const code = await run();
process.exit(code);
