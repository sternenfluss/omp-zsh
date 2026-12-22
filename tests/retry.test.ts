import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_RETRY_MAX_MS,
  computeRetryDelayMs,
  formatRetryDuration,
  formatRetryReason,
  isRetryableError,
  parseRetryAfterMs,
  resolveRetryPolicy,
  sleepWithCountdown,
} from "../src/retry.ts";
import {
  isFallbackEligible,
  parseNextRoutingConfig,
  resolveNextRoute,
} from "../src/next/routing.ts";
import { renderCustomCommand } from "../src/next/custom-commands.ts";
import { prepareTurn } from "../src/next/prepare-turn.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNNER_PATH = join(REPO_ROOT, "src", "runner.ts");

test("M3 routing honors JSONC profiles, explicit models, and transient-only fallback", () => {
  const configText = `{
    // comments are valid in next.jsonc
    "categories": { "deep-high": { "models": ["one/model:high", "two/model:high", "one/model:low",] } },
    "profiles": { "review": { "category": "deep-high" } },
  }`;
  const config = parseNextRoutingConfig(configText);
  const dir = mkdtempSync(join(tmpdir(), "omp-zsh-route-"));
  const env = { OMP_ZSH_NEXT_CONFIG: join(dir, "next.jsonc"), OMP_ZSH_PROFILE: "review", PI_CODING_AGENT_DIR: dir };
  try {
    writeFileSync(env.OMP_ZSH_NEXT_CONFIG, configText);
    expect(config.profiles.review?.category).toBe("deep-high");
    const route = resolveNextRoute({ env });
    expect(route?.model).toBe("one/model:high");
    expect(route?.fallbackModels).toEqual(["two/model:high"]);
    expect(prepareTurn("read", "", false, [], env).args).toEqual(["--model", "one/model:high", "--fallback-model", "two/model:high"]);
    // Even a pin to the primary model is not permission to fail over.
    expect(prepareTurn("read", "", false, ["--model", "one/model:high"], env).args).toEqual(["--model", "one/model:high"]);
    expect(prepareTurn("read", "", false, [], { ...env, OMP_ZSH_MODEL_OVERRIDE: "local/pinned" }).args).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  expect(isFallbackEligible({ message: "HTTP 429 Too Many Requests" })).toBe(true);
  expect(isFallbackEligible({ message: "503 Service Unavailable" })).toBe(true);
  expect(isFallbackEligible({ message: "401 Unauthorized" })).toBe(false);
  expect(isFallbackEligible({ error: { httpStatus: 429, retryable: true, message: "Busy" } })).toBe(true);
  expect(isFallbackEligible({ error: { httpStatus: 503, retryable: false } })).toBe(false);
  expect(isFallbackEligible({ error: { httpStatus: 401, message: "Retry after 500 seconds" } })).toBe(false);
  expect(isFallbackEligible({ message: "context_length_exceeded" })).toBe(false);
});

test("M3 custom commands match OMP substitutions and opt-in shell expansion", () => {
  expect(renderCustomCommand("Review $1 and $@[2:1]. All: $@.", ["auth", "retry", "tests"])).toBe("Review auth and retry. All: auth retry tests.");
  expect(renderCustomCommand("Summarize this", ["src/app.ts"])).toBe("Summarize this\n\nsrc/app.ts");
  expect(() => renderCustomCommand("Context: !`printf ready`", [])).toThrow("OMP_ZSH_COMMAND_SHELL");
  expect(renderCustomCommand("Context: !`printf ready` $1", ["!`printf data`"], true)).toBe("Context: ready !`printf data`");
  expect(renderCustomCommand("$1 -- $@[2:]", ["$2", "--format", "sh"])).toBe("$2 -- --format sh");
});

describe("retry classification and exponential backoff", () => {
  test("classifies transient provider, rate-limit, 5xx, and network errors as retryable", () => {
    expect(isRetryableError("HTTP 429 Too Many Requests")).toBe(true);
    expect(isRetryableError("rate limit exceeded, try again in 30s")).toBe(true);
    expect(isRetryableError("503 Service Unavailable")).toBe(true);
    expect(isRetryableError("529 overloaded_error: API overloaded")).toBe(true);
    expect(isRetryableError("502 Bad Gateway")).toBe(true);
    expect(isRetryableError("fetch failed: ECONNRESET")).toBe(true);
    expect(isRetryableError({ code: "ETIMEDOUT", message: "request timed out" })).toBe(true);
    expect(isRetryableError({ error: { message: "custom error", retryable: true } })).toBe(true);
  });

  test("rejects auth, bad request, missing model, context overflow, and abort errors", () => {
    expect(isRetryableError("401 Unauthorized: invalid API key")).toBe(false);
    expect(isRetryableError("403 Forbidden")).toBe(false);
    expect(isRetryableError("400 Bad Request: invalid parameter")).toBe(false);
    expect(isRetryableError("Model foo/bar not found")).toBe(false);
    expect(isRetryableError("context_length_exceeded: maximum context length")).toBe(false);
    expect(isRetryableError("Request aborted by user")).toBe(false);
    expect(isRetryableError({ message: "HTTP 429", exitCode: 130 })).toBe(false);
    expect(isRetryableError({ error: { message: "rate limit", retryable: false } })).toBe(false);
  });

  test("parses Retry-After headers and human duration phrases", () => {
    expect(parseRetryAfterMs("HTTP 429 (Retry-After: 45)")).toBe(45_000);
    expect(parseRetryAfterMs("Rate limit reached, try again in 2m 30s")).toBe(150_000);
    expect(parseRetryAfterMs("Please wait in 1h 5m")).toBe(3_900_000);
    expect(parseRetryAfterMs("retry_after=500ms")).toBe(500);
    expect(parseRetryAfterMs({ error: { retryAfterMs: 12_500 } })).toBe(12_500);
    expect(parseRetryAfterMs("Internal server error")).toBeNull();
  });

  test("caps exponential backoff and Retry-After strictly at 20 minutes (1200s)", () => {
    const policy = resolveRetryPolicy({});
    expect(policy.enabled).toBe(true);
    expect(policy.maxDelayMs).toBe(DEFAULT_RETRY_MAX_MS);
    expect(policy.maxDelayMs).toBe(1_200_000);

    // Without jitter, verify exponential doubling and strict 20m cap
    expect(computeRetryDelayMs(0, policy, { jitter: false })).toBe(2_000);
    expect(computeRetryDelayMs(1, policy, { jitter: false })).toBe(4_000);
    expect(computeRetryDelayMs(2, policy, { jitter: false })).toBe(8_000);
    expect(computeRetryDelayMs(9, policy, { jitter: false })).toBe(1_024_000);
    expect(computeRetryDelayMs(10, policy, { jitter: false })).toBe(1_200_000);
    expect(computeRetryDelayMs(25, policy, { jitter: false })).toBe(1_200_000);

    // Retry-After larger than exp delay is honored up to 20m cap
    expect(
      computeRetryDelayMs(0, policy, { retryAfterMs: 90_000, jitter: false }),
    ).toBe(90_000);
    expect(
      computeRetryDelayMs(0, policy, { retryAfterMs: 3_600_000, jitter: false }),
    ).toBe(1_200_000);

    // Jitter stays within ±10% and never exceeds maxDelayMs
    expect(computeRetryDelayMs(0, policy, { rng: () => 0 })).toBe(1_800);
    expect(computeRetryDelayMs(0, policy, { rng: () => 1 })).toBe(2_200);
    expect(computeRetryDelayMs(12, policy, { rng: () => 1 })).toBe(1_200_000);
  });

  test("formats retry failure reasons without terminal controls or credential values", () => {
    expect(formatRetryReason({ error: { httpStatus: 503, message: "Temporary provider overload" } })).toBe(
      "HTTP 503: Temporary provider overload",
    );
    expect(formatRetryReason({ error: { message: "\x1b[31mHTTP 429 Too Many Requests\x1b[0m" } })).toBe(
      "HTTP 429 Too Many Requests",
    );
    expect(formatRetryReason("authorization: Bearer secret-token")).toBe("authorization=[redacted]");
  });

  test("formats durations and supports immediate abort during countdown sleep", async () => {
    expect(formatRetryDuration(5_000)).toBe("5s");
    expect(formatRetryDuration(60_000)).toBe("1m");
    expect(formatRetryDuration(95_000)).toBe("1m 35s");
    expect(formatRetryDuration(1_200_000)).toBe("20m");

    const ac = new AbortController();
    const start = Date.now();
    setTimeout(() => ac.abort(), 30);
    const completed = await sleepWithCountdown(10_000, { signal: ac.signal, tickIntervalMs: 1_000 });
    expect(completed).toBe(false);
    expect(Date.now() - start).toBeLessThan(1_000);
  });

  test("runner.ts retries transient 429 errors and succeeds without duplicating user prompt", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "omp-retry-runner-"));
    try {
      const binDir = join(tmp, "bin");
      const logPath = join(tmp, "attempts.log");
      const fakeOmp = join(binDir, "omp");
      Bun.spawnSync(["mkdir", "-p", binDir]);

      writeFileSync(
        fakeOmp,
        `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = ${JSON.stringify(logPath)};
const prior = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean).length : 0;
const attempt = prior + 1;
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

emit({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "negotiate_protocol") {
    emit({ id: cmd.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
    return;
  }
  if (cmd.type === "prompt") {
    appendFileSync(logFile, JSON.stringify({ attempt, message: cmd.message, model: process.argv[process.argv.indexOf("--model") + 1] }) + "\\n");
    emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    if (attempt === 1) {
      emit({
        type: "prompt_result",
        id: cmd.id,
        agentInvoked: true,
        status: "error",
        error: { message: "HTTP 429 Too Many Requests (Retry-After: 1500ms)", retryable: true },
        sessionSettled: true,
      });
    } else {
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Recovered on attempt 2" } });
      emit({ type: "prompt_result", id: cmd.id, agentInvoked: true, status: "completed", sessionSettled: true });
    }
    return;
  }
  if (cmd.type === "get_state") {
    emit({ id: cmd.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-retry-1" } });
  }
});
`,
      );
      chmodSync(fakeOmp, 0o755);

      const res = Bun.spawnSync([process.execPath, RUNNER_PATH, "--no-session", "--model", "one/model", "--fallback-model", "two/model:persistent", "--", "hello"], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH || ""}`,
          OMP_ZSH_AUTO_RETRY: "1",
          OMP_ZSH_RETRY_BASE_WAIT: "1",
          OMP_ZSH_RETRY_MAX_WAIT: "2",
          OMP_ZSH_RETRY_MAX_ATTEMPTS: "3",
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(res.exitCode).toBe(0);
      expect(res.stdout.toString("utf8")).toContain("Recovered on attempt 2");
      expect(res.stderr.toString("utf8")).toContain("Retrying (1/3)");
      expect(res.stderr.toString("utf8")).toContain("in 2s");
      expect(res.stderr.toString("utf8")).toContain("HTTP 429 Too Many Requests");
      const attempts = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(attempts).toEqual([
        { attempt: 1, message: "hello", model: "one/model" },
        { attempt: 2, message: "hello", model: "two/model" },
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("runner.ts does NOT retry non-retryable 401 authentication errors", () => {
    const tmp = mkdtempSync(join(tmpdir(), "omp-retry-auth-"));
    try {
      const binDir = join(tmp, "bin");
      const logPath = join(tmp, "attempts.log");
      const fakeOmp = join(binDir, "omp");
      Bun.spawnSync(["mkdir", "-p", binDir]);

      writeFileSync(
        fakeOmp,
        `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = ${JSON.stringify(logPath)};
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

emit({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2] });
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "negotiate_protocol") {
    emit({ id: cmd.id, type: "response", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } });
    return;
  }
  if (cmd.type === "prompt") {
    appendFileSync(logFile, "attempt\\n");
    emit({ id: cmd.id, type: "response", command: "prompt", success: true, data: { agentInvoked: true } });
    emit({
      type: "prompt_result",
      id: cmd.id,
      agentInvoked: true,
      status: "error",
      error: { message: "401 Unauthorized: invalid API key", retryable: false },
      sessionSettled: true,
    });
    return;
  }
  if (cmd.type === "get_state") {
    emit({ id: cmd.id, type: "response", command: "get_state", success: true, data: {} });
  }
});
`,
      );
      chmodSync(fakeOmp, 0o755);

      const res = Bun.spawnSync([process.execPath, RUNNER_PATH, "--no-session", "--", "hello"], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH || ""}`,
          OMP_ZSH_AUTO_RETRY: "1",
          OMP_ZSH_RETRY_BASE_WAIT: "1",
          OMP_ZSH_RETRY_MAX_ATTEMPTS: "3",
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(res.exitCode).toBe(1);
      expect(readFileSync(logPath, "utf8").trim().split("\n")).toHaveLength(1);
      expect(res.stderr.toString("utf8")).toContain("401 Unauthorized");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
