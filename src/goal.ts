#!/usr/bin/env bun
import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamingMarkdownRenderer } from "./markdown.ts";
import { splitModelSpec } from "./models.ts";
import {
  RpcFrameDecoder,
  handleExtensionUiRequest,
  isFireAndForgetUiMethod,
  type RpcExtensionUIRequest,
} from "./rpc-ui.ts";
import { findSessionFile, readSessionModel, truncateText, writeStateFile } from "./session.ts";
import { ENV_TERM_COMMANDS } from "./term-context.ts";
import { isLiveWorkLabel, paintWorkingLabel, statusShimmerEnabled, STATUS_SWEEP_STEPS } from "./status-shimmer.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const DIM_GREY = "\x1b[2;38;5;245m";
const DIM_ITALIC = "\x1b[2;3;38;5;245m";
const RED = "\x1b[31m";
const DIM_RED = "\x1b[2;31m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export type GoalOp = "get" | "create" | "resume" | "pause" | "drop" | "help" | "error";

export interface GoalInvocation {
  op: GoalOp;
  objective?: string;
  tokenBudget?: number;
  sessionId?: string;
  model?: string;
  stateFile?: string;
  approvalMode?: string;
  tools?: string;
  serviceTier?: string;
  addDirs: string[];
  allowHome: boolean;
  yes: boolean;
  ompBin?: string;
  error?: string;
}

export interface GoalRecord {
  id?: string;
  objective: string;
  status: string;
  tokensUsed?: number;
  tokenBudget?: number;
  timeUsedSeconds?: number;
  createdAt?: string | number;
  updatedAt?: string | number;
}

export interface GoalModeState {
  enabled?: boolean;
  mode?: string;
  goal?: GoalRecord | null;
}

/**
 * Parses a positive integer token budget, supporting optional `k`/`m` suffixes
 * and `,`/`_` separators (e.g. `50000`, `50_000`, `50k`, `1.5m`).
 */
export function parseTokenBudget(raw: string): number | null {
  const clean = raw.trim().replace(/[,_]/g, "");
  if (!clean) return null;
  const m = /^(\d+(?:\.\d+)?)([kKmM])?$/.exec(clean);
  if (!m) return null;
  const base = Number(m[1]);
  if (!Number.isFinite(base) || base <= 0) return null;
  const suffix = (m[2] ?? "").toLowerCase();
  const mult = suffix === "m" ? 1_000_000 : suffix === "k" ? 1_000 : 1;
  const value = Math.round(base * mult);
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

export function formatGoalTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatGoalDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0s";
  const s = Math.floor(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS > 0 ? `${m}m ${remS}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

export function buildGoalConfigYaml(): string {
  return "goal:\n  continuationModes:\n    - interactive\n    - rpc\n";
}

export function parseGoalArgs(argv: string[]): GoalInvocation {
  const result: GoalInvocation = {
    op: "get",
    addDirs: [],
    allowHome: false,
    yes: false,
  };
  const userArgs: string[] = [];
  let inUserArgs = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (inUserArgs) {
      userArgs.push(arg);
      continue;
    }
    if (arg === "--") {
      inUserArgs = true;
    } else if (arg === "--session" && i + 1 < argv.length) {
      result.sessionId = argv[++i];
    } else if (arg === "--model" && i + 1 < argv.length) {
      result.model = argv[++i];
    } else if (arg === "--state-file" && i + 1 < argv.length) {
      result.stateFile = argv[++i];
    } else if (arg === "--approval-mode" && i + 1 < argv.length) {
      result.approvalMode = argv[++i];
    } else if (arg === "--tools" && i + 1 < argv.length) {
      result.tools = argv[++i];
    } else if (arg === "--service-tier" && i + 1 < argv.length) {
      result.serviceTier = argv[++i];
    } else if (arg === "--add-dir" && i + 1 < argv.length) {
      result.addDirs.push(argv[++i]!);
    } else if (arg === "--allow-home") {
      result.allowHome = true;
    } else if (arg === "--omp-bin" && i + 1 < argv.length) {
      result.ompBin = argv[++i];
    } else {
      userArgs.push(arg);
    }
  }

  const positional: string[] = [];
  for (let i = 0; i < userArgs.length; i++) {
    const tok = userArgs[i]!;
    if (tok === "-h" || tok === "--help") {
      result.op = "help";
      return result;
    }
    if (tok === "-y" || tok === "--yes") {
      result.yes = true;
      continue;
    }
    if ((tok === "-b" || tok === "--budget" || tok === "--token-budget") && i + 1 < userArgs.length) {
      const raw = userArgs[++i]!;
      const parsed = parseTokenBudget(raw);
      if (parsed === null) {
        result.op = "error";
        result.error = `Invalid token budget: ${raw} (expected positive integer, e.g. 50000 or 50k).`;
        return result;
      }
      result.tokenBudget = parsed;
      continue;
    }
    if (tok === "-b" || tok === "--budget" || tok === "--token-budget") {
      result.op = "error";
      result.error = `Missing value for ${tok} (e.g. --budget 50k).`;
      return result;
    }
    const eqMatch = /^--(?:token-)?budget=(.+)$/.exec(tok);
    if (eqMatch) {
      const parsed = parseTokenBudget(eqMatch[1]!);
      if (parsed === null) {
        result.op = "error";
        result.error = `Invalid token budget: ${eqMatch[1]} (expected positive integer, e.g. 50000 or 50k).`;
        return result;
      }
      result.tokenBudget = parsed;
      continue;
    }
    positional.push(tok);
  }

  if (positional.length === 0) {
    result.op = "get";
    return result;
  }

  const first = positional[0]!.toLowerCase();
  if (first === "help") {
    result.op = "help";
    return result;
  }
  if (first === "status" || first === "get" || first === "show") {
    if (positional.length === 1) {
      result.op = "get";
      return result;
    }
  }
  if (first === "resume" && positional.length === 1) {
    result.op = "resume";
    return result;
  }
  if (first === "pause" && positional.length === 1) {
    result.op = "pause";
    return result;
  }
  if ((first === "drop" || first === "clear" || first === "cancel") && positional.length === 1) {
    result.op = "drop";
    return result;
  }
  if (first === "start" || first === "create") {
    const obj = positional.slice(1).join(" ").trim();
    if (!obj) {
      result.op = "error";
      result.error = "Usage: :goal [--budget 50k] <objective>";
      return result;
    }
    result.op = "create";
    result.objective = obj;
    return result;
  }

  result.op = "create";
  result.objective = positional.join(" ").trim();
  return result;
}

export function buildGoalOmpArgs(
  inv: GoalInvocation,
  configOverlayPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const ompBin = inv.ompBin || env.OMP_ZSH_GOAL_OMP_BIN || "omp";
  const cmd = [ompBin, "--mode", "rpc"];
  if (configOverlayPath) {
    cmd.push("--config", configOverlayPath);
  }
  if (inv.sessionId) {
    cmd.push("--resume", inv.sessionId);
  }
  if (inv.model) {
    const { model, thinking } = splitModelSpec(inv.model);
    if (model) cmd.push("--model", model);
    if (thinking) cmd.push("--thinking", thinking);
  }
  if (inv.allowHome || env.OMP_ZSH_ALLOW_HOME === "1") {
    cmd.push("--allow-home");
  }
  const approvalMode = inv.approvalMode || env.OMP_ZSH_APPROVAL_MODE?.trim();
  if (approvalMode) {
    cmd.push("--approval-mode", approvalMode);
  }
  const serviceTier = inv.serviceTier || env.OMP_ZSH_SERVICE_TIER?.trim();
  if (serviceTier) {
    cmd.push("--service-tier", serviceTier);
  }
  for (const dir of inv.addDirs) {
    if (dir.trim()) cmd.push("--add-dir", dir);
  }
  if (inv.tools) {
    cmd.push("--tools", inv.tools);
  }
  if ((inv.op === "create" || inv.op === "resume") && env[ENV_TERM_COMMANDS]) {
    const extPath = fileURLToPath(new URL("./term-context-ext.ts", import.meta.url));
    cmd.push("-e", extPath);
  }
  return cmd;
}

export function normalizeGoalRecord(raw: unknown): GoalRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const objective = typeof rec.objective === "string" ? rec.objective.trim() : "";
  const status = typeof rec.status === "string" ? rec.status.trim() : "";
  if (!objective && !status) return null;
  return {
    id: typeof rec.id === "string" ? rec.id : undefined,
    objective: objective || "(untitled goal)",
    status: status || "unknown",
    tokensUsed: typeof rec.tokensUsed === "number" ? rec.tokensUsed : undefined,
    tokenBudget: typeof rec.tokenBudget === "number" ? rec.tokenBudget : undefined,
    timeUsedSeconds: typeof rec.timeUsedSeconds === "number" ? rec.timeUsedSeconds : undefined,
    createdAt:
      typeof rec.createdAt === "string" || typeof rec.createdAt === "number"
        ? rec.createdAt
        : undefined,
    updatedAt:
      typeof rec.updatedAt === "string" || typeof rec.updatedAt === "number"
        ? rec.updatedAt
        : undefined,
  };
}

export function formatGoalUsageSummary(goal: GoalRecord | null): string {
  if (!goal) return "";
  const parts: string[] = [];
  if (typeof goal.tokensUsed === "number") {
    if (typeof goal.tokenBudget === "number" && goal.tokenBudget > 0) {
      const pct = Math.min(999, Math.round((goal.tokensUsed / goal.tokenBudget) * 100));
      parts.push(`${formatGoalTokens(goal.tokensUsed)} / ${formatGoalTokens(goal.tokenBudget)} tokens (${pct}%)`);
    } else {
      parts.push(`${formatGoalTokens(goal.tokensUsed)} tokens`);
    }
  } else if (typeof goal.tokenBudget === "number" && goal.tokenBudget > 0) {
    parts.push(`budget ${formatGoalTokens(goal.tokenBudget)} tokens`);
  }
  if (typeof goal.timeUsedSeconds === "number" && goal.timeUsedSeconds > 0) {
    parts.push(formatGoalDuration(goal.timeUsedSeconds));
  }
  return parts.join(" · ");
}

export function formatGoalStatus(
  goal: GoalRecord | null,
  state: GoalModeState | null,
  useColor = true,
): string {
  if (!goal) {
    const msg = "No goal in the current session. Start one with :goal <objective>.";
    return `${useColor ? `${DIM}${msg}${RESET}` : msg}\n`;
  }
  const status = goal.status;
  const badge = (() => {
    if (!useColor) return `[${status}]`;
    switch (status) {
      case "active":
        return `${BOLD}${GREEN}● active${RESET}`;
      case "paused":
        return `${BOLD}${YELLOW}⏸ paused${RESET}`;
      case "complete":
        return `${BOLD}${GREEN}✓ complete${RESET}`;
      case "budget-limited":
        return `${BOLD}${YELLOW}⚠ budget-limited${RESET}`;
      case "dropped":
        return `${DIM}✗ dropped${RESET}`;
      default:
        return `${CYAN}${status}${RESET}`;
    }
  })();

  const lines: string[] = [];
  lines.push(`${useColor ? `${BOLD}${CYAN}Goal:${RESET}` : "Goal:"} ${goal.objective}`);
  lines.push(`${useColor ? `${DIM}Status:${RESET}` : "Status:"} ${badge}`);
  const usage = formatGoalUsageSummary(goal);
  if (usage) {
    lines.push(`${useColor ? `${DIM}Usage:${RESET}` : "Usage:"} ${usage}`);
  }
  if (typeof goal.tokensUsed === "number" && typeof goal.tokenBudget === "number" && goal.tokenBudget > 0) {
    const remaining = Math.max(0, goal.tokenBudget - goal.tokensUsed);
    lines.push(`${useColor ? `${DIM}Remaining:${RESET}` : "Remaining:"} ${formatGoalTokens(remaining)} tokens`);
  }
  if (state?.mode && state.mode !== "active" && state.mode !== status) {
    lines.push(`${useColor ? `${DIM}Mode:${RESET}` : "Mode:"} ${state.mode}`);
  }

  let hint = "";
  if (status === "paused") {
    hint = "Resume with :goal resume, or drop with :goal drop.";
  } else if (status === "active") {
    hint = "Pause with :goal pause, or drop with :goal drop.";
  } else if (status === "budget-limited") {
    hint = "Drop with :goal drop before starting a new goal.";
  }
  if (hint) {
    lines.push(useColor ? `${DIM}${hint}${RESET}` : hint);
  }
  return `${lines.join("\n")}\n`;
}

export function formatGoalTurnBanner(
  turnNum: number,
  goal: GoalRecord | null,
  useColor = true,
): string {
  const usage = formatGoalUsageSummary(goal);
  const label = usage ? `Goal turn ${turnNum} · ${usage}` : `Goal turn ${turnNum}`;
  return useColor
    ? `\n${DIM_GREY}── ${CYAN}${label}${RESET}${DIM_GREY} ──${RESET}\n`
    : `\n── ${label} ──\n`;
}

export function formatGoalCompletionBanner(
  goal: GoalRecord | null,
  interrupted: boolean,
  useColor = true,
): string {
  const usage = formatGoalUsageSummary(goal);
  const suffix = usage ? ` (${usage})` : "";
  if (interrupted || goal?.status === "paused") {
    const text = `⏸ Goal paused${suffix}. Resume with :goal resume (or :goal drop).`;
    return `${useColor ? `${YELLOW}${text}${RESET}` : text}\n`;
  }
  if (!goal || goal.status === "complete") {
    const obj = goal?.objective ? `: ${truncateText(goal.objective, 64)}` : "";
    const text = `✓ Goal completed${obj}${suffix}`;
    return `${useColor ? `${GREEN}${text}${RESET}` : text}\n`;
  }
  if (goal.status === "budget-limited") {
    const text = `⚠ Goal stopped — token budget reached${suffix}.`;
    return `${useColor ? `${YELLOW}${text}${RESET}` : text}\n`;
  }
  if (goal.status === "dropped") {
    const text = `✗ Goal dropped${suffix}.`;
    return `${useColor ? `${DIM}${text}${RESET}` : text}\n`;
  }
  const text = `■ Goal ended (${goal.status})${suffix}.`;
  return `${useColor ? `${DIM}${text}${RESET}` : text}\n`;
}

export function formatGoalHelp(useColor = true): string {
  const h = (s: string) => (useColor ? `${BOLD}${CYAN}${s}${RESET}` : s);
  const d = (s: string) => (useColor ? `${DIM}${s}${RESET}` : s);
  return [
    `${h("Usage:")} :goal [subcommand | --budget <N|50k> <objective>]  ${d("(alias: :>[objective])")}`,
    "",
    `  :goal                       ${d("Show current session's goal status")}`,
    `  :goal <objective>           ${d("Start foreground autonomous goal loop (Ctrl-C pauses)")}`,
    `  :goal --budget 50k <obj>    ${d("Start goal with a token budget cap (-b / --budget)")}`,
    `  :goal status                ${d("Show active/paused/completed goal status and token usage")}`,
    `  :goal resume                ${d("Resume paused goal in foreground")}`,
    `  :goal pause                 ${d("Pause active goal in current session")}`,
    `  :goal drop [-y]             ${d("Drop current goal (confirms unless -y/--yes)")}`,
  ].join("\n") + "\n";
}

function confirmDropOnTty(objective: string): boolean {
  let tty: number;
  try {
    tty = openSync("/dev/tty", "r+");
  } catch {
    return false;
  }
  try {
    const snippet = truncateText(objective.replace(/\s+/g, " ").trim(), 64);
    writeSync(
      tty,
      `${YELLOW}Drop goal?${RESET} ${DIM}"${snippet}" (accumulated usage stays in the session log)${RESET}\nProceed? [y/N]: `,
    );
    const bytes: number[] = [];
    const buf = Buffer.alloc(1);
    while (readSync(tty, buf, 0, 1, null) > 0) {
      if (buf[0] === 0x03 || buf[0] === 0x04 || buf[0] === 0x1b) return false;
      if (buf[0] === 0x0a || buf[0] === 0x0d) break;
      bytes.push(buf[0]!);
    }
    const ans = Buffer.from(bytes).toString("utf8").trim().toLowerCase();
    return ans === "y" || ans === "yes";
  } finally {
    closeSync(tty);
  }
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
      : `${style}${shown}${RESET}`;
    process.stderr.write(`\r\x1b[2K${style}${prefix}${label}${RESET}`);
  }
}

function summarizeToolArgs(toolName: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const rec = args as Record<string, unknown>;
  const pick =
    rec.i ??
    rec.command ??
    rec.path ??
    rec.pattern ??
    rec.query ??
    rec.op ??
    rec.objective;
  if (typeof pick === "string" && pick.trim()) {
    return truncateText(pick.replace(/\s+/g, " ").trim(), 72);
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

export async function runGoal(inv: GoalInvocation): Promise<number> {
  const isStdoutTTY = Boolean(process.stdout.isTTY);
  const isStderrTTY = Boolean(process.stderr.isTTY);

  if (inv.op === "help") {
    process.stdout.write(formatGoalHelp(isStdoutTTY));
    return 0;
  }
  if (inv.op === "error") {
    process.stderr.write(`${RED}${inv.error || "Invalid :goal arguments"}${RESET}\n`);
    return 1;
  }

  const requiresSession = inv.op === "get" || inv.op === "resume" || inv.op === "pause" || inv.op === "drop";
  if (requiresSession && !inv.sessionId) {
    if (inv.op === "get") {
      process.stdout.write(formatGoalStatus(null, null, isStdoutTTY));
      return 0;
    }
    process.stderr.write(`${RED}No active session in this shell. Start a goal with :goal <objective> or :resume a session first.${RESET}\n`);
    return 1;
  }

  const isStreamingOp = inv.op === "create" || inv.op === "resume";
  let tmpConfigDir: string | undefined;
  let configOverlayPath: string | undefined;
  if (isStreamingOp) {
    tmpConfigDir = mkdtempSync(join(tmpdir(), "omp-zsh-goal-"));
    configOverlayPath = join(tmpConfigDir, "goal-rpc.yml");
    writeFileSync(configOverlayPath, buildGoalConfigYaml(), "utf8");
  }

  const ompCmd = buildGoalOmpArgs(inv, configOverlayPath);
  const showFullThinking = process.env.OMP_ZSH_SHOW_THINKING === "1";

  const spinner = new StatusSpinner(isStderrTTY && isStreamingOp);
  const renderer = new StreamingMarkdownRenderer({ isTTY: isStdoutTTY });
  const decoder = new RpcFrameDecoder();

  let capturedSessionId: string | undefined = inv.sessionId;
  let capturedSessionFile: string | undefined;
  let capturedModel: string | undefined;
  let latestGoal: GoalRecord | null = null;
  let latestState: GoalModeState | null = null;
  let turnCount = 0;
  let emittedText = false;
  let printedError = false;
  let thinkingLineBuf = "";
  let inThinkingStream = false;
  let interrupted = false;
  let sigintCount = 0;
  let goalCmdResponded = false;
  let goalCompletedOrStopped = false;
  let stateRequested = false;
  let stdinClosed = false;
  let opExitCode = 0;
  let closeSafetyTimer: ReturnType<typeof setTimeout> | undefined;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  let idleStartTimer: ReturnType<typeof setTimeout> | undefined;
  let sawAgentStart = false;

  const activeUiAborts = new Map<string, AbortController>();
  let uiChain: Promise<void> = Promise.resolve();

  const isolateChildGroup = isStreamingOp && process.platform !== "win32";
  const proc = Bun.spawn(ompCmd, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    ...(isolateChildGroup ? { detached: true } : {}),
  } as Parameters<typeof Bun.spawn>[1]);

  const terminateChild = (sig: NodeJS.Signals = "SIGTERM") => {
    if (isolateChildGroup && typeof proc.pid === "number" && proc.pid > 0) {
      try {
        process.kill(-proc.pid, sig);
        return;
      } catch {
        // fall through to direct kill
      }
    }
    try {
      proc.kill(sig);
    } catch {
      // ignore
    }
  };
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
    clearTimeout(idleStartTimer);
    idleStartTimer = undefined;
    if (stdinClosed) return;
    stdinClosed = true;
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
  };

  const requestFinalState = (alsoFetchGoal = false) => {
    if (stateRequested) return;
    stateRequested = true;
    clearTimeout(idleStartTimer);
    idleStartTimer = undefined;
    if (alsoFetchGoal) {
      sendFrame({ id: "goal-final", type: "goal", op: "get" });
    }
    sendFrame({ id: "state-final", type: "get_state" });
    closeSafetyTimer = setTimeout(() => {
      closeStdin();
    }, 3000);
  };

  const persistState = () => {
    if (!inv.stateFile || !capturedSessionId) return;
    const sessionFile = capturedSessionFile || findSessionFile(capturedSessionId) || undefined;
    const modelFromFile = sessionFile ? readSessionModel(sessionFile) : null;
    writeStateFile(inv.stateFile, {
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
      if (isStreamingOp && isStderrTTY) {
        process.stderr.write(`\n${YELLOW}⏸ Pausing goal...${RESET}\n`);
      }
      sendFrame({ id: "abort-1", type: "abort" });
      if (isStreamingOp) {
        sendFrame({ id: "goal-pause-1", type: "goal", op: "pause" });
      }
      forceKillTimer = setTimeout(() => {
        requestFinalState(false);
        setTimeout(() => {
          closeStdin();
          terminateChild("SIGTERM");
        }, 800);
      }, 2500);
    } else {
      closeStdin();
      terminateChild("SIGTERM");
    }
  };
  const onTerm = () => {
    closeStdin();
    terminateChild("SIGTERM");
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onTerm);
  process.on("SIGHUP", onTerm);
  if (isStreamingOp) {
    spinner.start(inv.op === "resume" ? "Resuming goal..." : "Starting goal...");
  }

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

  const captureGoalPayload = (data: unknown): void => {
    if (!data || typeof data !== "object") return;
    const rec = data as Record<string, unknown>;
    if ("goal" in rec) {
      latestGoal = normalizeGoalRecord(rec.goal);
    }
    if ("state" in rec) {
      const st = rec.state && typeof rec.state === "object" ? (rec.state as Record<string, unknown>) : null;
      latestState = st
        ? {
            enabled: typeof st.enabled === "boolean" ? st.enabled : undefined,
            mode: typeof st.mode === "string" ? st.mode : undefined,
            goal: "goal" in st ? normalizeGoalRecord(st.goal) : latestGoal,
          }
        : null;
      if (!latestGoal && latestState?.goal) {
        latestGoal = latestState.goal;
      }
    }
  };

  const handleJsonEvent = (obj: Record<string, unknown>) => {
    const type = obj.type;

    if (type === "ready") {
      const supported = Array.isArray(obj.supportedProtocolVersions)
        ? obj.supportedProtocolVersions
        : [];
      if (supported.includes(2)) {
        sendFrame({ id: "proto-1", type: "negotiate_protocol", protocolVersion: 2 });
      }
      if (inv.op === "drop") {
        sendFrame({ id: "goal-check", type: "goal", op: "get" });
        return;
      }
      const cmd: Record<string, unknown> = { id: "goal-1", type: "goal", op: inv.op };
      if (inv.op === "create") {
        cmd.objective = inv.objective;
        if (inv.tokenBudget !== undefined) cmd.token_budget = inv.tokenBudget;
      }
      sendFrame(cmd);
      return;
    }

    if (type === "response") {
      const id = obj.id;

      if (id === "goal-check") {
        if (obj.success === false) {
          const msg = typeof obj.error === "string" && obj.error ? obj.error : "Failed to inspect goal";
          process.stderr.write(`${RED}${msg}${RESET}\n`);
          printedError = true;
          opExitCode = 1;
          closeStdin();
          return;
        }
        captureGoalPayload(obj.data);
        if (!latestGoal || latestGoal.status === "dropped") {
          process.stdout.write(`${isStdoutTTY ? DIM : ""}No active or paused goal to drop.${isStdoutTTY ? RESET : ""}\n`);
          closeStdin();
          return;
        }
        if (isStdoutTTY && !inv.yes && !confirmDropOnTty(latestGoal.objective)) {
          process.stderr.write(`${DIM}Cancelled.${RESET}\n`);
          closeStdin();
          return;
        }
        sendFrame({ id: "goal-1", type: "goal", op: "drop" });
        return;
      }

      if (id === "goal-1") {
        goalCmdResponded = true;
        if (obj.success === false) {
          spinner.stop();
          const msg = typeof obj.error === "string" && obj.error ? obj.error : `Goal ${inv.op} failed`;
          process.stderr.write(`${RED}${msg}${RESET}\n`);
          printedError = true;
          opExitCode = 1;
          goalCompletedOrStopped = true;
          requestFinalState(false);
          return;
        }
        captureGoalPayload(obj.data);

        if (!isStreamingOp) {
          if (inv.op === "get") {
            process.stdout.write(formatGoalStatus(latestGoal, latestState, isStdoutTTY));
          } else if (inv.op === "pause") {
            process.stdout.write(formatGoalStatus(latestGoal, latestState, isStdoutTTY));
          } else if (inv.op === "drop") {
            const msg = "Goal dropped.";
            process.stdout.write(`${isStdoutTTY ? `${DIM}${msg}${RESET}` : msg}\n`);
          }
          goalCompletedOrStopped = true;
          requestFinalState(false);
          return;
        }

        // Streaming op (`create` or `resume`): print concise start banner
        spinner.stop();
        const heading = inv.op === "resume" ? "Resuming goal" : "Starting goal";
        const budgetSuffix = latestGoal?.tokenBudget
          ? ` (budget ${formatGoalTokens(latestGoal.tokenBudget)} tokens)`
          : "";
        const objText = latestGoal?.objective || inv.objective || "";
        if (isStderrTTY) {
          process.stderr.write(
            `${BOLD}${CYAN}▶ ${heading}:${RESET} ${objText}${DIM}${budgetSuffix}  ·  Ctrl-C to pause${RESET}\n`,
          );
        }
        if (latestGoal && latestGoal.status !== "active") {
          goalCompletedOrStopped = true;
          requestFinalState(false);
          return;
        }
        spinner.start("Working...");
        // Safety guard in case RPC continuation never triggers agent_start
        idleStartTimer = setTimeout(() => {
          if (!sawAgentStart && !stateRequested && !interrupted) {
            goalCompletedOrStopped = true;
            requestFinalState(true);
          }
        }, 15_000);
        return;
      }

      if (id === "goal-pause-1") {
        if (obj.success === true) {
          captureGoalPayload(obj.data);
        }
        goalCompletedOrStopped = true;
        requestFinalState(false);
        return;
      }

      if (id === "goal-final") {
        if (obj.success === true) {
          captureGoalPayload(obj.data);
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
          if (!latestGoal && data.goal && typeof data.goal === "object") {
            captureGoalPayload({ goal: data.goal });
          }
        }
        closeStdin();
        return;
      }
      return;
    }

    if (type === "goal_updated") {
      captureGoalPayload(obj);
      return;
    }

    if (type === "agent_start") {
      sawAgentStart = true;
      clearTimeout(idleStartTimer);
      idleStartTimer = undefined;
      turnCount++;
      if (isStreamingOp && turnCount > 1) {
        const flushed = renderer.flush();
        if (flushed) {
          spinner.stop();
          process.stdout.write(flushed);
          emittedText = true;
        }
        spinner.stop();
        if (isStderrTTY) {
          process.stderr.write(formatGoalTurnBanner(turnCount, latestGoal, true));
        }
        spinner.start(`Goal turn ${turnCount}...`);
      }
      return;
    }

    if (type === "session_settled") {
      if (goalCmdResponded && isStreamingOp && !stateRequested) {
        goalCompletedOrStopped = true;
        spinner.stop();
        requestFinalState(true);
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
        if (flushed) process.stdout.write(flushed);
        process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
        emittedText = true;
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
          process.stdout.write(flushed);
          emittedText = true;
        }
        try {
          const resp = await handleExtensionUiRequest(req, { signal: ctrl.signal });
          if (resp && !stdinClosed && !ctrl.signal.aborted) {
            sendFrame(resp as unknown as Record<string, unknown>);
          }
        } finally {
          activeUiAborts.delete(req.id);
          if (!goalCompletedOrStopped && !interrupted && !stdinClosed) {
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
          spinner.stop();
          const flushed = renderer.flush();
          if (flushed) process.stdout.write(flushed);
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
            const candidate = lines[i]!.replace(/\*\*/g, "").trim();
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
      if (!interrupted && !goalCompletedOrStopped) {
        spinner.start("Working...");
      }
      return;
    }

    if (type === "agent_end") {
      spinner.stop();
      const flushed = renderer.flush();
      if (flushed) {
        process.stdout.write(flushed);
        emittedText = true;
      }
    }
  };

  const processLine = (line: string) => {
    if (!line.startsWith("{")) return;
    try {
      const raw = JSON.parse(line) as Record<string, unknown>;
      const frame = decoder.push(raw);
      if (frame) handleJsonEvent(frame);
    } catch {
      // ignore non-JSON line
    }
  };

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
    clearTimeout(idleStartTimer);
    for (const ctrl of activeUiAborts.values()) {
      ctrl.abort();
    }
    activeUiAborts.clear();
    await uiChain;
    closeStdin();
    spinner.stop();
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onTerm);
    process.off("SIGHUP", onTerm);
    if (tmpConfigDir) {
      rmSync(tmpConfigDir, { recursive: true, force: true });
    }
  }

  const tail = renderer.flush();
  if (tail) {
    process.stdout.write(tail);
    emittedText = true;
  }

  const exitCode = await proc.exited;
  await stderrPromise;
  persistState();

  if (isStreamingOp && !printedError && (goalCmdResponded || interrupted)) {
    process.stderr.write(formatGoalCompletionBanner(latestGoal, interrupted, isStderrTTY));
  }

  if (interrupted) {
    return 130;
  }

  if ((opExitCode !== 0 || exitCode !== 0) && !emittedText && !printedError) {
    const errText = stderrChunks.join("").trim();
    if (errText) {
      process.stderr.write(`${RED}${errText}${RESET}\n`);
    }
  }

  return opExitCode !== 0 ? opExitCode : exitCode;
}

if (import.meta.main) {
  const inv = parseGoalArgs(process.argv.slice(2));
  const code = await runGoal(inv);
  process.exit(code);
}
