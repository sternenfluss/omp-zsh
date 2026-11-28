import { writeFileSync } from "node:fs";
import { isThinkingLevel, splitModelSpec } from "./models.ts";
import {
  ENV_TERM_ACK_FILE,
  ENV_TERM_CURRENT_CWD,
  TERM_CONTEXT_CUSTOM_TYPE,
  formatTerminalContextXml,
  parseTerminalContextFromEnv,
  writeAckFile,
} from "./term-context.ts";

export const ENV_TUI_EXIT_STATE_FILE = "_OMP_ZSH_TUI_EXIT_STATE_FILE";

export interface TuiExitState {
  sessionId: string;
  sessionFile: string;
  model: string;
  thinking: string;
  modelSpec: string;
  startModel: string;
  startThinking: string;
  startModelSpec: string;
  startCaptured: boolean;
  modelChanged: boolean;
}

export interface OmpExtensionModel {
  provider?: string;
  id?: string;
}

export interface OmpExtensionContext {
  cwd?: string;
  model?: OmpExtensionModel | null;
  agent?: {
    kind?: "main" | "sub" | string;
  };
  sessionManager?: {
    getSessionId?: () => string | undefined;
    getSessionFile?: () => string | undefined;
  };
}

export interface BeforeAgentStartEvent {
  reason?: string;
  prompt?: string;
}

export interface BeforeAgentStartResult {
  message?: {
    customType: string;
    content: string;
    display: boolean;
    attribution?: "user" | "agent";
    details?: Record<string, unknown>;
  };
}

export interface OmpExtensionAPI {
  getThinkingLevel?: () => string | undefined;
  on(
    event: "before_agent_start",
    handler: (
      event: BeforeAgentStartEvent,
      ctx: OmpExtensionContext,
    ) => BeforeAgentStartResult | undefined | Promise<BeforeAgentStartResult | undefined>,
  ): void;
  on(
    event: "agent_start",
    handler: (event: unknown, ctx: OmpExtensionContext) => void | Promise<void>,
  ): void;
  on(
    event: "session_clear",
    handler: (event: unknown, ctx: OmpExtensionContext) => void | Promise<void>,
  ): void;
  on(
    event: "session_start",
    handler: (event: unknown, ctx: OmpExtensionContext) => void | Promise<void>,
  ): void;
  on(
    event: "session_shutdown",
    handler: (event: unknown, ctx: OmpExtensionContext) => void | Promise<void>,
  ): void;
}

function formatExtModel(model?: OmpExtensionModel | null): string {
  if (!model || typeof model.id !== "string" || !model.id) return "";
  if (typeof model.provider === "string" && model.provider) {
    return `${model.provider}/${model.id}`;
  }
  return model.id;
}

function combineModelAndThinking(model: string, thinking: string): string {
  if (!model) return "";
  const cleanThinking = thinking.trim();
  if (cleanThinking && isThinkingLevel(cleanThinking) && !splitModelSpec(model).thinking) {
    return `${model}:${cleanThinking}`;
  }
  return model;
}

function readThinkingLevel(pi: OmpExtensionAPI): string {
  try {
    const raw = pi.getThinkingLevel?.();
    return typeof raw === "string" && isThinkingLevel(raw) ? raw : "";
  } catch {
    return "";
  }
}

/**
 * Bundled omp extension loaded via `-e` by omp-zsh for interactive TUI runs
 * and when there are unsent Zsh shell commands in the current terminal/repo.
 *
 * - Injects a compact `<shell_activity>` custom_message once on the first real
 *   prompt (`reason === "prompt"`), preserving prompt prefix caching and keeping
 *   the raw user message / session title untouched.
 * - Tolerates `before_agent_start` policy retries by only marking consumed and
 *   writing the Zsh watermark ack file once `agent_start` fires.
 * - If the user opens `:tui` and quits without sending a prompt, `ack` is never
 *   written so Zsh retains the unsent commands for the next prompt.
 * - Records final main-session ID, file, model, and thinking level on
 *   `session_shutdown` so Zsh preserves TUI model changes even when breadcrumbs
 *   are unchanged or a brand-new lazy session exits without a turn.
 */
export default function ompZshTermContext(
  pi: OmpExtensionAPI,
  env: Record<string, string | undefined> = process.env,
): void {
  let consumed = false;
  let pendingMaxSeq = 0;
  let startCaptured = false;
  let startModel = "";
  let startThinking = "";
  let startModelSpec = "";

  pi.on("session_start", (_event, ctx) => {
    if (ctx?.agent?.kind && ctx.agent.kind !== "main") return;
    if (startCaptured) return;
    startCaptured = true;
    startModel = formatExtModel(ctx?.model);
    startThinking = readThinkingLevel(pi);
    startModelSpec = combineModelAndThinking(startModel, startThinking);
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (consumed) return undefined;
    if (event?.reason && event.reason !== "prompt") {
      return undefined;
    }

    const parsed = parseTerminalContextFromEnv(env);
    if (parsed.entries.length === 0) {
      pendingMaxSeq = 0;
      return undefined;
    }

    const currentCwd = env[ENV_TERM_CURRENT_CWD] || ctx?.cwd || "";
    const content = formatTerminalContextXml(parsed.entries, currentCwd);
    if (!content) {
      pendingMaxSeq = 0;
      return undefined;
    }

    pendingMaxSeq = parsed.maxSeq;
    return {
      message: {
        customType: TERM_CONTEXT_CUSTOM_TYPE,
        content,
        display: false,
        attribution: "agent",
        details: {
          count: parsed.entries.length,
          maxSeq: parsed.maxSeq,
        },
      },
    };
  });

  pi.on("agent_start", (_event, ctx) => {
    if (consumed || pendingMaxSeq <= 0) return;
    consumed = true;
    const ackFile = env[ENV_TERM_ACK_FILE];
    if (ackFile) {
      const sessionId = ctx?.sessionManager?.getSessionId?.();
      writeAckFile(ackFile, pendingMaxSeq, sessionId);
    }
  });

  pi.on("session_clear", () => {
    // Clearing context in-place inside TUI does not re-replay startup Zsh commands
    consumed = true;
    pendingMaxSeq = 0;
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx?.agent?.kind && ctx.agent.kind !== "main") return;
    const exitFile = env[ENV_TUI_EXIT_STATE_FILE];
    if (!exitFile) return;
    const model = formatExtModel(ctx?.model);
    const thinking = readThinkingLevel(pi);
    const modelSpec = combineModelAndThinking(model, thinking);
    const payload: TuiExitState = {
      sessionId: ctx?.sessionManager?.getSessionId?.() || "",
      sessionFile: ctx?.sessionManager?.getSessionFile?.() || "",
      model,
      thinking,
      modelSpec,
      startModel,
      startThinking,
      startModelSpec,
      startCaptured,
      modelChanged: startCaptured
        ? model !== startModel || thinking !== startThinking
        : false,
    };
    try {
      writeFileSync(exitFile, `${JSON.stringify(payload)}\n`, "utf8");
    } catch {
      // Best-effort handoff; never disrupt shutdown
    }
  });
}
