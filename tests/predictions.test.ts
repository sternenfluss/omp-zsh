import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Predictions, intentEndpoint, predictWord, safeSuggestion, type PredictionCommand } from "../src/next/predictions.ts";

const context = { type: "predict" as const, reqId: "test", cwd: "/project", text: "" };

test("local intent requires an exact loopback chat model and cannot fall back to a remote provider", () => {
  const agent = mkdtempSync(join(tmpdir(), "omp-intent-"));
  try {
    const env = { PI_CODING_AGENT_DIR: agent, OMP_ZSH_INTENT_MODEL: "probe/tiny" };
    const set = (baseUrl: string) => writeFileSync(join(agent, "models.yml"), JSON.stringify({
      providers: { probe: { baseUrl, api: "openai-completions", models: [{ id: "tiny" }] } },
    }));
    for (const url of ["https://localhost.example/v1", "http://127.0.0.1@remote.test", "http://remote.test@127.0.0.1", "file:///tmp"]) {
      set(url);
      expect(intentEndpoint(env)).toBeUndefined();
    }
    set("http://127.0.0.1:9999/v1/");
    expect(intentEndpoint(env)?.url.href).toBe("http://127.0.0.1:9999/v1/chat/completions");
    expect(intentEndpoint({ ...env, OMP_ZSH_INTENT_MODEL: "probe/tin" })).toBeUndefined();
  } finally { rmSync(agent, { recursive: true }); }
});

function composer() {
  const sent: PredictionCommand[] = [];
  const cache = new Predictions({}, async () => { throw new Error("Unexpected RPC"); }, msg => sent.push(msg), () => {});
  cache.receive({ type: "composer_settings", timeoutMs: 15_000 });
  return { cache, sent };
}

test("late post-turn completions cannot reappear after cancellation or replace another turn", async () => {
  const { cache } = composer();
  cache.afterTurn("old", "first", "Explain the parser", "Parser answer");
  const stale = cache.choices();
  cache.afterTurn("new", "second", "Review the change", "Review ready");
  cache.receive({ type: "composer_choices", id: "old", choices: ["Explain the next stage"] });
  cache.receive({ type: "composer_choices", id: "new", choices: ["Test the change"] });
  expect(await stale).toEqual([]);
  expect(await cache.choices()).toEqual(["Test the change"]);
  cache.cancel();
  expect(await cache.choices()).toEqual([]);
});

test("one settled turn serves multiple drafts; disabling predictions drops both pending and cached offers", async () => {
  const { cache, sent } = composer();
  cache.afterTurn("a", "one", "Explain", "Answer");
  expect(cache.pending).toBe(true);
  const first = cache.choices();
  cache.receive({ type: "composer_choices", id: "a", choices: ["Check the change", "Show the diff", "NO_PREDICTION", "/plan on"] });
  expect(await first).toEqual(["Check the change", "Show the diff"]);
  expect(cache.pending).toBe(false);
  expect(await cache.choices()).toEqual(await first);
  cache.receive({ type: "composer_settings", timeoutMs: 0 });
  expect(await cache.choices()).toEqual([]);
  cache.afterTurn("b", "one", "Another request", "Answer");
  expect(cache.pending).toBe(false);
  expect(sent.map(m => m.type)).toEqual(["composer_predict"]);
  cache.receive({ type: "composer_settings", timeoutMs: 15_000 });
  cache.afterTurn("c", "one", "New request", "Answer");
  const pending = cache.choices();
  cache.receive({ type: "composer_settings", timeoutMs: 0 });
  cache.receive({ type: "composer_choices", id: "c", choices: ["Leaked suggestion"] });
  expect(await pending).toEqual([]);
  expect(cache.pending).toBe(false);
  expect(await cache.choices()).toEqual([]);
  expect(sent.at(-1)?.type).toBe("composer_cancel");
});

test("an old completion cannot clear the new turn's indicator, but native abstention does", async () => {
  const { cache } = composer();
  cache.afterTurn("first", "one", "Explain", "Answer");
  cache.afterTurn("second", "one", "Continue", "Another answer");
  cache.receive({ type: "composer_choices", id: "first", choices: ["Old hint"] });
  expect(cache.pending).toBe(true);
  cache.receive({ type: "composer_choices", id: "second", choices: [] });
  expect(cache.pending).toBe(false);
  expect(await cache.choices()).toEqual([]);
});

test("sessionless words and feedback use the native cursor without sending sensitive drafts", async () => {
  const calls: Record<string, unknown>[] = [];
  const rpc = async (frame: Record<string, unknown>) => {
    calls.push(frame);
    return { success: true, data: { suffix: "in" } };
  };
  const text = "𝄞 expla";
  const feedback = { suggestion: "in", accepted: true };
  expect(await predictWord(rpc, "password expla")).toBe("");
  expect(await predictWord(rpc, "line\nexpla", feedback)).toBe("");
  expect(await predictWord(rpc, text)).toBe("in");
  expect(await predictWord(rpc, text, feedback)).toBe("");
  expect(calls).toEqual([
    { type: "predict_word", text, cursor: 8 },
    { type: "predict_word_feedback", text, cursor: 8, ...feedback },
  ]);
});

test("no credentials, shell directives, mixed lines or invisible control sequences in predictions", async () => {
  for (const value of ["NO_PREDICTION", "Reply NO_PREDICTION.", "/plan on", "line\nnew", "abc\u202e", "paste @file", "optional $(bad)", "authorization secret", "x\x1b[2J"]) {
    expect(safeSuggestion(value)).toBe("");
  }
  let sent = 0;
  const cache = new Predictions({}, async () => {
    sent++;
    return { success: true, data: { suffix: "in\r" } };
  }, () => { sent++; }, () => {});
  cache.receive({ type: "composer_settings", timeoutMs: 15_000 });
  expect(await cache.predict({ ...context, kind: "word", text: "show password here" })).toBe("");
  cache.afterTurn("a", "one", "api-key: test", "details");
  cache.afterTurn("b", "one", "Explain", "a secret here");
  expect(sent).toBe(0);
  expect(await cache.predict({ ...context, kind: "word", text: "expla" })).toBe("");
  expect(sent).toBe(1);
});
