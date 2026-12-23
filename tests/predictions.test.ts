import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Predictions, intentEndpoint, safeSuggestion } from "../src/next/predictions.ts";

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

test("a late post-turn completion cannot become another session's suggestion", async () => {
  const deferred = Promise.withResolvers<Record<string, unknown>>();
  const cache = new Predictions({}, () => deferred.promise);
  cache.afterTurn("/project", "Explain the parser", "Parser answer");
  const pending = cache.predict({ ...context, kind: "next" });
  cache.cancel();
  deferred.resolve({ success: true, data: { suggestion: "Explain the next stage" } });
  expect(await pending).toBe("");
  expect(await cache.predict({ ...context, kind: "next" })).toBe("");
});

test("no credentials, shell directives, mixed lines or invisible control sequences in predictions", async () => {
  for (const value of ["/plan on", "line\nnew", "abc\u202e", "paste @file", "optional $(bad)", "authorization secret", "x\x1b[2J"]) {
    expect(safeSuggestion(value)).toBe("");
  }
  let sent = 0;
  const cache = new Predictions({}, async () => {
    sent++;
    return { success: true, data: { suffix: "in\r" } };
  });
  expect(await cache.predict({ ...context, kind: "word", text: "show password here" })).toBe("");
  cache.afterTurn("/project", "api-key: test", "details");
  expect(sent).toBe(0);
  expect(await cache.predict({ ...context, kind: "word", text: "expla" })).toBe("");
  expect(sent).toBe(1);
});
