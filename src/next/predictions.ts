import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonClientRequest } from "../daemon/protocol.ts";
import { getAgentDir } from "../session.ts";
import { isSensitiveCommand } from "../term-context.ts";
import { scrubScrollbackSecrets } from "./scrollback.ts";

type Request = Extract<DaemonClientRequest, { type: "predict" }>;
type Rpc = (frame: Record<string, unknown>, timeout: number) => Promise<{ success?: unknown; data?: unknown }>;
type Env = Record<string, string | undefined>;

function sensitive(text: string): boolean {
  return isSensitiveCommand(text) || scrubScrollbackSecrets(text).redactedCount > 0 ||
    /\b(?:password|passwd|passphrase|api[-_ ]?key|authorization|private key|bearer|cookie|token|secret)\b/i.test(text);
}

// Private Bun IPC between the daemon and its RPC child; not OMP wire commands.
export type PredictionCommand = { type: "composer_predict"; id: string; sessionId: string } | { type: "composer_cancel" };
export type PredictionEvent = { type: "composer_settings"; timeoutMs: number } | { type: "composer_choices"; id: string; choices: string[] };

export function safeSuggestion(value: unknown): string {
  if (typeof value !== "string" || value.length > 500 || value.includes("NO_PREDICTION") || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return "";
  const text = value.trim();
  // Accepting a suggestion must leave ordinary prose, not a slash command,
  // attachment, shell escape, named workflow, or invisible second line.
  if (!/^\p{L}/u.test(text) || /[@`^]|\$\(|\[paste:/i.test(text) || sensitive(text)) return "";
  return text;
}

// Bare shell drafts must never fall through to a remote provider, fuzzy model
// selection, provider discovery, a proxy, redirects, or automatic OMP context.
export function intentEndpoint(env: Env): { url: URL; model: string } | undefined {
  const spec = env.OMP_ZSH_INTENT_MODEL?.trim();
  if (!spec) return;
  const slash = spec.indexOf("/");
  if (slash < 1) return;
  const model = spec.slice(slash + 1);
  try {
    const config = Bun.YAML.parse(readFileSync(join(getAgentDir(env), "models.yml"), "utf8")) as {
      providers?: Record<string, { baseUrl?: string; api?: string; models?: { id: string }[] }>;
    };
    const provider = config.providers?.[spec.slice(0, slash)];
    if (provider?.api !== "openai-completions" || !provider.models?.some(m => m.id === model) || !provider.baseUrl) return;
    const url = new URL(provider.baseUrl);
    if (!/^https?:$/.test(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
        url.username || url.password || url.search || url.hash) return;
    if (url.hostname === "localhost") url.hostname = "127.0.0.1";
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/chat/completions`;
    return { url, model };
  } catch {
    return;
  }
}

// OMP may need to open the local prediction engine and ingest history on
// its first query. This is asynchronous; the editor discards stale results.
export const WORD_TIMEOUT_MS = 30_000;

export function eligibleDraft(text: string): boolean {
  return typeof text === "string" && text.length > 0 && text.length <= 640 && !/[\p{Cc}\p{Cf}]/u.test(text) && !sensitive(text);
}

export async function predictWord(rpc: Rpc, text: string, feedback?: { suggestion: string; accepted: boolean }): Promise<string> {
  if (!eligibleDraft(text)) return "";
  const cursor = text.length; // OMP uses UTF-16 indices, unlike ZLE.
  if (feedback) {
    const { suggestion, accepted } = feedback;
    if (typeof suggestion === "string" && suggestion.length <= 512 && typeof accepted === "boolean") {
      await rpc({ type: "predict_word_feedback", text, cursor, suggestion, accepted }, 500);
    }
    return "";
  }
  const result = await rpc({ type: "predict_word", text, cursor }, WORD_TIMEOUT_MS);
  const suffix = (result.data as { suffix?: string } | undefined)?.suffix;
  return result.success === true && typeof suffix === "string" && suffix.length <= 512 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(suffix) ? suffix : "";
}

export class Predictions {
  private readonly endpoint: ReturnType<typeof intentEndpoint>;
  private classifying?: AbortController;
  private timeoutMs = 0;
  private next?: {
    id: string;
    value: Promise<string[]>;
    resolve: (choices: string[]) => void;
    timer?: ReturnType<typeof setTimeout>;
  };

  constructor(env: Env, private readonly rpc: Rpc,
    private readonly send: (message: PredictionCommand) => void,
    private readonly invalidate: () => void) {
    this.endpoint = intentEndpoint(env);
  }

  cancel(): void {
    this.classifying?.abort();
    const next = this.next;
    if (!next) return;
    this.next = undefined;
    if (next.timer) {
      clearTimeout(next.timer);
      this.send({ type: "composer_cancel" });
      next.resolve([]);
    }
    this.invalidate();
  }

  receive(event: PredictionEvent): void {
    if (event?.type === "composer_settings") {
      this.cancel();
      this.timeoutMs = event.timeoutMs;
    } else if (event?.type === "composer_choices" && this.next?.id === event.id && this.next.timer) {
      clearTimeout(this.next.timer);
      this.next.timer = undefined;
      this.next.resolve(event.choices.slice(0, 4).map(safeSuggestion).filter(Boolean));
    }
  }

  afterTurn(id: string, sessionId: string, prompt: string, answer: string): void {
    this.cancel();
    if (!this.timeoutMs || !prompt || !answer || prompt.startsWith("/") || sensitive(prompt) || sensitive(answer)) return;
    const { promise, resolve } = Promise.withResolvers<string[]>();
    const timer = setTimeout(() => this.cancel(), this.timeoutMs);
    this.next = { id, value: promise, resolve, timer };
    this.send({ type: "composer_predict", id, sessionId });
  }

  get pending(): boolean {
    return this.next?.timer !== undefined;
  }

  async choices(): Promise<string[]> {
    const next = this.next;
    if (!next) return [];
    const choices = await next.value;
    return next === this.next ? choices : [];
  }

  async predict(req: Request): Promise<string> {
    const { kind, text } = req;
    if (kind === "word") return predictWord(this.rpc, text);
    if (kind === "feedback" && req.suggestion !== undefined && req.accepted !== undefined) {
      return predictWord(this.rpc, text, { suggestion: req.suggestion, accepted: req.accepted });
    }
    if (kind === "intent") {
      if (!this.endpoint || !eligibleDraft(text) || !/^\p{L}{1,24}( +\p{L}{1,24})+ *$/u.test(text)) return "";
      this.classifying?.abort();
      this.classifying = new AbortController();
      const response = await fetch(this.endpoint.url, {
        method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error", proxy: "",
        signal: AbortSignal.any([this.classifying.signal, AbortSignal.timeout(3500)]),
        body: JSON.stringify({ model: this.endpoint.model, temperature: 0, max_tokens: 4, stream: false,
          messages: [{ role: "system", content: "Classify this draft as a natural language question/request or a shell command. Return exactly ASK for a clear request, otherwise SHELL." }, { role: "user", content: text }] }),
      });
      if (!response.ok) return "";
      const result = await response.json() as { choices?: { message?: { content?: string } }[] };
      return result.choices?.[0]?.message?.content?.trim() === "ASK" ? ": " : "";
    }
    return "";
  }
}
