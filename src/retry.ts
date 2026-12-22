/**
 * Structured exponential backoff retry helpers for transient LLM provider,
 * rate-limit, and network failures in omp-zsh.
 */

export const DEFAULT_RETRY_ENABLED = true;
export const DEFAULT_RETRY_BASE_MS = 2_000;
export const DEFAULT_RETRY_MAX_MS = 1_200_000; // 20 minutes
export const DEFAULT_RETRY_MAX_ATTEMPTS = 12;

export interface RetryPolicy {
  enabled: boolean;
  baseDelayMs: number;
  maxDelayMs: number;
  maxAttempts: number;
}

export interface RetryErrorInput {
  error?: unknown;
  message?: string;
  code?: string;
  retryable?: boolean;
  exitCode?: number;
}

const NON_RETRYABLE_PATTERNS: readonly RegExp[] = [
  /\b400\b.*\b(bad request|invalid)\b/i,
  /\b(401|403)\b/i,
  /\b(unauthorized|forbidden|invalid api key|incorrect api key|authentication failed|auth(?:entication)? (?:error|required)|permission denied|billing|insufficient[_ ]quota|credit balance)\b/i,
  /\b404\b.*\b(not found|model)\b/i,
  /\bmodel\b.*\b(not found|does not exist|unsupported)\b/i,
  /\b(context[_ ]length[_ ]exceeded|maximum context length|prompt is too long|too many tokens|request too large|payload too large|413)\b/i,
  /\b(invalid_request_error|invalid argument|unknown flag|unrecognized option)\b/i,
  /\b(aborted|cancelled|canceled|interrupted)\b/i,
];

const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ECONNREFUSED",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "FETCH_ERROR",
  "NETWORK_ERROR",
  "RATE_LIMIT",
  "RATE_LIMITED",
  "OVERLOADED",
  "SERVICE_UNAVAILABLE",
  "TIMEOUT",
]);

const RETRYABLE_PATTERNS: readonly RegExp[] = [
  /\b429\b/,
  /\b(500|502|503|504|520|522|524|529)\b/,
  /\brate[ -]?limit(?:ed|ing)?\b/i,
  /\btoo many requests\b/i,
  /\boverloaded(?:_error)?\b/i,
  /\btemporarily unavailable\b/i,
  /\bservice unavailable\b/i,
  /\bserver[ -]?error\b/i,
  /\binternal[ -]?(?:server[ -]?)?error\b/i,
  /\bbad gateway\b/i,
  /\bgateway timeout\b/i,
  /\b(?:at|over) capacity\b/i,
  /\bresource[_ ]exhausted\b/i,
  /\btry again (?:later|in|after)\b/i,
  /\bplease wait\b.*\bretry\b/i,
  /\bfetch failed\b/i,
  /\bnetwork error\b/i,
  /\bsocket hang up\b/i,
  /\bconnection (?:reset|refused|closed|terminated|timed out)\b/i,
  /\b(?:ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|EHOSTUNREACH|ECONNREFUSED|EAI_AGAIN)\b/,
  /\bstream (?:interrupted|closed unexpectedly|error)\b/i,
  /\bapi[_ ]error\b/i,
];

function parsePositiveInt(raw: string | undefined, fallback: number, min = 0): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min) return fallback;
  return n;
}

export function resolveRetryPolicy(
  env: Record<string, string | undefined> = process.env,
): RetryPolicy {
  const rawEnabled = env.OMP_ZSH_AUTO_RETRY?.trim().toLowerCase();
  const enabled =
    rawEnabled === undefined || rawEnabled === ""
      ? DEFAULT_RETRY_ENABLED
      : rawEnabled === "1" || rawEnabled === "true" || rawEnabled === "yes" || rawEnabled === "on";

  const maxWaitSec = parsePositiveInt(
    env.OMP_ZSH_RETRY_MAX_WAIT,
    Math.floor(DEFAULT_RETRY_MAX_MS / 1000),
    1,
  );
  const baseSec = parsePositiveInt(
    env.OMP_ZSH_RETRY_BASE_WAIT,
    Math.floor(DEFAULT_RETRY_BASE_MS / 1000),
    1,
  );
  const maxAttempts = parsePositiveInt(
    env.OMP_ZSH_RETRY_MAX_ATTEMPTS,
    DEFAULT_RETRY_MAX_ATTEMPTS,
    0,
  );

  const maxDelayMs = Math.max(1_000, maxWaitSec * 1_000);
  const baseDelayMs = Math.min(Math.max(1_000, baseSec * 1_000), maxDelayMs);

  return {
    enabled: enabled && maxAttempts > 0,
    baseDelayMs,
    maxDelayMs,
    maxAttempts,
  };
}

function readObjectFields(value: unknown): {
  message?: string;
  code?: string;
  retryable?: boolean;
  retryAfterMs?: number;
} {
  if (typeof value === "string") {
    return { message: value };
  }
  if (!value || typeof value !== "object") {
    return {};
  }
  const obj = value as Record<string, unknown>;
  const message =
    typeof obj.message === "string"
      ? obj.message
      : typeof obj.error === "string"
        ? obj.error
        : undefined;
  const code =
    typeof obj.code === "string"
      ? obj.code
      : typeof obj.httpStatus === "number"
        ? String(obj.httpStatus)
        : typeof obj.status === "number"
          ? String(obj.status)
          : undefined;
  const retryable = typeof obj.retryable === "boolean" ? obj.retryable : undefined;
  let retryAfterMs: number | undefined;
  if (typeof obj.retryAfterMs === "number" && Number.isFinite(obj.retryAfterMs) && obj.retryAfterMs > 0) {
    retryAfterMs = obj.retryAfterMs;
  } else if (typeof obj.retryAfter === "number" && Number.isFinite(obj.retryAfter) && obj.retryAfter > 0) {
    retryAfterMs = obj.retryAfter * 1_000;
  }
  return { message, code, retryable, retryAfterMs };
}

/**
 * Classifies whether a turn/provider failure is transient and safe to retry.
 */
export function isRetryableError(input: unknown): boolean {
  if (!input) return false;

  if (typeof input === "string") {
    if (NON_RETRYABLE_PATTERNS.some((p) => p.test(input))) return false;
    return RETRYABLE_PATTERNS.some((p) => p.test(input));
  }

  const structured = input as RetryErrorInput;
  if (structured.exitCode === 130) return false;

  const nested = readObjectFields(structured.error ?? input);
  const explicitRetryable =
    typeof structured.retryable === "boolean" ? structured.retryable : nested.retryable;

  const message = [structured.message, nested.message].filter(Boolean).join(" ").trim();
  const code = (structured.code || nested.code || "").trim().toUpperCase();

  // Respect explicit false from omp RpcPromptError.retryable
  if (explicitRetryable === false) return false;

  // Non-retryable patterns take precedence unless provider explicitly marked retryable=true
  if (explicitRetryable !== true && message && NON_RETRYABLE_PATTERNS.some((p) => p.test(message))) {
    return false;
  }

  if (explicitRetryable === true) return true;
  if (code && RETRYABLE_CODES.has(code)) return true;
  if (code === "429" || /^5\d\d$/.test(code)) return true;

  return Boolean(message && RETRYABLE_PATTERNS.some((p) => p.test(message)));
}

/**
 * Extracts a server-suggested Retry-After duration in milliseconds, if present
 * in an error object or message text (e.g. `Retry-After: 30`, `retry in 12s`,
 * `try again in 2m 30s`, `reset in 1h 5m`).
 */
export function parseRetryAfterMs(input: unknown): number | null {
  if (!input) return null;
  const nested = readObjectFields(
    typeof input === "object" && input !== null && "error" in input
      ? (input as RetryErrorInput).error ?? input
      : input,
  );
  if (nested.retryAfterMs !== undefined) {
    return Math.round(nested.retryAfterMs);
  }

  const text =
    typeof input === "string"
      ? input
      : [
          typeof (input as RetryErrorInput).message === "string" ? (input as RetryErrorInput).message : "",
          nested.message || "",
        ]
          .filter(Boolean)
          .join(" ");

  if (!text) return null;

  // `Retry-After: 45` or `retry_after=45`
  const headerMatch = text.match(/retry[-_ ]after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|m|min|minutes)?/i);
  if (headerMatch) {
    const val = Number.parseFloat(headerMatch[1]);
    if (Number.isFinite(val) && val > 0) {
      const unit = (headerMatch[2] || "s").toLowerCase();
      if (unit === "ms") return Math.round(val);
      if (unit.startsWith("m")) return Math.round(val * 60_000);
      return Math.round(val * 1_000);
    }
  }

  // `retry in 1m 30s` / `try again in 45s` / `wait 120 seconds` / `resets in 5m`
  const phraseMatch = text.match(
    /(?:retry|try again|wait|resets?|available)\s+(?:in|after)\s+(?:(\d+)\s*h(?:ours?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d+(?:\.\d+)?)\s*(ms|s(?:ec(?:ond)?s?)?))?/i,
  );
  if (phraseMatch && (phraseMatch[1] || phraseMatch[2] || phraseMatch[3])) {
    const hours = phraseMatch[1] ? Number.parseInt(phraseMatch[1], 10) : 0;
    const mins = phraseMatch[2] ? Number.parseInt(phraseMatch[2], 10) : 0;
    const rawSec = phraseMatch[3] ? Number.parseFloat(phraseMatch[3]) : 0;
    const unit = (phraseMatch[4] || "s").toLowerCase();
    const secMs = unit === "ms" ? rawSec : rawSec * 1_000;
    const totalMs = hours * 3_600_000 + mins * 60_000 + secMs;
    if (Number.isFinite(totalMs) && totalMs > 0) {
      return Math.round(totalMs);
    }
  }

  return null;
}

/** Returns a bounded, terminal-safe reason string for a retry status row. */
export function formatRetryReason(input: unknown): string {
  const outer = input && typeof input === "object" ? input as Record<string, unknown> : undefined;
  const nested = readObjectFields(outer && "error" in outer ? outer.error : input);
  const rawMessage =
    (typeof outer?.message === "string" && outer.message) ||
    nested.message ||
    (typeof input === "string" ? input : "");
  let reason = rawMessage
    .replace(/\x1b\](?:[^\x07]|\x1b(?!\\))*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, "https://[redacted]@")
    .replace(/\b(authorization|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token)\s*[:=]\s*(?:bearer\s+)?[^\s,;]+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  const status = nested.code && /^(?:4|5)\d{2}$/.test(nested.code) ? nested.code : undefined;
  if (!reason) reason = status ? `HTTP ${status}` : nested.code || "Transient provider error";
  else if (status && !new RegExp(`\\b${status}\\b`).test(reason)) reason = `HTTP ${status}: ${reason}`;
  const chars = Array.from(reason);
  return chars.length > 72 ? `${chars.slice(0, 71).join("")}…` : reason;
}

/**
 * Computes exponential backoff delay for a 0-indexed retry attempt, applying
 * optional ±10% jitter (injectable `rng` for deterministic tests) and capping
 * strictly at `policy.maxDelayMs` (default 20m / 1,200,000 ms).
 *
 * When `retryAfterMs` is provided, honors `max(expDelay, retryAfterMs)` clamped
 * to `policy.maxDelayMs`.
 */
export function computeRetryDelayMs(
  attempt: number,
  policy: Pick<RetryPolicy, "baseDelayMs" | "maxDelayMs">,
  opts?: { retryAfterMs?: number | null; jitter?: boolean; rng?: () => number },
): number {
  const safeAttempt = Math.max(0, Math.min(30, Math.floor(attempt)));
  const maxDelay = Math.max(1_000, policy.maxDelayMs);
  const baseDelay = Math.min(Math.max(100, policy.baseDelayMs), maxDelay);

  const expDelay = Math.min(baseDelay * 2 ** safeAttempt, maxDelay);
  let target = expDelay;

  if (opts?.jitter !== false) {
    const rand = opts?.rng ? opts.rng() : Math.random();
    // ±10% symmetric jitter so concurrent shells don't thundering-herd
    const factor = 0.9 + Math.max(0, Math.min(1, rand)) * 0.2;
    target = Math.round(target * factor);
  }

  if (typeof opts?.retryAfterMs === "number" && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0) {
    target = Math.max(target, Math.round(opts.retryAfterMs));
  }

  return Math.max(100, Math.min(target, maxDelay));
}

export function formatRetryDuration(ms: number): string {
  const totalSec = Math.max(1, Math.ceil(ms / 1_000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

/**
 * Sleeps for `delayMs` while listening to an optional `AbortSignal`, optionally
 * calling `onTick(remainingMs)` every second for live countdown feedback.
 * Resolves to `true` if the full delay elapsed, `false` if aborted.
 */
export async function sleepWithCountdown(
  delayMs: number,
  opts?: {
    signal?: AbortSignal;
    tickIntervalMs?: number;
    onTick?: (remainingMs: number) => void;
  },
): Promise<boolean> {
  if (opts?.signal?.aborted) return false;
  const clamped = Math.max(0, Math.round(delayMs));
  if (clamped === 0) return true;

  const deadline = Date.now() + clamped;
  const tickMs = Math.max(50, opts?.tickIntervalMs ?? 1_000);

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let tickTimer: ReturnType<typeof setInterval> | undefined;
    let doneTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (tickTimer !== undefined) clearInterval(tickTimer);
      if (doneTimer !== undefined) clearTimeout(doneTimer);
      opts?.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(completed);
    };

    const onAbort = () => finish(false);
    opts?.signal?.addEventListener("abort", onAbort, { once: true });

    opts?.onTick?.(clamped);

    if (opts?.onTick && clamped > tickMs) {
      tickTimer = setInterval(() => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          finish(true);
          return;
        }
        opts.onTick?.(remaining);
      }, tickMs);
    }

    doneTimer = setTimeout(() => finish(true), clamped);
  });
}
