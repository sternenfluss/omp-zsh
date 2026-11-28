import {
  ENV_TERM_ACK_FILE,
  ENV_TERM_CURRENT_CWD,
  TERM_CONTEXT_CUSTOM_TYPE,
  formatTerminalContextXml,
  parseTerminalContextFromEnv,
  writeAckFile,
} from "./term-context.ts";

export interface OmpExtensionContext {
  cwd?: string;
  sessionManager?: {
    getSessionId?: () => string | undefined;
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
    attribution: "agent" | "user";
    details?: Record<string, unknown>;
  };
}

export interface OmpExtensionAPI {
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
}

/**
 * Bundled omp extension loaded via `-e` by omp-zsh when there are unsent Zsh
 * shell commands in the current terminal/repo.
 *
 * - Injects a compact `<shell_activity>` custom_message once on the first real
 *   prompt (`reason === "prompt"`), preserving prompt prefix caching and keeping
 *   the raw user message / session title untouched.
 * - Tolerates `before_agent_start` policy retries by only marking consumed and
 *   writing the Zsh watermark ack file once `agent_start` fires.
 * - If the user opens `:tui` and quits without sending a prompt, `ack` is never
 *   written so Zsh retains the unsent commands for the next prompt.
 */
export default function ompZshTermContext(
  pi: OmpExtensionAPI,
  env: Record<string, string | undefined> = process.env,
): void {
  let consumed = false;
  let pendingMaxSeq = 0;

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
}
