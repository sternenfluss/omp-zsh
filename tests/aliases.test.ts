import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BUILTIN_META_COMMANDS } from "../src/agents.ts";

const plugin = resolve(import.meta.dir, "../omp-zsh.plugin.zsh");

const LAYER2_ALIASES = ["m", "n", "i", "a", "h", "p", "u", "y"];
const LAYER3_ALIASES = [
  "se", "cf", "mp", "ef", "ar", "ho", "co", "rn", "rs", "rw",
  "gc", "mv", "ad", "rd", "td", "tr", "ag", "sk", "pl", "mk",
  "rp", "fa", "ex", "mm",
];
const LAYER4_ALIASES = ["open", "switch", "clone", "config-model"];
const ALL_NEW_ALIASES = [...LAYER2_ALIASES, ...LAYER3_ALIASES, ...LAYER4_ALIASES];

function runZsh(script: string, env: NodeJS.ProcessEnv = process.env) {
  return spawnSync("zsh", ["-f", "-c", `source "$1"\n${script}`, "alias-test", plugin], {
    env,
    encoding: "utf8",
  });
}

describe("command aliases and :config-model cutover", () => {
  test("BUILTIN_META_COMMANDS includes every new alias and drops :changemodel", () => {
    for (const alias of ALL_NEW_ALIASES) {
      expect(BUILTIN_META_COMMANDS.has(alias)).toBe(true);
    }
    expect(BUILTIN_META_COMMANDS.has("changemodel")).toBe(false);
    expect(BUILTIN_META_COMMANDS.has("e")).toBe(false);
  });

  test("syntax highlighter recognizes all Layer 2-4 aliases and ::gc/::u, and rejects :changemodel and :e", () => {
    const cmds = [...ALL_NEW_ALIASES.map((a) => `:${a}`), "::gc", "::u"];
    const script = `
for item in ${cmds.map((c) => `'${c}'`).join(" ")}; do
  BUFFER="$item"
  region_highlight=()
  _omp_zsh_highlight_paint
  print -r -- "$item => \${region_highlight[*]}"
done
for bad in ':changemodel' ':e' ':/model' ':/>goal'; do
  BUFFER="$bad"
  region_highlight=()
  _omp_zsh_highlight_paint
  print -r -- "BAD:$bad => \${region_highlight[*]}"
done
`;
    const res = runZsh(script);
    expect(res.status).toBe(0);
    const lines = res.stdout.trim().split("\n");
    for (const item of cmds) {
      const line = lines.find((l) => l.startsWith(`${item} => `));
      expect(line).toBeDefined();
      expect(line).not.toContain("fg=red");
      expect(line).toContain("fg=green,bold");
    }
    expect(lines.find((l) => l.startsWith("BAD::changemodel => "))).toContain("fg=red,bold");
    expect(lines.find((l) => l.startsWith("BAD::e => "))).toContain("fg=red,bold");
    expect(lines.find((l) => l.startsWith("BAD::/model => "))).toContain("fg=red,bold");
    expect(lines.find((l) => l.startsWith("BAD::/>goal => "))).toContain("fg=red,bold");
  });

  test("normalized aliases dispatch to their canonical backend targets and :changemodel fails", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-alias-dispatch-"));
    const logFile = join(root, "calls.log");
    const fakeBin = join(root, "bin");
    mkdirSync(fakeBin);
    const fakeBun = join(fakeBin, "bun");
    writeFileSync(
      fakeBun,
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_BUN_LOG"
exit 0
`,
    );
    chmodSync(fakeBun, 0o700);
    const fakeOmp = join(fakeBin, "omp");
    writeFileSync(
      fakeOmp,
      `#!/bin/sh
printf 'OMP:%s\\n' "$*" >> "$FAKE_BUN_LOG"
exit 0
`,
    );
    chmodSync(fakeOmp, 0o700);

    try {
      const sessionFile = join(root, "session.jsonl");
      writeFileSync(sessionFile, "{}\n");
      const env = {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        FAKE_BUN_LOG: logFile,
      };

      const script = `
export OMP_ZSH_SESSION_ID="sess-1234"
export OMP_ZSH_SESSION_FILE="${sessionFile}"
_omp_zsh_dispatch ':h' >/dev/null || exit 11
_omp_zsh_dispatch ':i' >/dev/null || exit 12
_omp_zsh_dispatch ':cf' || exit 13
_omp_zsh_dispatch ':co soft' || exit 14
_omp_zsh_dispatch ':ho focus' || exit 15
_omp_zsh_dispatch ':rn My Title' || exit 16
_omp_zsh_dispatch ':tr -c' || exit 17
_omp_zsh_dispatch ':rw' || exit 18
_omp_zsh_dispatch ':clone' || exit 19
_omp_zsh_dispatch ':open https://example.com' || exit 20
_omp_zsh_dispatch ':switch sonnet' || exit 21
_omp_zsh_dispatch ':m sonnet' || exit 22
_omp_zsh_dispatch ':config-model sonnet' || exit 23
_omp_zsh_dispatch ':ef high' || exit 24
_omp_zsh_dispatch ':ad /tmp' || exit 25
_omp_zsh_dispatch ':rd /tmp' || exit 26
_omp_zsh_dispatch ':mv /tmp' || exit 27
_omp_zsh_dispatch ':y' || exit 28
_omp_zsh_dispatch ':u turn' || exit 29
_omp_zsh_dispatch ':td list' || exit 30
_omp_zsh_dispatch ':se model' || exit 31
_omp_zsh_dispatch ':mp list' || exit 32
_omp_zsh_dispatch ':fa' || exit 33
_omp_zsh_dispatch ':mm stats' || exit 34
_omp_zsh_dispatch ':rp' || exit 35
_omp_zsh_dispatch ':mk list' || exit 36
_omp_zsh_dispatch ':pl list' || exit 37
_omp_zsh_dispatch ':sk list' || exit 38
_omp_zsh_dispatch ':ex' || exit 39
_omp_zsh_dispatch ':ag list' || exit 40
_omp_zsh_dispatch ':a list' || exit 41
_omp_zsh_dispatch ':rs abc' || exit 42
_omp_zsh_dispatch ':gc' || exit 43
_omp_zsh_dispatch ':p design it' || exit 44
_omp_zsh_dispatch ':ar speedup' || exit 45
_omp_zsh_dispatch ':n' >/dev/null || exit 46
print -r -- "after_n=$OMP_ZSH_SESSION_ID"
_omp_zsh_dispatch ':changemodel' 2>/dev/null
print -r -- "changemodel_rc=$?"
`;
      const res = runZsh(script, env);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("after_n=");
      expect(res.stdout).toContain("changemodel_rc=1");

      const calls = readFileSync(logFile, "utf8");
      expect(calls).toMatch(/src\/settings\.ts --state-file .* -- list/);
      expect(calls).toMatch(/src\/rpc-cmd\.ts compact --session sess-1234 -- soft/);
      expect(calls).toMatch(/src\/rpc-cmd\.ts handoff --session sess-1234 --state-file .* -- focus/);
      expect(calls).toMatch(/src\/rpc-cmd\.ts rename --session sess-1234 -- My Title/);
      expect(calls).toMatch(/src\/rpc-cmd\.ts tree --session sess-1234 --state-file .* -- -c/);
      expect(calls).toMatch(/src\/rpc-cmd\.ts branch --session sess-1234 --state-file/);
      expect(calls).toMatch(/src\/rpc-cmd\.ts fork --session sess-1234 --state-file/);
      expect(calls).toMatch(/src\/local-cmd\.ts browse .* -- https:\/\/example\.com/);
      expect(calls).toMatch(/src\/cli\.ts models-resolve .* -- sonnet/);
      expect(calls).toMatch(/src\/cli\.ts models-change .* -- sonnet/);
      expect(calls).toMatch(/src\/omp-pickers\.ts dirs .* -- add \/tmp/);
      expect(calls).toMatch(/src\/omp-pickers\.ts dirs .* -- remove \/tmp/);
      expect(calls).toMatch(/src\/rpc-cmd\.ts move --session sess-1234 --state-file .* -- \/tmp/);
      expect(calls).toMatch(/src\/cli\.ts session-copy/);
      expect(calls).toMatch(/src\/runner\.ts .* -- design it/);
      expect(calls).toMatch(/src\/runner\.ts .* -- \/autoresearch speedup/);
      expect(calls).toMatch(/src\/git\.ts undo .* -- turn/);
      expect(calls).toMatch(/src\/rpc-cmd\.ts todo --session sess-1234 -- list/);
      expect(calls).toMatch(/src\/settings\.ts --state-file .* -- model/);
      expect(calls).toMatch(/src\/omp-pickers\.ts modelpreset .* -- list/);
      expect(calls).toMatch(/src\/rpc-cmd\.ts forget-approvals --session sess-1234/);
      expect(calls).toMatch(/src\/rpc-cmd\.ts memory --session sess-1234 -- stats/);
      expect(calls).toMatch(/src\/rpc-cmd\.ts reload-plugins --session sess-1234/);
      expect(calls).toMatch(/src\/omp-pickers\.ts marketplace -- list/);
      expect(calls).toMatch(/src\/omp-pickers\.ts plugins -- list/);
      expect(calls).toMatch(/src\/omp-pickers\.ts skills .* -- list/);
      expect(calls).toMatch(/src\/omp-pickers\.ts extensions/);
      expect(calls).toMatch(/src\/agents\.ts list --cwd/);
      expect(calls).toMatch(/src\/agents\.ts list --primary/);
      expect(calls).toMatch(/src\/cli\.ts sessions-resolve .* -- abc/);
      expect(calls).toContain("OMP:commit");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test(":handoff switches active OMP_ZSH_SESSION_ID to the new handoff session and remembers previous", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-handoff-"));
    const oldFile = join(root, "old.jsonl");
    const newFile = join(root, "new.jsonl");
    writeFileSync(oldFile, '{"type":"session","id":"sess-old-1"}\n', "utf8");
    writeFileSync(newFile, '{"type":"session","id":"sess-new-2"}\n', "utf8");
    try {
      const script = `
export OMP_ZSH_SESSION_ID="sess-old-1"
export OMP_ZSH_SESSION_FILE=${JSON.stringify(oldFile)}
export OMP_ZSH_BTW_ID="btw-old"
bun() {
  local sf=""
  while (( $# > 0 )); do
    if [[ "$1" == "--state-file" ]]; then
      sf="$2"
      shift 2
    else
      shift
    fi
  done
  if [[ -n "$sf" ]]; then
    cat > "$sf" <<'EOF'
OMP_ZSH_ACTION='handoff'
OMP_ZSH_SESSION_ID='sess-new-2'
OMP_ZSH_SESSION_FILE=${JSON.stringify(newFile)}
OMP_ZSH_MODEL='openai/gpt-5.4:high'
OMP_ZSH_SESSION_TITLE='Compacted Handoff'
EOF
  fi
  return 0
}
_omp_zsh_dispatch ':handoff focus on tests' 2>/dev/null
print -r -- "cur=$OMP_ZSH_SESSION_ID prev=$OMP_ZSH_PREV_SESSION_ID btw=$OMP_ZSH_BTW_ID"
`;
      const res = runZsh(script);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("Handed off to sess-new (openai/gpt-5.4:high): Compacted Handoff");
      expect(res.stdout).toContain("cur=sess-new-2 prev=sess-old-1 btw=");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
