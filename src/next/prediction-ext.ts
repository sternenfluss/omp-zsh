import type { PredictionCommand, PredictionEvent } from "./predictions.ts";

// Loaded only by the resident OMP process. Resolve helpers from that executable,
// not a separately installed (and possibly older) coding-agent package.
const agent = "@oh-my-pi/pi-coding-agent";
const catalog = "@oh-my-pi/pi-catalog/compat";
async function loadComposer() {
  const [config, settings, prediction, cache, limits] = await Promise.all([
    import(`${agent}/config/settings`), import(`${agent}/modes/settings`),
    import(`${agent}/session/composer-prediction`), import(`${catalog}/side-turn-cache`),
    import(`${catalog}/output-limits`),
  ]);
  return { config, settings, prediction, cache, limits };
}

interface Context {
  mode: string;
  cwd: string;
  agent: { kind: string };
  model?: { thinking?: { mode?: string } };
  sessionManager: { getSessionId(): string };
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  runEphemeralTurn?(options: {
    promptText: string;
    purpose: string;
    minimizeEffort: boolean;
    maxTokens?: number;
    signal: AbortSignal;
  }): Promise<{ replyText: string }>;
}
interface Extension {
  getThinkingLevel(): string | undefined;
  on(event: string, handler: (event: unknown, ctx: Context) => void | Promise<void>): void;
}

export default function registerPrediction(pi: Extension): void {
  if (!process.send) return;
  let dispose: (() => void) | undefined;
  pi.on("session_start", async (_, ctx) => {
    if (ctx.mode !== "rpc" || ctx.agent.kind !== "main" || !ctx.runEphemeralTurn) return;
    // No compatible host means no additional inference, never a different provider.
    const host = await loadComposer().catch(() => undefined);
    if (!host) return;
    const { config, settings, prediction, cache, limits } = host;
    const prefs = config.findScopedSettings?.(ctx.cwd);
    const { cfgComposerPredictions: enabled, cfgComposerPredictionAlternatives: multi,
      cfgComposerPredictionTimeoutMs: timeout } = settings;
    if (!prefs?.onEffectiveChange || !enabled || !multi || !timeout) return;
    const send = (event: PredictionEvent) => {
      if (process.connected) process.send?.(event);
    };
    let controller: AbortController | undefined;
    const configure = () => {
      controller?.abort();
      send({ type: "composer_settings", timeoutMs: enabled.get(prefs) ? timeout.get(prefs) : 0 });
    };
    const run = async (sessionId: string, signal: AbortSignal): Promise<string[]> => {
      const model = ctx.model;
      const eligible = () => ctx.sessionManager.getSessionId() === sessionId && ctx.isIdle() &&
        !ctx.hasPendingMessages() && enabled.get(prefs) && !signal.aborted;
      if (!model || !eligible() || !cache.canCacheTurnEndSideTurn(model)) return [];
      const alternatives = multi.get(prefs);
      const mode = model.thinking?.mode;
      const cap = prediction.composerPredictionCapFits({ model, thinkingLevel: pi.getThinkingLevel(),
        ephemeralMaxTokensPreservesRequest: () => mode !== "budget" && mode !== "anthropic-budget-effort" &&
          limits.supportsOutputTokenLimit(model) });
      // OMP retains the prompt-cache prefix. Without readTools no tool can run.
      const result = await ctx.runEphemeralTurn!({
        promptText: prediction.renderComposerPredictionPrompt(alternatives),
        purpose: prediction.COMPOSER_PREDICTION_USAGE_PURPOSE,
        minimizeEffort: true,
        maxTokens: cap ? prediction.COMPOSER_PREDICTION_MAX_TOKENS : undefined,
        signal,
      });
      return eligible() ? prediction.parseComposerPredictionReply(result.replyText, alternatives) ?? [] : [];
    };
    const receive = (message: PredictionCommand) => {
      if (message?.type === "composer_cancel") controller?.abort();
      if (message?.type !== "composer_predict") return;
      controller?.abort();
      const task = controller = new AbortController();
      const signal = AbortSignal.any([task.signal, AbortSignal.timeout(timeout.get(prefs))]);
      void run(message.sessionId, signal).catch(() => []).then(choices => {
        if (!task.signal.aborted) send({ type: "composer_choices", id: message.id, choices });
      });
    };
    dispose?.();
    const unwatch = prefs.onEffectiveChange([enabled, multi, timeout], configure);
    process.on("message", receive);
    dispose = () => {
      controller?.abort();
      unwatch();
      process.off("message", receive);
    };
    configure();
  });
  pi.on("session_shutdown", (_, ctx) => {
    if (ctx.agent.kind === "main") {
      dispose?.();
      dispose = undefined;
    }
  });
}
