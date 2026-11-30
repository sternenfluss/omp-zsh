import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSettingsArgs, parseSettingsPickOutput, renderSettingPreview, safeSetting } from "../src/settings.ts";
import type { SettingEntry } from "../src/settings-data.ts";

const CLI = fileURLToPath(new URL("../src/settings.ts", import.meta.url));
const THEME: SettingEntry = {
  key: "theme", tab: "appearance", type: "enum", description: "Choose a theme.",
  value: "dark", choices: ["dark", "light"], global: { value: "light" }, project: { value: "dark" },
};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omp-zsh-settings-test-"));
  const bin = join(dir, "bin");
  const config = join(dir, "config dir");
  mkdirSync(bin);
  mkdirSync(config);
  writeFileSync(join(config, "config.yaml"), "theme: dark\n");
  const native = join(bin, "omp");
  writeFileSync(native, `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + "\\n");
if (args[0] !== "config") process.exit(90);
const action = args[1];
if (action === process.env.FAKE_FAIL) {
  console.error("native failure includes PRIVATE_TOKEN " + args.join(" "));
  process.exit(2);
}
if (action === "path") { console.log(process.env.FAKE_CONFIG); process.exit(0); }
if (action === "get") { console.log("PRIVATE_TOKEN"); process.exit(91); }
if (action === "set" || action === "reset") {
  console.log(JSON.stringify({key: args[2], value: args[3], overriddenBy: "project"}));
  process.exit(0);
}
if (action !== "list") process.exit(92);
if (!args.includes("--json")) {
  console.log("[appearance]\\n  theme = SHOULD_NOT_READ_HUMAN_VALUE (dark|light)\\n  compact = true (boolean)\\n[providers]\\n  live.apiKey = PRIVATE_TOKEN (string)\\n[tools]\\n  custom = {} (record)");
  process.exit(0);
}
const scope = args.indexOf("--scope");
const theme = {value: "dark", type: "enum", description: "Choose a theme."};
const secret = {value: "PRIVATE_TOKEN", type: "string", description: "Live API credential."};
if (scope !== -1) {
  console.log(JSON.stringify({theme: {...theme, value: args[scope + 1] === "global" ? "light" : "dark"}, "live.apiKey": secret}));
} else {
  console.log(JSON.stringify({theme, compact: {value: true, type: "boolean", description: "Compact mode."}, "live.apiKey": secret, custom: {value: {a: "b"}, type: "record", description: "Custom values."}}));
}
`);
  chmodSync(native, 0o700);
  const env = { ...process.env, PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`, FAKE_LOG: join(dir, "native.log"), FAKE_CONFIG: config, FAKE_FAIL: "", OMP_ZSH_SHOW_THINKING: "0" };
  return { dir, bin, config, env, run: (args: string[], extraEnv: Record<string, string> = {}) => spawnSync(process.execPath, [CLI, ...args], { env: { ...env, ...extraEnv }, encoding: "utf8" }) };
}

describe("settings argument and preview helpers", () => {
  test("accepts wrapper separator, direct arguments, spaces, and literal value flags", () => {
    expect(parseSettingsArgs(["--state-file", "/tmp/shell state", "--", "set", "theme", "two", "words"]))
      .toEqual({ stateFile: "/tmp/shell state", args: ["set", "theme", "two", "words"] });
    expect(parseSettingsArgs(["set", "theme", "--state-file", "literal"]).args).toEqual(["set", "theme", "--state-file", "literal"]);
    expect(parseSettingsArgs(["--", "model"]).args).toEqual(["model"]);
    expect(parseSettingsArgs([]).args).toEqual([]);
    expect(() => parseSettingsArgs(["--state-file"])).toThrow("requires a path");
  });

  test("preserves empty Enter action and complete search query", () => {
    expect(parseSettingsPickOutput("two words  \n\ntheme\tdisplay\n"))
      .toEqual({ query: "two words  ", action: "", key: "theme" });
    expect(parseSettingsPickOutput("\nctrl-a\n")).toEqual({ query: "", action: "ctrl-a", key: undefined });
  });

  test("preview distinguishes explicit layers and never invents native defaults", () => {
    const preview = renderSettingPreview(THEME);
    expect(preview).toContain("Effective value: dark");
    expect(preview).toContain("Explicit global: light");
    expect(preview).toContain("Explicit project: dark");
    expect(preview).toContain("dark | light");
    expect(preview).toContain("GLOBAL");
    expect(preview).toContain("overrides");
    expect(preview.toLowerCase()).not.toContain("default:");
    expect(renderSettingPreview({ ...THEME, shell: true, defaultValue: "light" })).toContain("Shell default: light");
  });

  test("snapshot strips credentials from every layer even without native redacted flags", () => {
    for (const key of ["auth.broker.token", "live.apiKey", "mnemopi.embeddingApiKey", "mnemopi.llmApiKey", "hindsight.apiToken", "dev.autoqaPush.token", "searxng.token", "searxng.basicPassword", "images.urls.credentials"]) {
      const entry: SettingEntry = { key, tab: "providers", type: "string", description: "Credential", value: "PRIVATE_TOKEN", global: { value: "PRIVATE_GLOBAL" }, project: { value: "PRIVATE_PROJECT" }, defaultValue: "PRIVATE_DEFAULT", choices: ["PRIVATE_CHOICE"] };
      const safe = safeSetting(entry);
      expect(JSON.stringify(safe)).not.toContain("PRIVATE_");
      expect(safe.redacted).toBe(true);
      expect(renderSettingPreview(entry)).toContain("[redacted]");
      expect(renderSettingPreview(entry)).not.toContain("PRIVATE_");
      expect(renderSettingPreview({ ...entry, value: undefined, global: undefined, project: undefined })).toContain("config editor");
      expect(entry.value).toBe("PRIVATE_TOKEN");
    }
  });

  test("preview escapes terminal controls and handles explicit redaction on unknown keys", () => {
    const entry = { ...THEME, description: "unsafe\x1b[31m\nnext", value: "secret", redacted: true };
    const preview = renderSettingPreview(entry);
    expect(preview).not.toContain("\x1b");
    expect(preview).not.toContain("secret");
    expect(preview).toContain("[redacted]");
  });
});

describe("settings CLI with fake native omp", () => {
  test("non-TTY list and JSON use native JSON values without exposing secrets", () => {
    const f = fixture();
    try {
      const plain = f.run([]);
      expect(plain.status).toBe(0);
      expect(plain.stdout).toContain("theme\tdark");
      expect(plain.stdout).not.toContain("PRIVATE_TOKEN");
      expect(plain.stdout).not.toContain("SHOULD_NOT_READ_HUMAN_VALUE");
      const json = f.run(["list", "--json"]);
      expect(json.status).toBe(0);
      const entries: SettingEntry[] = JSON.parse(json.stdout);
      expect(entries.find((entry) => entry.key === "theme")?.choices).toEqual(["dark", "light"]);
      expect(json.stdout).not.toContain("PRIVATE_TOKEN");
      expect(entries.find((entry) => entry.key === "live.apiKey")?.redacted).toBe(true);
      const get = f.run(["get", "live.apiKey"]);
      expect(get.status).toBe(0);
      expect(get.stdout.trim()).toBe("[redacted]");
      const calls: string[][] = readFileSync(f.env.FAKE_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(calls.some((args) => args[1] === "get")).toBe(false);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  test("set preserves complete values, reset removes only global, and output never echoes credentials", () => {
    const f = fixture();
    try {
      expect(f.run(["set", "theme", "two", "words"]).status).toBe(0);
      expect(f.run(["set", "custom", '{"full value":["a b",2]}']).status).toBe(0);
      const secret = f.run(["set", "live.apiKey", "SUBMITTED_SECRET"]);
      expect(secret.status).toBe(0);
      expect(secret.stdout + secret.stderr).not.toContain("SUBMITTED_SECRET");
      expect(f.run(["reset", "theme"]).status).toBe(0);
      const failed = f.run(["set", "live.apiKey", "SUBMITTED_SECRET"], { FAKE_FAIL: "set" });
      expect(failed.status).toBe(1);
      expect(failed.stdout + failed.stderr).not.toMatch(/SUBMITTED_SECRET|PRIVATE_TOKEN/);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  test("path resolves an existing yaml file and shell changes return private quoted state", () => {
    const f = fixture();
    try {
      expect(f.run(["path"]).stdout.trim()).toBe(join(f.config, "config.yaml"));
      const state = join(f.dir, "state");
      const result = f.run(["--state-file", state, "--", "set", "OMP_ZSH_PROMPT_BADGE", "a'b $HOME"]);
      expect(result.status).toBe(0);
      expect(readFileSync(state, "utf8")).toContain("OMP_ZSH_PROMPT_BADGE=");
      expect(readFileSync(state, "utf8")).toContain("$HOME");
      expect(statSync(state).mode & 0o777).toBe(0o600);
      expect(f.run(["--state-file", state, "--", "reset", "OMP_ZSH_PROMPT_BADGE"]).status).toBe(0);
      expect(readFileSync(state, "utf8")).toContain("unset OMP_ZSH_PROMPT_BADGE");
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  test("preview reads only its snapshot without native subprocesses", () => {
    const f = fixture();
    try {
      const snapshot = join(f.dir, "snapshot.json");
      writeFileSync(snapshot, JSON.stringify([THEME, { ...THEME, key: "live.apiKey", value: "PRIVATE_TOKEN" }]));
      const result = f.run(["--preview", snapshot, "live.apiKey"], { FAKE_FAIL: "list" });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("[redacted]");
      expect(result.stdout).not.toContain("PRIVATE_TOKEN");
      expect(() => readFileSync(f.env.FAKE_LOG)).toThrow();
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  test("fzf execution errors are not treated as cancellation and still write shell state", () => {
    const f = fixture();
    try {
      const fzf = join(f.bin, "fzf");
      writeFileSync(fzf, `#!${process.execPath}\nprocess.exit(2);\n`);
      chmodSync(fzf, 0o700);
      const state = join(f.dir, "state");
      const runner = join(f.dir, "runner.ts");
      writeFileSync(runner, `import { settingsMain } from ${JSON.stringify(CLI)}; Object.defineProperty(process.stdout, "isTTY", {value:true}); process.exitCode = await settingsMain(${JSON.stringify(["--state-file", state])});`);
      const result = spawnSync(process.execPath, [runner], { env: f.env, encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("fzf failed (exit 2)");
      expect(readFileSync(state, "utf8")).toBe("");
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  test("picker retains query and errors, redacts private snapshots, and flushes shell state after native failure", () => {
    const f = fixture();
    try {
      const fzf = join(f.bin, "fzf");
      const fzfLog = join(f.dir, "fzf.log");
      writeFileSync(fzf, `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
const log = process.env.FAKE_FZF_LOG;
const n = existsSync(log) ? readFileSync(log, "utf8").trim().split("\\n").length : 0;
const args = process.argv.slice(2);
const preview = args.find(arg => arg.startsWith("--preview="));
const snapshot = preview.match(/--preview '([^']+)'/)[1];
appendFileSync(log, JSON.stringify({args, snapshot, fileMode: statSync(snapshot).mode & 511, dirMode: statSync(dirname(snapshot)).mode & 511, data: readFileSync(snapshot, "utf8")}) + "\\n");
if (n === 0) console.log("sticky query\\n\\nOMP_ZSH_SHOW_THINKING\\tselected");
else if (n === 1) console.log("sticky query\\nctrl-r\\ntheme\\tselected");
else process.exit(130);
`);
      chmodSync(fzf, 0o700);
      const state = join(f.dir, "state");
      const runner = join(f.dir, "runner.ts");
      writeFileSync(runner, `import { settingsMain } from ${JSON.stringify(CLI)}; Object.defineProperty(process.stdout, "isTTY", {value:true}); process.exitCode = await settingsMain(${JSON.stringify(["--state-file", state])});`);
      const result = spawnSync(process.execPath, [runner], { env: { ...f.env, FAKE_FAIL: "reset", FAKE_FZF_LOG: fzfLog }, encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(readFileSync(state, "utf8")).toContain("export OMP_ZSH_SHOW_THINKING='1'");
      const calls = readFileSync(fzfLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(calls).toHaveLength(3);
      expect(calls[1].args).toContain("sticky query");
      expect(calls[2].args.find((arg: string) => arg.startsWith("--header="))).toContain("Error:");
      for (const call of calls) {
        expect(call.fileMode).toBe(0o600);
        expect(call.dirMode).toBe(0o700);
        expect(call.data).not.toContain("PRIVATE_TOKEN");
      }
      expect(() => readFileSync(calls[0].snapshot)).toThrow();
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });
});
