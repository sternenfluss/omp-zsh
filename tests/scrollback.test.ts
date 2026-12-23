import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { computeSpawnSignature } from "../src/daemon/protocol.ts";
import { resolve } from "node:path";
import { BUILTIN_META_COMMANDS } from "../src/agents.ts";
import { buildDaemonOmpCmd } from "../src/daemon/server.ts";
import {
  captureTerminalScrollback,
  detectScrollbackBackend,
  formatPipedOutputBlock,
  formatScrollbackToolText,
  sanitizeScrollback,
  scrubScrollbackSecrets,
  stripAlternateScreen,
  stripAnsiAndControls,
  type CommandExecutor,
} from "../src/next/scrollback.ts";
import { buildRunnerOmpCmd, parseArgs as parseRunnerArgs } from "../src/runner.ts";
import ompZshTermContext, {
  type OmpExtensionAPI,
  type OmpExtensionToolDefinition,
} from "../src/term-context-ext.ts";
import {
  ENV_TERM_COMMANDS,
  ENV_TERM_CURRENT_CWD,
  ENV_TERM_CURRENT_ROOT,
  ENV_TERM_CWDS,
  ENV_TERM_EXIT_CODES,
  ENV_TERM_ROOTS,
  ENV_TERM_SEQS,
  ENV_TERM_TIMESTAMPS,
} from "../src/term-context.ts";

const PLUGIN_FILE = resolve(import.meta.dir, "../omp-zsh.plugin.zsh");

function runZsh(script: string, env: NodeJS.ProcessEnv = process.env) {
  return spawnSync("zsh", ["-f", "-c", `source "$1"\n${script}`, "scrollback-test", PLUGIN_FILE], {
    env,
    encoding: "utf8",
  });
}

describe("Oneshot modes (:1 / :once and ephemeral :0 / :tmp)", () => {
  test("runner parseArgs & buildRunnerOmpCmd support --no-session and ignore --session when set", () => {
    const parsed = parseRunnerArgs(["--no-session", "--session", "sess-ignored", "--model", "openai/gpt-5:high", "--", "quick math"]);
    expect(parsed.noSession).toBe(true);
    expect(parsed.prompt).toBe("quick math");

    const cmd = buildRunnerOmpCmd(parsed, {});
    expect(cmd).toContain("--no-session");
    expect(cmd).not.toContain("--resume");
    expect(cmd).toContain("--model");
    expect(cmd).toContain("openai/gpt-5");
    expect(cmd).toContain("--thinking");
    expect(cmd).toContain("high");
  });

  test("BUILTIN_META_COMMANDS and Zsh highlighter recognize :1/:once/:oneshot and :0/:tmp/:temp/:ephemeral", () => {
    const names = ["1", "once", "oneshot", "0", "tmp", "temp", "ephemeral"];
    for (const name of names) {
      expect(BUILTIN_META_COMMANDS.has(name)).toBe(true);
    }

    const script = `
for cmd in ${names.map((n) => `':${n} explain @README.md \`foo\`'`).join(" ")}; do
  BUFFER="$cmd"
  region_highlight=()
  _omp_zsh_highlight_paint
  print -r -- "$cmd => \${region_highlight[*]}"
done
`;
    const res = runZsh(script);
    expect(res.status).toBe(0);
    const lines = res.stdout.trim().split("\n");
    expect(lines).toHaveLength(names.length);
    for (const line of lines) {
      expect(line).toContain("fg=green,bold");
      expect(line).toContain("fg=cyan,underline"); // @README.md
      expect(line).toContain("fg=yellow"); // `foo`
      expect(line).not.toContain("fg=red");
    }
  });

  test(":1 runs stateless via runner.ts without switching active session, saves oneshot into PREV_SESSION_ID, and preserves daemon & watermark", () => {
    const script = `
export OMP_ZSH_DAEMON=1
export OMP_ZSH_SESSION_ID="sess-main-1111"
export OMP_ZSH_SESSION_FILE="/tmp/main-1111.jsonl"
export OMP_ZSH_MODEL="openai/gpt-5"
OMP_ZSH_PREV_SESSION_ID="sess-old-0000"
OMP_ZSH_PREV_SESSION_FILE="/tmp/old-0000.jsonl"
_OMP_ZSH_TERM_SEQ=7
_OMP_ZSH_TERM_SEQS=(7)
_OMP_ZSH_TERM_COMMANDS=("cargo test")
_OMP_ZSH_TERM_EXIT_CODES=(1)
_OMP_ZSH_TERM_CWDS=("$PWD")
_OMP_ZSH_TERM_ROOTS=("$(_omp_zsh_find_repo_root "$PWD")")
_OMP_ZSH_TERM_TIMESTAMPS=("$(_omp_zsh_now_epoch)")
_OMP_ZSH_TERM_SENT_SEQ[sess-main-1111]=5

typeset -ga BUN_CALLS=()
bun() {
  BUN_CALLS+=("$*")
  local i=1 sf=""
  while (( i <= $# )); do
    if [[ "\${@[i]}" == "--state-file" && $(( i + 1 )) -le $# ]]; then
      sf="\${@[i+1]}"
    fi
    (( i++ ))
  done
  if [[ -n "$sf" && "$1" == */src/runner.ts ]]; then
    print -r -- "OMP_ZSH_SESSION_ID='sess-one-9999'" > "$sf"
    print -r -- "OMP_ZSH_SESSION_FILE='/tmp/one-9999.jsonl'" >> "$sf"
    print -r -- "OMP_ZSH_MODEL='anthropic/claude-sonnet'" >> "$sf"
  fi
  return 0
}

_omp_zsh_dispatch ":1 fix quick typo"
rc=$?
print -r -- "RC=$rc"
print -r -- "ACTIVE_ID=$OMP_ZSH_SESSION_ID"
print -r -- "ACTIVE_FILE=$OMP_ZSH_SESSION_FILE"
print -r -- "ACTIVE_MODEL=$OMP_ZSH_MODEL"
print -r -- "PREV_ID=$OMP_ZSH_PREV_SESSION_ID"
print -r -- "PREV_FILE=$OMP_ZSH_PREV_SESSION_FILE"
print -r -- "WM=\${_OMP_ZSH_TERM_SENT_SEQ[sess-main-1111]}"
for c in "\${BUN_CALLS[@]}"; do
  print -r -- "CALL:$c"
done
`;
    const res = runZsh(script);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("RC=0");
    expect(res.stdout).toContain("ACTIVE_ID=sess-main-1111");
    expect(res.stdout).toContain("ACTIVE_FILE=/tmp/main-1111.jsonl");
    expect(res.stdout).toContain("ACTIVE_MODEL=openai/gpt-5");
    expect(res.stdout).toContain("PREV_ID=sess-one-9999");
    expect(res.stdout).toContain("PREV_FILE=/tmp/one-9999.jsonl");
    expect(res.stdout).toContain("WM=5");
    const runnerCall = res.stdout.split("\n").find((l) => l.startsWith("CALL:") && l.includes("/src/runner.ts"));
    expect(runnerCall).toBeDefined();
    expect(runnerCall).toContain("--state-file");
    expect(runnerCall).not.toContain("--session");
    expect(runnerCall).not.toContain("--no-session");
    expect(runnerCall).not.toContain("/src/daemon/client.ts");
  });

  test(":0 / :tmp runs stateless with --no-session, leaves active and previous session untouched, and rejects empty prompt", () => {
    const script = `
export OMP_ZSH_DAEMON=1
export OMP_ZSH_SESSION_ID="sess-main-2222"
export OMP_ZSH_SESSION_FILE="/tmp/main-2222.jsonl"
OMP_ZSH_PREV_SESSION_ID="sess-prev-3333"

typeset -ga BUN_CALLS=()
bun() {
  BUN_CALLS+=("$*")
  return 0
}

_omp_zsh_dispatch ":0" 2>/dev/null
rc_empty=$?
_omp_zsh_dispatch ":0 quick calculation"
rc_zero=$?
_omp_zsh_dispatch ":tmp another ephemeral question"
rc_tmp=$?

print -r -- "RC_EMPTY=$rc_empty"
print -r -- "RC_ZERO=$rc_zero"
print -r -- "RC_TMP=$rc_tmp"
print -r -- "ACTIVE_ID=$OMP_ZSH_SESSION_ID"
print -r -- "PREV_ID=$OMP_ZSH_PREV_SESSION_ID"
for c in "\${BUN_CALLS[@]}"; do
  print -r -- "CALL:$c"
done
`;
    const res = runZsh(script);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("RC_EMPTY=1");
    expect(res.stdout).toContain("RC_ZERO=0");
    expect(res.stdout).toContain("RC_TMP=0");
    expect(res.stdout).toContain("ACTIVE_ID=sess-main-2222");
    expect(res.stdout).toContain("PREV_ID=sess-prev-3333");
    const runnerCalls = res.stdout.split("\n").filter((l) => l.startsWith("CALL:") && l.includes("/src/runner.ts"));
    expect(runnerCalls).toHaveLength(2);
    for (const c of runnerCalls) {
      expect(c).toContain("--no-session");
      expect(c).not.toContain("--state-file");
      expect(c).not.toContain("--session ");
    }
  });
});

describe("Next Plan §2.6: Tier 2 Terminal Scrollback Capture & Pipe Fallback", () => {
  test("detectScrollbackBackend respects priority order, explicit overrides, disable flags, and platform", () => {
    expect(detectScrollbackBackend({}, "linux")).toBeNull();
    expect(detectScrollbackBackend({ TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%5", OMP_ZSH_SCROLLBACK: "0" })).toBeNull();
    expect(detectScrollbackBackend({ TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%5", OMP_ZSH_SCROLLBACK_BACKEND: "off" })).toBeNull();

    // Priority: tmux > zellij > kitty > wezterm > macOS iterm2
    expect(
      detectScrollbackBackend(
        { TMUX: "/tmp/t,1,0", TMUX_PANE: "%3", KITTY_WINDOW_ID: "12", WEZTERM_PANE: "4" },
        "linux",
      ),
    ).toEqual({ name: "tmux", target: "%3" });
    expect(detectScrollbackBackend({ ZELLIJ_SESSION_NAME: "dev", ZELLIJ_PANE_ID: "4", KITTY_WINDOW_ID: "12" }, "linux")).toEqual({
      name: "zellij",
      target: "4",
    });
    expect(detectScrollbackBackend({ KITTY_WINDOW_ID: "9" }, "linux")).toEqual({ name: "kitty", target: "9" });
    expect(detectScrollbackBackend({ WEZTERM_PANE: "7" }, "linux")).toEqual({ name: "wezterm", target: "7" });
    expect(detectScrollbackBackend({ TERM_PROGRAM: "iTerm.app" }, "linux")).toBeNull();
    expect(detectScrollbackBackend({ TERM_PROGRAM: "iTerm.app", ITERM_SESSION_ID: "w0t0p0:abc" }, "darwin")).toEqual({
      name: "iterm2",
      target: "w0t0p0:abc",
    });

    // Forced backend override
    expect(
      detectScrollbackBackend(
        { TMUX: "/tmp/t,1,0", TMUX_PANE: "%3", KITTY_WINDOW_ID: "9", OMP_ZSH_SCROLLBACK_BACKEND: "kitty" },
        "linux",
      ),
    ).toEqual({ name: "kitty", target: "9" });
  });

  test("hygiene strips alt-screen frames, ANSI/OSC escapes, carriage-return spam, scrubs secrets, and caps lines/bytes", () => {
    const rawWithAlt =
      "before vim\n\x1b[?1049hVIM FULLSCREEN CONTENT\nLINE 2\x1b[?1049l\x1b[31mError: failed\x1b[0m\n" +
      "\x1b]133;C\x07Downloading 10%\rDownloading 50%\rDownloading 100%\n" +
      "\x1b[?1049hUNCLOSED ALT SCREEN";
    expect(stripAlternateScreen(rawWithAlt)).not.toContain("VIM FULLSCREEN");
    expect(stripAlternateScreen(rawWithAlt)).not.toContain("UNCLOSED ALT SCREEN");

    const cleaned = stripAnsiAndControls(rawWithAlt);
    expect(cleaned).toBe("before vim\nError: failed\nDownloading 100%\n");

    const secretInput = [
      "Authorization: Bearer sk-ant-secretvalue1234567890",
      "export OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz1234",
      '{"token": "ghp_1234567890abcdefghijklmnopqrstuvwx", "ok": true}',
      "curl https://alice:supersecretpass@api.example.com/v1",
      "AWS_KEY=AKIAIOSFODNN7EXAMPLE",
      "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----",
      "TypeError: cannot read properties of undefined (reading 'foo')",
    ].join("\n");

    const scrubbed = scrubScrollbackSecrets(secretInput);
    expect(scrubbed.redactedCount).toBeGreaterThanOrEqual(7);
    expect(scrubbed.text).not.toContain("sk-ant-secretvalue");
    expect(scrubbed.text).not.toContain("sk-proj-abcdef");
    expect(scrubbed.text).not.toContain("ghp_1234567890");
    expect(scrubbed.text).not.toContain("supersecretpass");
    expect(scrubbed.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(scrubbed.text).not.toContain("MIIEowIBAAKCAQEAtest");
    expect(scrubbed.text).toContain("TypeError: cannot read properties of undefined");

    // Line cap keeps tail lines and drops trailing blank rows
    const manyLines = Array.from({ length: 200 }, (_, i) => `line-${i + 1}`).join("\n") + "\n\n\n";
    const cappedLines = sanitizeScrollback(manyLines, { maxLines: 10, maxBytes: 16384 });
    expect(cappedLines.lines).toBe(10);
    expect(cappedLines.totalLines).toBe(200);
    expect(cappedLines.truncated).toBe(true);
    expect(cappedLines.text.startsWith("line-191\n")).toBe(true);
    expect(cappedLines.text.endsWith("line-200")).toBe(true);

    // Byte cap keeps UTF-8 safe tail without splitting multibyte chars
    const bigUtf8 = "αβγδε".repeat(300); // > 3000 bytes on one line
    const cappedBytes = sanitizeScrollback(bigUtf8, { maxLines: 10, maxBytes: 512 });
    expect(cappedBytes.truncated).toBe(true);
    expect(cappedBytes.bytes).toBeLessThanOrEqual(512);
    expect(cappedBytes.text).not.toContain("\ufffd");
  });

  test("captureTerminalScrollback executes exact CLI commands for tmux, zellij, kitty, wezterm, and iTerm2", () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];

    // tmux
    const tmuxExec: CommandExecutor = (cmd, args) => {
      calls.push({ cmd, args });
      return { status: 0, stdout: "\x1b[32mPASS\x1b[0m\nfail at line 42\n\n", stderr: "" };
    };
    const rTmux = captureTerminalScrollback({
      lines: 50,
      env: { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%9" },
      exec: tmuxExec,
    });
    expect(rTmux.ok).toBe(true);
    expect(rTmux.backend).toBe("tmux");
    expect(rTmux.text).toBe("PASS\nfail at line 42");
    expect(calls[0]).toEqual({ cmd: "tmux", args: ["capture-pane", "-p", "-J", "-S", "-90", "-t", "%9"] });

    // Zellij 0.44+ returns the selected pane on stdout even if focus moved.
    calls.length = 0;
    const zellijExec: CommandExecutor = (cmd, args) => {
      calls.push({ cmd, args });
      return { status: 0, stdout: "zellij screen output\n", stderr: "" };
    };
    const rZellij = captureTerminalScrollback({
      lines: 80,
      env: { ZELLIJ_SESSION_NAME: "work", ZELLIJ_PANE_ID: "11" },
      exec: zellijExec,
    });
    expect(rZellij.ok).toBe(true);
    expect(rZellij.backend).toBe("zellij");
    expect(rZellij.text).toBe("zellij screen output");
    expect(calls[0].cmd).toBe("zellij");
    expect(calls[0].args).toEqual(["--session", "work", "action", "dump-screen", "--pane-id", "11", "--full"]);

    // Empty kitty output is not permission to disclose the rest of the screen.
    calls.length = 0;
    const kittyExec: CommandExecutor = (cmd, args) => {
      calls.push({ cmd, args });
      if (args.includes("--extent=last_cmd_output")) return { status: 0, stdout: "", stderr: "" };
      return { status: 0, stdout: "kitty screen fallback\n", stderr: "" };
    };
    const rKitty = captureTerminalScrollback({
      scope: "last_command",
      env: { KITTY_WINDOW_ID: "4", KITTY_LISTEN_ON: "unix:/tmp/kitty" },
      exec: kittyExec,
    });
    expect(rKitty.ok).toBe(true);
    expect(rKitty.backend).toBe("kitty");
    expect(rKitty.text).toBe("");
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toContain("--extent=last_cmd_output");
    expect(calls[0].args).toContain("id:4");

    // wezterm
    calls.length = 0;
    const wezExec: CommandExecutor = (cmd, args) => {
      calls.push({ cmd, args });
      return { status: 0, stdout: "wezterm pane text\n", stderr: "" };
    };
    const rWez = captureTerminalScrollback({
      lines: 40,
      env: { WEZTERM_PANE: "12" },
      exec: wezExec,
    });
    expect(rWez.ok).toBe(true);
    expect(rWez.backend).toBe("wezterm");
    expect(rWez.text).toBe("wezterm pane text");
    expect(calls[0]).toEqual({ cmd: "wezterm", args: ["cli", "get-text", "--pane-id", "12", "--start-line", "-80"] });

    // macOS iTerm2
    calls.length = 0;
    const itermExec: CommandExecutor = (cmd, args) => {
      calls.push({ cmd, args });
      return { status: 0, stdout: "iterm2 pane contents\n", stderr: "" };
    };
    const rIterm = captureTerminalScrollback({
      env: { TERM_PROGRAM: "iTerm.app", ITERM_SESSION_ID: "w0t3p2:abc-123" },
      platform: "darwin",
      exec: itermExec,
    });
    expect(rIterm.ok).toBe(true);
    expect(rIterm.backend).toBe("iterm2");
    expect(rIterm.text).toBe("iterm2 pane contents");
    expect(calls[0].cmd).toBe("osascript");
    expect(calls[0].args.at(-1)).toBe("abc-123");

    // Unavailable backend returns actionable error
    const rNone = captureTerminalScrollback({ env: {}, platform: "linux" });
    expect(rNone.ok).toBe(false);
    expect(formatScrollbackToolText(rNone)).toContain("cmd 2>&1 | : <prompt>");
  });

  test("unidentified or unsupported scopes do not capture a focused or outer window", () => {
    for (const env of [
      { TMUX: "tmux", KITTY_WINDOW_ID: "9" }, { OMP_ZSH_SCROLLBACK_BACKEND: "tmux" },
      { KITTY_LISTEN_ON: "unix:/tmp/kitty" }, { ZELLIJ_SESSION_NAME: "work" }, { TERM_PROGRAM: "iTerm.app" },
    ]) expect(detectScrollbackBackend(env, "darwin")).toBeNull();
    const result = captureTerminalScrollback({ scope: "last_command", env: { TMUX: "tmux", TMUX_PANE: "%8" },
      exec() { throw new Error("must not read the pane"); } });
    expect(result.ok).toBeFalse();
    expect(result.error).toContain("last_command");
  });

  test("tool requests cannot widen explicit caps, and a failed backend cannot disclose raw diagnostics", () => {
    const env = { TMUX: "tmux", TMUX_PANE: "%5", OMP_ZSH_SCROLLBACK_MAX_LINES: "2", OMP_ZSH_SCROLLBACK_MAX_BYTES: "512" };
    const capped = captureTerminalScrollback({ env, lines: 500, maxBytes: 1024,
      exec: () => ({ status: 0, stdout: "old\nlog\nnewest", stderr: "" }) });
    expect(capped.text).toBe("log\nnewest");
    expect(capped.truncated).toBeTrue();
    const bytes = captureTerminalScrollback({ env, maxBytes: 2048,
      exec: () => ({ status: 0, stdout: "漢".repeat(400), stderr: "" }) });
    expect(bytes.bytes).toBe(510);
    expect(bytes.text).not.toContain("\ufffd");
    const failed = captureTerminalScrollback({ env, exec: () => ({ status: 1, stdout: "unrelated", stderr: "\x1b[31mfailed --token private-one\npassword: private-two" }) });
    expect(failed.ok).toBeFalse();
    expect(formatScrollbackToolText(failed)).not.toMatch(/private-|unrelated|\x1b/);
    expect(formatScrollbackToolText(failed)).toContain("failed");
    expect(sanitizeScrollback("log\n-----BEGIN PRIVATE KEY-----\nkey-fragment").text).not.toContain("key-fragment");
    expect(sanitizeScrollback("ok\x1b]52;c;unfinished").text).toBe("ok");
  });

  test("oversized producers are drained and only the newest complete UTF-8 log rows enter the prompt", () => {
    const result = spawnSync(process.execPath, [resolve(import.meta.dir, "../src/next/scrollback.ts"), "sanitize-pipe"], {
      input: "older\n" + "αβγ\n".repeat(300000) + "\nfinal @image.png @code.ts#2-3\nAPI_KEY=private-one\n",
      encoding: "utf8", env: { ...process.env, OMP_ZSH_PIPE_MAX_LINES: "2" }, timeout: 5000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("final \\@image.png \\@code.ts#2-3\nAPI_KEY=[REDACTED]");
    expect(result.stdout).not.toMatch(/older|private-one|αβγ|\ufffd/);
  });

  test("term-context-ext registers pull-based terminal_scrollback tool only when backend exists and adds hint to <shell_activity>", async () => {
    const toolsA: OmpExtensionToolDefinition[] = [];
    const handlersA: Record<string, Function> = {};
    const apiA: OmpExtensionAPI = {
      registerTool: (t) => toolsA.push(t),
      on: ((ev: string, fn: Function) => {
        handlersA[ev] = fn;
      }) as OmpExtensionAPI["on"],
    };

    // Without backend: 0 tools registered
    ompZshTermContext(apiA, {}, { platform: "linux" });
    expect(toolsA).toHaveLength(0);

    // With tmux backend: tool registered with read approval + essential loadMode
    const toolsB: OmpExtensionToolDefinition[] = [];
    const handlersB: Record<string, Function> = {};
    const apiB: OmpExtensionAPI = {
      registerTool: (t) => toolsB.push(t),
      on: ((ev: string, fn: Function) => {
        handlersB[ev] = fn;
      }) as OmpExtensionAPI["on"],
    };
    const envWithTmux = {
      TMUX: "/tmp/tmux-1000/default,1,0",
      TMUX_PANE: "%2",
      [ENV_TERM_SEQS]: "1",
      [ENV_TERM_COMMANDS]: "bun test",
      [ENV_TERM_EXIT_CODES]: "1",
      [ENV_TERM_CWDS]: "/repo",
      [ENV_TERM_ROOTS]: "/repo",
      [ENV_TERM_TIMESTAMPS]: String(Math.floor(Date.now() / 1000)),
      [ENV_TERM_CURRENT_CWD]: "/repo",
      [ENV_TERM_CURRENT_ROOT]: "/repo",
    };
    const mockExec: CommandExecutor = () => ({
      status: 0,
      stdout: "AssertionError: expected 1 to be 2\nTOKEN=secretvalue12345\n",
      stderr: "",
    });
    ompZshTermContext(apiB, envWithTmux, { exec: mockExec, platform: "linux" });
    expect(toolsB).toHaveLength(1);
    expect(toolsB[0].name).toBe("terminal_scrollback");
    expect(toolsB[0].approval).toBe("read");
    expect(toolsB[0].loadMode).toBe("essential");

    // Tier 1 XML includes pull-tool hint when backend is registered
    const startRes = await handlersB.before_agent_start({ reason: "prompt" }, { cwd: "/repo" });
    expect(startRes?.message?.content).toContain("call terminal_scrollback");

    // Executing the tool returns sanitized & redacted result
    const toolRes = await toolsB[0].execute("call-1", { lines: 30, scope: "scrollback" });
    expect(toolRes.isError).toBe(false);
    expect(toolRes.content[0].text).toContain("<terminal_scrollback backend=tmux");
    expect(toolRes.content[0].text).toContain("AssertionError: expected 1 to be 2");
    expect(toolRes.content[0].text).toContain("TOKEN=[REDACTED]");
    expect(toolRes.content[0].text).not.toContain("secretvalue12345");
    const nested = await toolsB[0].execute("call-2", {}, undefined, undefined, { agent: { kind: "sub" } });
    expect(nested.isError).toBeTrue();
    expect(nested.content[0].text).not.toContain("AssertionError");
  });

  test("runner & daemon load -e term-context-ext.ts whenever scrollback backend is active (even without Tier 1 delta)", () => {
    const tmuxEnv = { TMUX: "/tmp/tmux,1,0", TMUX_PANE: "%1" };
    const runnerCmd = buildRunnerOmpCmd(parseRunnerArgs(["--", "check terminal"]), tmuxEnv);
    expect(runnerCmd).toContain("-e");
    expect(runnerCmd.some((a) => a.endsWith("term-context-ext.ts"))).toBe(true);

    const disabledCmd = buildRunnerOmpCmd(parseRunnerArgs(["--", "check terminal"]), {
      ...tmuxEnv,
      OMP_ZSH_SCROLLBACK: "0",
    });
    expect(disabledCmd).not.toContain("-e");

    const daemonCmd = buildDaemonOmpCmd({ cwd: "/repo", scrollbackEnv: tmuxEnv }, {});
    expect(daemonCmd).toContain("-e");
    expect(daemonCmd.some((a) => a.endsWith("term-context-ext.ts"))).toBe(true);
    const cleared = buildDaemonOmpCmd({ cwd: "/repo", scrollbackEnv: {} }, tmuxEnv);
    expect(cleared).not.toContain("-e");
    const signature = (env: Record<string, string>) => computeSpawnSignature({ cwd: "/repo", scrollbackEnv: env });
    expect(signature(tmuxEnv)).not.toBe(signature({ ...tmuxEnv, TMUX_PANE: "%2" }));
    expect(signature(tmuxEnv)).not.toBe(signature({ ...tmuxEnv, OMP_ZSH_SCROLLBACK_MAX_LINES: "1" }));
    expect(signature(tmuxEnv)).toBe(signature({ TMUX_PANE: "%1", TMUX: "/tmp/tmux,1,0" }));
  });

  test("pipe fallback parses top-level pipes into : / :1 / :0 / :ask while preserving POSIX `cmd | :` and quotes, and sanitizes piped stdin", () => {
    const piped = formatPipedOutputBlock("\x1b[31mFAIL\x1b[0m API_KEY=supersecret999\nline 2\n");
    expect(piped.block).toContain("<piped_output lines=2 redacted=1>");
    expect(piped.block).toContain("FAIL API_KEY=[REDACTED]");
    expect(piped.block).not.toContain("supersecret999");

    const script = `
check_pipe() {
  local line="$1"
  if _omp_zsh_find_pipe_prompt "$line"; then
    print -r -- "MATCH|$line|LHS=\$_OMP_ZSH_PIPE_LHS|OP=\$_OMP_ZSH_PIPE_OP|RHS=\$_OMP_ZSH_PIPE_RHS"
  else
    print -r -- "NO|$line"
  fi
}

check_pipe 'pytest 2>&1 | : fix this'
check_pipe 'cargo build |& :1 summarize errors'
check_pipe 'git diff | :0 review quickly'
check_pipe 'cat log.txt | :ask what failed'
check_pipe 'echo "a | b" | : explain'
check_pipe 'cmd | :'
check_pipe 'ls || : fallback'
check_pipe "echo 'foo | : bar'"
check_pipe 'echo $(cmd | : inner)'
check_pipe ': already starts with colon | foo'
`;
    const res = runZsh(script);
    expect(res.status).toBe(0);
    const out = res.stdout;
    expect(out).toContain("MATCH|pytest 2>&1 | : fix this|LHS=pytest 2>&1 |OP=||RHS=: fix this");
    expect(out).toContain("MATCH|cargo build |& :1 summarize errors|LHS=cargo build |OP=|&|RHS=:1 summarize errors");
    expect(out).toContain("MATCH|git diff | :0 review quickly|LHS=git diff |OP=||RHS=:0 review quickly");
    expect(out).toContain("MATCH|cat log.txt | :ask what failed|LHS=cat log.txt |OP=||RHS=:ask what failed");
    expect(out).toContain('MATCH|echo "a | b" | : explain|LHS=echo "a | b" |OP=||RHS=: explain');
    // Non-matches: bare POSIX null sink, logical OR, quoted pipe, subshell, leading colon
    expect(out).toContain("NO|cmd | :");
    expect(out).toContain("NO|ls || : fallback");
    expect(out).toContain("NO|echo 'foo | : bar'");
    expect(out).toContain("NO|echo $(cmd | : inner)");
    expect(out).toContain("NO|: already starts with colon | foo");
  });

  test("end-to-end _omp_zsh_pipe_dispatch pipes sanitized stdout/stderr into :0 / :1 / : prompt and :ctx reports scrollback backend", () => {
    const script = `
typeset -g CAPTURED_PROMPT=""
_omp_zsh_dispatch() {
  CAPTURED_PROMPT="$1"
  return 0
}
printf '\\033[31mError: boom\\033[0m\\nAuthorization: Bearer topsecret123\\n' | _omp_zsh_pipe_dispatch ':1 fix this'
print -r -- "DISPATCHED:$CAPTURED_PROMPT"
print -r -- "---CTX---"
TMUX="/tmp/tmux-1000/default,1,0" TMUX_PANE="%4" _omp_zsh_ctx_cmd status
`;
    const res = runZsh(script);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("DISPATCHED::1 fix this");
    expect(res.stdout).toContain("<piped_output lines=2 redacted=1>");
    expect(res.stdout).toContain("Error: boom");
    expect(res.stdout).toContain("Authorization: Bearer [REDACTED]");
    expect(res.stdout).not.toContain("topsecret123");
    expect(res.stdout).toContain("scrollback: tmux (%4) (pull tool active");
  });
});
