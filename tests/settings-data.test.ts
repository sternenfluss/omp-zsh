import type { SettingEntry } from "../src/settings-data.ts";
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatSettingValue,
  isSecretSettingKey,
  SETTINGS_TABS,
} from "../src/settings-data.ts";

const modulePath = join(import.meta.dir, "../src/settings-data.ts");
const base = {
  "ui.text": { value: "JSON value (not|choices)\nsecond line", type: "string", description: "Text\u001b[31m\nsetting" },
  "ui.count": { value: 5, type: "number", description: "Count" },
  "mode.enabled": { value: false, type: "boolean", description: "Enabled" },
  "mode.style": { value: "auto", type: "enum", description: "Style" },
  "auth.broker.token": { type: "string", description: "Broker credential" },
  "live.apiKey": { value: "raw-effective-secret", type: "string", description: "Live credential" },
  "images.urls.credentials": { value: { password: "nested-secret" }, type: "record", description: "Credentials" },
  "future.setting": { value: "future", type: "string", description: "Future category" },
  "missing.metadata": { value: "unknown", type: "string", description: "Unlisted setting" },
  "tools.approvalMode": { value: "yolo", type: "enum", description: "Approval policy" },
  "defaultThinkingLevel": { value: "high", type: "enum", description: "Thinking" },
  modelRoles: { value: { default: "provider/model" }, type: "record", description: "Models" },
};
const human = `Settings:
[appearance]
  ui.text = Human text (fake|enum)
second line (string)
  ui.count = 999 (number)
[interaction]
  mode.enabled = true (boolean)
  mode.style = off (auto|on|off)
  tools.approvalMode = yolo (always-ask|yolo)
[internal]
  auth.broker.token = (not set) (string)
  live.apiKey = human-secret (string)
  images.urls.credentials = ******** (record)
  modelRoles = {} (record)
[model]
  defaultThinkingLevel = high (low|medium|high)
[future-category]
  future.setting = ignored (string)
`;

// The fake executable implements the real argv/JSON contract and persists only
// its temporary global map. Each scenario uses its own process and environment.
const fakeOmp = `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = process.env.SETTINGS_FIXTURE;
const file = join(root, "fixture.json");
const config = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
appendFileSync(join(root, "calls.jsonl"), JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
const [, action, key, input] = args;
const scopeIndex = args.indexOf("--scope");
const scope = scopeIndex < 0 ? "effective" : args[scopeIndex + 1];
function fail(message) { console.error(message); process.exit(2); }
if (config.fail && config.fail.action === action && (!config.fail.scope || config.fail.scope === scope)) fail(config.fail.message);
if (config.malformed === action || config.malformed === scope) { console.log("not-json SECRET"); process.exit(0); }
if (action === "path") { console.log(join(root, "config dir")); process.exit(0); }
if (action === "get") fail("get must never be used for display");
if (action === "list") {
  if (!args.includes("--json")) console.log(config.human);
  else if (scope !== "effective") console.log(JSON.stringify(config[scope]));
  else console.log(JSON.stringify({ ...config.base, ...config.global, ...config.project, ...config.environment }));
  process.exit(0);
}
if (!config.base[key]) fail("Unknown setting: " + key);
if (action === "set") {
  const type = config.base[key].type;
  let value = input;
  if (["number", "boolean", "array", "record"].includes(type)) {
    try { value = JSON.parse(input); } catch { fail("Invalid " + type + " value: " + input); }
  }
  if (type === "string") value = input.startsWith('"') ? JSON.parse(input) : input.trim();
  if (type === "number" && (!Number.isInteger(value) || value < 0)) fail("Expected nonnegative integer");
  if (type === "boolean" && typeof value !== "boolean") fail("Expected boolean");
  if (type === "enum" && !["auto", "on", "off", "yolo", "always-ask", "low", "medium", "high"].includes(value)) fail("Invalid enum: " + input);
  config.global[key] = { ...config.base[key], value };
  writeFileSync(file, JSON.stringify(config));
  console.log(JSON.stringify({ key, value, overriddenBy: config.project[key] ? "project" : undefined, fallbackEnv: config.environment[key] ? "FIXTURE_OVERRIDE" : undefined }));
} else if (action === "reset") {
  delete config.global[key];
  writeFileSync(file, JSON.stringify(config));
  console.log(JSON.stringify({ key, fallbackEnv: config.environment[key] ? "FIXTURE_OVERRIDE" : undefined }));
} else fail("Unsupported action");
`;

interface FixtureOptions {
  global?: Record<string, unknown>;
  project?: Record<string, unknown>;
  environment?: Record<string, unknown>;
  fail?: { action: string; scope?: string; message: string };
  malformed?: string;
  human?: string;
  env?: Record<string, string>;
  configFiles?: string[];
}

async function scenario(code: string, options: FixtureOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "omp-settings-"));
  try {
    const cwd = join(root, "project");
    mkdirSync(cwd);
    mkdirSync(join(root, "config dir"));
    for (const name of options.configFiles ?? []) writeFileSync(join(root, "config dir", name), "# fixture\n");
    writeFileSync(join(root, "fixture.json"), JSON.stringify({ base, human, global: {}, project: {}, environment: {}, ...options }));
    writeFileSync(join(root, "omp"), fakeOmp);
    chmodSync(join(root, "omp"), 0o755);
    const runner = join(root, "runner.ts");
    writeFileSync(runner, `import * as settings from ${JSON.stringify(modulePath)};
import { spawnSync } from "node:child_process";
const cwd = ${JSON.stringify(cwd)};
try { console.log(JSON.stringify({ result: await (async () => { ${code} })() })); }
catch (error) { console.log(JSON.stringify({ error: String(error) })); }
`);
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith("OMP_ZSH_")) delete env[key];
    const child = Bun.spawn([process.execPath, runner], {
      cwd,
      env: { ...env, ...options.env, PATH: `${root}:${process.env.PATH}`, SETTINGS_FIXTURE: root },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    let calls: Array<{ args: string[]; cwd: string }> = [];
    try { calls = readFileSync(join(root, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return { ...JSON.parse(stdout), calls, stored: JSON.parse(readFileSync(join(root, "fixture.json"), "utf8")), cwd };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("native settings data", () => {
  test("uses JSON values and types, human categories and enums, and native declaration order", async () => {
    const { result, calls, cwd } = await scenario("return await settings.loadSettings(cwd);");
    expect(result.filter((entry: SettingEntry) => !entry.shell).map((entry: SettingEntry) => entry.key)).toEqual(Object.keys(base));
    expect(result.find((entry: SettingEntry) => entry.key === "ui.text")).toEqual({
      key: "ui.text", tab: "appearance", type: "string",
      description: "Text\\u001b[31m\\nsetting", value: base["ui.text"].value,
    });
    expect(result.find((entry: SettingEntry) => entry.key === "mode.style").choices).toEqual(["auto", "on", "off"]);
    expect(result.find((entry: SettingEntry) => entry.key === "future.setting").tab).toBe("internal");
    expect(result.find((entry: SettingEntry) => entry.key === "missing.metadata").tab).toBe("internal");
    expect(calls.map((call: { args: string[]; cwd: string }) => call.args.join(" ")).sort()).toEqual([
      "config list", "config list --json", "config list --scope global --json", "config list --scope project --json",
    ]);
    expect(calls.every((call: { args: string[]; cwd: string }) => call.cwd === cwd)).toBe(true);
    expect(SETTINGS_TABS).toEqual(["appearance", "model", "interaction", "context", "memory", "files", "shell", "tools", "tasks", "providers", "internal", "omp-zsh"]);
  });

  test("keeps written layers separate from effective environment values and masks each secret layer", async () => {
    const { result } = await scenario("return await settings.loadSettings(cwd);", {
      global: {
        "ui.count": { ...base["ui.count"], value: 2 },
        "live.apiKey": { ...base["live.apiKey"], value: "global-secret" },
      },
      project: {
        "ui.count": { ...base["ui.count"], value: 3 },
        "live.apiKey": { ...base["live.apiKey"], value: "project-secret", redacted: true },
        "auth.broker.token": { ...base["auth.broker.token"], redacted: true },
      },
      environment: { "ui.count": { ...base["ui.count"], value: 9 } },
    });
    expect(result.find((entry: SettingEntry) => entry.key === "ui.count")).toMatchObject({ value: 9, global: { value: 2 }, project: { value: 3 } });
    expect(result.find((entry: SettingEntry) => entry.key === "live.apiKey")).toMatchObject({ redacted: true, global: { redacted: true }, project: { redacted: true } });
    expect(result.find((entry: SettingEntry) => entry.key === "auth.broker.token")).toMatchObject({ redacted: true, project: { redacted: true } });
    expect(JSON.stringify(result)).not.toMatch(/global-secret|project-secret|raw-effective-secret|nested-secret|human-secret/);
    expect(result.filter((entry: SettingEntry) => !entry.shell).every((entry: SettingEntry) => !("defaultValue" in entry))).toBe(true);
  });

  test("leaves unset credentials unconfigured while recognizing them as sensitive", async () => {
    const { result } = await scenario("return (await settings.loadSettings(cwd)).find(e => e.key === 'auth.broker.token');");
    expect(result.redacted).toBeUndefined();
    expect(result.value).toBeUndefined();
    for (const key of ["auth.broker.token", "live.apiKey", "mnemopi.embeddingApiKey", "mnemopi.llmApiKey", "hindsight.apiToken", "dev.autoqaPush.token", "searxng.token", "searxng.basicPassword", "images.urls.credentials"]) {
      expect(isSecretSettingKey(key)).toBe(true);
    }
    expect(isSecretSettingKey("ui.count")).toBe(false);
  });

  test("native CRUD preserves project overrides and sends multiline strings as one argv value", async () => {
    const text = "  first ' quote\nsecond $(not executed) \\ third  ";
    const { result, stored } = await scenario(`
      const entries = await settings.loadSettings(cwd);
      const entry = entries.find(e => e.key === 'ui.text');
      const saved = await settings.changeSetting(entry, ${JSON.stringify(text)}, cwd);
      const written = (await settings.loadSettings(cwd)).find(e => e.key === entry.key);
      const reset = await settings.changeSetting(entry, null, cwd);
      const restored = (await settings.loadSettings(cwd)).find(e => e.key === entry.key);
      return { saved, written, reset, restored };
    `, { project: { "ui.text": { ...base["ui.text"], value: "project text" } } });
    expect(result.written.value).toBe("project text");
    expect(result.written.global.value).toBe(text);
    expect(result.saved).toContain("overrides");
    expect(result.restored.global).toBeUndefined();
    expect(result.restored.project.value).toBe("project text");
    expect(stored.global).toEqual({});
  });

  test("surfaces native validation errors without persisting invalid values", async () => {
    const { error, stored } = await scenario(`
      const entry = (await settings.loadSettings(cwd)).find(e => e.key === 'ui.count');
      await settings.changeSetting(entry, '-1', cwd);
    `);
    expect(error).toContain("Expected nonnegative integer");
    expect(stored.global).toEqual({});
  });

  test("does not disclose unset secrets in set errors or returned values", async () => {
    const failed = await scenario(`
      const entry = (await settings.loadSettings(cwd)).find(e => e.key === 'auth.broker.token');
      await settings.changeSetting(entry, 'new-secret', cwd);
    `, { fail: { action: "set", message: "invalid secret new-secret" } });
    expect(failed.error).toContain("Sensitive value omitted");
    expect(failed.error).not.toContain("new-secret");
    const saved = await scenario(`
      const entry = (await settings.loadSettings(cwd)).find(e => e.key === 'auth.broker.token');
      return await settings.changeSetting(entry, 'new-secret', cwd);
    `);
    expect(saved.result).toContain("saved");
    expect(saved.result).not.toContain("new-secret");
  });

  test("reports failed layers, invalid JSON, and absent human metadata explicitly", async () => {
    const failed = await scenario("return await settings.loadSettings(cwd);", { fail: { action: "list", scope: "project", message: "project config unreadable" } });
    expect(failed.error).toContain("project config unreadable");
    const malformed = await scenario("return await settings.loadSettings(cwd);", { malformed: "global" });
    expect(malformed.error).toContain("invalid JSON");
    expect(malformed.error).not.toContain("SECRET");
    const noMetadata = await scenario("return await settings.loadSettings(cwd);", { human: "unsupported output" });
    expect(noMetadata.error).toContain("no readable category metadata");
  });

  test("sets native booleans and records and reports environment fallbacks", async () => {
    const { result, stored } = await scenario(`
      const entries = await settings.loadSettings(cwd);
      const enabled = entries.find(e => e.key === 'mode.enabled');
      const model = entries.find(e => e.key === 'modelRoles');
      const message = await settings.changeSetting(enabled, 'true', cwd);
      await settings.changeSetting(model, '{"default":"other/model"}', cwd);
      return { message, entries: await settings.loadSettings(cwd) };
    `, { environment: { "mode.enabled": { ...base["mode.enabled"], value: false } } });
    expect(stored.global["mode.enabled"].value).toBe(true);
    expect(stored.global.modelRoles.value).toEqual({ default: "other/model" });
    expect(result.message).toContain("environment fallback");
    expect(result.entries.find((entry: SettingEntry) => entry.key === "mode.enabled").value).toBe(false);
  });

  test("reports reset and malformed mutation failures without changing written layers", async () => {
    const failed = await scenario(`
      const entry = (await settings.loadSettings(cwd)).find(e => e.key === 'ui.count');
      return await settings.changeSetting(entry, null, cwd);
    `, {
      global: { "ui.count": { ...base["ui.count"], value: 2 } },
      fail: { action: "reset", message: "global config is read-only" },
    });
    expect(failed.error).toContain("global config is read-only");
    expect(failed.stored.global["ui.count"].value).toBe(2);
    const malformed = await scenario(`
      const entry = (await settings.loadSettings(cwd)).find(e => e.key === 'ui.count');
      return await settings.changeSetting(entry, '6', cwd);
    `, { malformed: "set" });
    expect(malformed.error).toContain("invalid JSON");
    expect(malformed.error).not.toContain("SECRET");
  });

  test("resolves config directory with existing yaml and yml precedence", async () => {
    for (const [configFiles, expected] of [
      [[], "config.yml"], [["config.yaml"], "config.yaml"], [["config.yml", "config.yaml"], "config.yml"],
    ] as Array<[string[], string]>) {
      const { result, calls } = await scenario("return await settings.resolveSettingsConfigPath();", { configFiles });
      expect(result.endsWith(`/config dir/${expected}`)).toBe(true);
      expect(calls.map((call: { args: string[]; cwd: string }) => call.args)).toEqual([["config", "path"]]);
    }
  });
});

describe("shell preferences", () => {
  test("lists only the supported preferences with current environment and declared defaults", async () => {
    const { result } = await scenario("return (await settings.loadSettings(cwd)).filter(e => e.shell);", {
      env: { OMP_ZSH_SHOW_THINKING: "1", OMP_ZSH_TERM_MAX_COMMANDS: "8", OMP_ZSH_PROMPT_BADGE: "custom" },
    });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_MAGIC_KEYWORDS").choices).toEqual(["native", "smart", "explicit"]);
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_MAGIC_HIGHLIGHT").choices).toEqual(["shimmer", "gradient", "static", "off"]);
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_STATUS_SHIMMER")).toMatchObject({ value: "shimmer", choices: ["shimmer", "off"] });
    expect(result.every((entry: SettingEntry) => entry.tab === "omp-zsh" && entry.key.startsWith("OMP_ZSH_"))).toBe(true);
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_SHOW_THINKING")).toMatchObject({ value: true, defaultValue: false });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_TERM_MAX_COMMANDS")).toMatchObject({ value: 8, defaultValue: 5 });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_PROMPT_BADGE")).toMatchObject({ value: "custom", defaultValue: "π" });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_PROMPT_TODO_GOAL").value).toBe(true);
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_OSC133").choices).toEqual(["auto", "on", "off"]);
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_DAEMON")).toMatchObject({ value: false, defaultValue: false });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_EXEC_MODE")).toMatchObject({ value: "hybrid", choices: ["hybrid", "split", "inline"] });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_TMUX_TODO")).toMatchObject({ value: "auto", choices: ["auto", "always", "off"] });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_TMUX_TODO_AUTOCLOSE")).toMatchObject({ value: "done", choices: ["done", "idle", "never"] });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_HUD_POSITION")).toMatchObject({ value: "auto", choices: ["auto", "right", "bottom"] });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_SCROLLBACK")).toMatchObject({ value: true, defaultValue: true });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_SCROLLBACK_MAX_LINES")).toMatchObject({ value: 120, defaultValue: 120 });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_SCROLLBACK_MAX_BYTES")).toMatchObject({ value: 16384, defaultValue: 16384 });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_INTENT_GATE")).toMatchObject({ value: false, defaultValue: false });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_VERIFY_GATE")).toMatchObject({ value: false, defaultValue: false });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_NOTIFY")).toMatchObject({ value: false, defaultValue: false });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_WRITE_GUARD")).toMatchObject({ value: false, defaultValue: false });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_RULES_INJECTOR")).toMatchObject({ value: false, defaultValue: false });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_AUTO_RETRY")).toMatchObject({ value: true, defaultValue: true });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_RETRY_BASE_WAIT")).toMatchObject({ value: 2, defaultValue: 2 });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_RETRY_MAX_WAIT")).toMatchObject({ value: 1200, defaultValue: 1200 });
    expect(result.find((entry: SettingEntry) => entry.key === "OMP_ZSH_RETRY_MAX_ATTEMPTS")).toMatchObject({ value: 12, defaultValue: 12 });
  });

  test("normalizes booleans and integers, validates limits, and resets by unsetting", async () => {
    const { result, calls } = await scenario(`
      const entries = await settings.loadSettings(cwd);
      const get = name => entries.find(e => e.key === 'OMP_ZSH_' + name);
      const errors = [];
      for (const [name, value] of [['SHOW_THINKING','yes'], ['TERM_BUFFER_SIZE','0'], ['TERM_MAX_COMMANDS','-1'], ['TERM_TTL_SECONDS','1.5'], ['TERM_MAX_COMMANDS','9007199254740992'], ['OSC133','sometimes'], ['TEST_CMD','bad\\0value'], ['SCROLLBACK_MAX_LINES','501'], ['SCROLLBACK_MAX_BYTES','131073'], ['SCROLLBACK_BACKEND','unknown']]) {
        try { await settings.changeSetting(get(name), value, cwd); } catch (error) { errors.push(String(error)); }
      }
      await settings.changeSetting(get('SHOW_THINKING'), 'TRUE', cwd);
      await settings.changeSetting(get('TERM_BUFFER_SIZE'), '002', cwd);
      await settings.changeSetting(get('TERM_MAX_COMMANDS'), '0', cwd);
      await settings.changeSetting(get('TERM_TTL_SECONDS'), '0', cwd);
      await settings.changeSetting(get('PROMPT_TODO_GOAL'), 'false', cwd);
      await settings.changeSetting(get('SHOW_THINKING'), null, cwd);
      const refreshed = await settings.loadSettings(cwd);
      return { errors, state: settings.shellState(), thinking: process.env.OMP_ZSH_SHOW_THINKING, buffer: process.env.OMP_ZSH_TERM_BUFFER_SIZE, value: refreshed.find(e => e.key === 'OMP_ZSH_SHOW_THINKING').value };
    `);
    expect(result.errors).toHaveLength(10);
    expect(result.thinking).toBeUndefined();
    expect(result.buffer).toBe("2");
    expect(result.value).toBe(false);
    expect(result.state).toBe("unset OMP_ZSH_SHOW_THINKING\nexport OMP_ZSH_TERM_BUFFER_SIZE='2'\nexport OMP_ZSH_TERM_MAX_COMMANDS='0'\nexport OMP_ZSH_TERM_TTL_SECONDS='0'\nexport OMP_ZSH_PROMPT_TODO_GOAL='0'\n");
    expect(calls.every((call: { args: string[]; cwd: string }) => call.args[1] === "list")).toBe(true);
  });

  test("exports only changed values with shell-safe quotes and multiline round trips", async () => {
    const text = "echo 'quoted' \"double\" $HOME $(printf unsafe) `printf unsafe` \\ path\nsecond line";
    const { result } = await scenario(`
      const initial = settings.shellState();
      const entry = (await settings.loadSettings(cwd)).find(e => e.key === 'OMP_ZSH_TEST_CMD');
      await settings.changeSetting(entry, ${JSON.stringify(text)}, cwd);
      const state = settings.shellState();
      const check = spawnSync('/bin/sh', ['-c', state + '\\nprintf %s "$OMP_ZSH_TEST_CMD"'], { encoding: 'utf8' });
      return { initial, state, stdout: check.stdout, stderr: check.stderr, status: check.status };
    `);
    expect(result.initial).toBe("");
    expect(result.state.startsWith("export OMP_ZSH_TEST_CMD='")).toBe(true);
    expect(result.state).toContain("'\\''");
    expect(result.stdout).toBe(text);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});

test("formatSettingValue masks before rendering and neutralizes terminal controls", () => {
  expect(formatSettingValue("secret\u001b[31m", true)).toBe("[redacted]");
  expect(formatSettingValue("a\nb\r\t\u001b]0;title\u0007\u009b\u202e")).toBe("a\\nb\\r\\t\\u001b]0;title\\u0007\\u009b\\u202e");
  expect(formatSettingValue(undefined)).toBe("(not set)");
  expect(formatSettingValue({ line: "a\nb" })).toBe('{"line":"a\\nb"}');
  expect(formatSettingValue(false)).toBe("false");
});
