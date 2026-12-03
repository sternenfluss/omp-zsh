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
import {
  captureTerminalScrollback,
  detectScrollbackBackend,
  formatScrollbackToolText,
  type CommandExecutor,
  type ScrollbackScope,
} from "./next/scrollback.ts";
import { registerOrchestrationExtensions } from "./next/orch-ext.ts";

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

export interface OmpExtensionToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  loadMode?: "essential" | "discoverable";
  approval?: "read" | "write" | "exec";
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: OmpExtensionContext,
  ): Promise<{
    content: Array<{ type: "text"; text: string }>;
    details?: Record<string, unknown>;
    isError?: boolean;
  }>;
}

export interface OmpExtensionAPI {
  getThinkingLevel?: () => string | undefined;
  zod?: {
    object: (shape: Record<string, unknown>) => unknown;
    string: () => {
      describe: (d: string) => unknown;
      optional: () => { describe: (d: string) => unknown };
    };
    number: () => {
      int: () => {
        min: (n: number) => {
          max: (n: number) => {
            optional: () => { describe: (d: string) => unknown };
          };
        };
      };
    };
    enum: (values: [string, ...string[]]) => {
      describe: (d: string) => unknown;
      optional: () => { describe: (d: string) => unknown };
    };
  };
  typebox?: {
    Type: {
      Object: (props: Record<string, unknown>) => unknown;
      Optional: (schema: unknown) => unknown;
      String: (opts?: Record<string, unknown>) => unknown;
      Integer: (opts?: Record<string, unknown>) => unknown;
      Union: (schemas: unknown[], opts?: Record<string, unknown>) => unknown;
      Literal: (val: string) => unknown;
    };
  };
  registerTool?: (tool: OmpExtensionToolDefinition) => void;
  on(
    event: "before_agent_start",
    handler: (
      event: BeforeAgentStartEvent,
      ctx: OmpExtensionContext,
    ) => BeforeAgentStartResult | undefined | Promise<BeforeAgentStartResult | undefined>,
  ): void;
  on(
    event: "tool_call",
    handler: (
      event: unknown,
      ctx: OmpExtensionContext,
    ) => { block?: boolean; reason?: string } | undefined | Promise<{ block?: boolean; reason?: string } | undefined>,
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

function buildScrollbackParameters(pi: OmpExtensionAPI): unknown {
  try {
    if (pi.zod && typeof pi.zod.object === "function") {
      const z = pi.zod;
      return z.object({
        lines: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Number of recent terminal scrollback lines to capture (default 120, max 500)."),
        scope: z
          .enum(["scrollback", "last_command"])
          .optional()
          .describe(
            "Capture recent pane scrollback ('scrollback', default) or the last command's output when supported ('last_command', e.g. kitty OSC 133).",
          ),
      });
    }
    if (pi.typebox?.Type && typeof pi.typebox.Type.Object === "function") {
      const T = pi.typebox.Type;
      return T.Object({
        lines: T.Optional(
          T.Integer({
            minimum: 1,
            maximum: 500,
            description: "Number of recent terminal scrollback lines to capture (default 120, max 500).",
          }),
        ),
        scope: T.Optional(
          T.Union([T.Literal("scrollback"), T.Literal("last_command")], {
            description:
              "Capture recent pane scrollback ('scrollback', default) or the last command's output when supported ('last_command').",
          }),
        ),
      });
    }
  } catch {
    // Fall back to plain JSON Schema if injected builder shape differs
  }
  return {
    type: "object",
    properties: {
      lines: {
        type: "integer",
        minimum: 1,
        maximum: 500,
        description: "Number of recent terminal scrollback lines to capture (default 120, max 500).",
      },
      scope: {
        type: "string",
        enum: ["scrollback", "last_command"],
        description: "Capture recent pane scrollback or last command output when supported.",
      },
    },
  };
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
  opts?: { exec?: CommandExecutor; platform?: NodeJS.Platform },
): void {
  let consumed = false;
  let pendingMaxSeq = 0;
  let startCaptured = false;
  let startModel = "";
  let startThinking = "";
  let startModelSpec = "";

  const detectedScrollback = detectScrollbackBackend(env, opts?.platform);
  const scrollbackRegistered = Boolean(detectedScrollback && typeof pi.registerTool === "function");
  if (scrollbackRegistered && pi.registerTool) {
    pi.registerTool({
      name: "terminal_scrollback",
      label: "Terminal Scrollback",
      description:
        `Read recent sanitized output from the user's active ${detectedScrollback!.name} terminal pane on demand ` +
        "(ANSI/alt-screen stripped, secrets scrubbed, line/byte capped). Call only when the user refers to recent terminal output, errors, or logs not already in context.",
      parameters: buildScrollbackParameters(pi),
      loadMode: "essential",
      approval: "read",
      async execute(_toolCallId, params) {
        const rawLines = typeof params?.lines === "number" ? params.lines : undefined;
        const scope: ScrollbackScope = params?.scope === "last_command" ? "last_command" : "scrollback";
        const captured = captureTerminalScrollback({
          lines: rawLines,
          scope,
          env,
          platform: opts?.platform,
          exec: opts?.exec,
        });
        const text = formatScrollbackToolText(captured);
        return {
          content: [{ type: "text", text }],
          isError: !captured.ok,
          details: {
            backend: captured.backend,
            scope: captured.scope,
            lines: captured.lines,
            totalLines: captured.totalLines,
            bytes: captured.bytes,
            truncated: captured.truncated,
            redactedCount: captured.redactedCount,
          },
        };
      },
    });
  }
  registerOrchestrationExtensions(pi, env);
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
    const content = formatTerminalContextXml(parsed.entries, currentCwd, undefined, scrollbackRegistered);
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
