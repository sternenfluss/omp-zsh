import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs as parseRunnerArgs } from "../src/runner.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const pluginPath = resolve(import.meta.dir, "../omp-zsh.plugin.zsh");

describe("Exit code propagation, multiline input, and large paste collapsing", () => {
  test("runner parseArgs parses --prompt-file", () => {
    const parsed = parseRunnerArgs(["--session", "s1", "--prompt-file", "/tmp/p.txt"]);
    expect(parsed.sessionId).toBe("s1");
    expect(parsed.promptFile).toBe("/tmp/p.txt");
    expect(parsed.prompt).toBe("");
  });

  test("large paste collapsing, single-pass expansion, path preservation, highlighting, and >32 KiB --prompt-file", () => {
    const dir = makeTempDir("omp-zsh-paste-");
    const logFile = join(dir, "runner.log");
    const fileA = join(dir, "a.ts");
    const fileB = join(dir, "b.ts");
    writeFileSync(fileA, "export const a = 1;\n");
    writeFileSync(fileB, "export const b = 2;\n");

    const script = `
source ${JSON.stringify(pluginPath)}

# Mock zle redisplay
zle() { return 0; }

# 1. Collapse 8-line paste on ':' line
BUFFER=": review "
LBUFFER=": review "
RBUFFER=""
big_lines=$'line1\\nline2\\nline3\\nline4\\nline5\\nline6\\nline7\\nline8'
_omp_zsh_insert_pasted_text "$big_lines"
print -r -- "MARKER1=$LBUFFER"

# 2. Collapse >400 char single-line paste on ':' line (containing literal [Paste #1, +8 lines])
BUFFER=": check "
LBUFFER=": check "
RBUFFER=""
long_line="[Paste #1, +8 lines] \${(l:420::x:)}"
_omp_zsh_insert_pasted_text "$long_line"
print -r -- "MARKER2=$LBUFFER"

# 3. Path list paste still rewrites to @path instead of collapsing
BUFFER=": inspect "
LBUFFER=": inspect "
RBUFFER=""
OMP_ZSH_PASTE_COLLAPSE_LINES=2
_omp_zsh_insert_pasted_text $'${fileA}\\n${fileB}'
print -r -- "PATH_REWRITE=$LBUFFER"
unset OMP_ZSH_PASTE_COLLAPSE_LINES

# 4. Single-pass expansion: #2 expands to literal "[Paste #1, +8 lines] xxx..." without re-expanding #1,
#    and unknown [Paste #99, +5 lines] stays literal
REPLY=""
_omp_zsh_expand_paste_markers ": A=[Paste #2, 441 chars] B=[Paste #1, +8 lines] C=[Paste #99, +5 lines]"
print -r -- "EXPAND_HAS_LITERAL_M1=\$([[ \"\$REPLY\" == *'A=[Paste #1, +8 lines] '* ]] && echo yes || echo no)"
print -r -- "EXPAND_HAS_LINE8=\$([[ \"\$REPLY\" == *'B=line1'*'line8'* ]] && echo yes || echo no)"
print -r -- "EXPAND_KEEPS_UNKNOWN=\$([[ \"\$REPLY\" == *'C=[Paste #99, +5 lines]'* ]] && echo yes || echo no)"

# 5. Syntax highlighting paints [Paste #1, +8 lines] with omp-paste-ref
typeset -gA ZSH_HIGHLIGHT_STYLES=(
  omp-prefix PREFIX
  omp-prompt PROMPT
  omp-paste-ref PASTE
  omp-file-ref FILE
  omp-inline-code CODE
)
BUFFER=": explain [Paste #1, +8 lines] and @src/app.ts"
region_highlight=()
_omp_zsh_highlight_paint
cleaned=("\${region_highlight[@]//, memo=zsh-syntax-highlighting/}")
print -r -- "HL=\${(j:, :)cleaned}"

# 6. >32 KiB prompt passes via --prompt-file instead of raw argv
bun() {
  if [[ "$1" == */src/runner.ts ]]; then
    local i pf=""
    for (( i=1; i <= $#; i++ )); do
      if [[ "\${@[i]}" == "--prompt-file" ]]; then
        pf="\${@[i+1]}"
      fi
    done
    if [[ -n "$pf" && -f "$pf" ]]; then
      local sz
      sz=\$(wc -c < "$pf")
      print -r -- "PROMPT_FILE_BYTES=\$((sz + 0))" > ${JSON.stringify(logFile)}
    else
      print -r -- "NO_PROMPT_FILE" > ${JSON.stringify(logFile)}
    fi
    return 0
  fi
  command bun "$@"
}
huge_prompt="\${(l:35000::z:)}"
_omp_zsh_run_prompt --no-term-context -- "$huge_prompt"
`;

    const res = Bun.spawnSync(["zsh", "-fc", script], { stdout: "pipe", stderr: "pipe" });
    expect(res.exitCode).toBe(0);
    const out = res.stdout.toString();
    expect(out).toContain("MARKER1=: review [Paste #1, +8 lines]");
    expect(out).toContain("MARKER2=: check [Paste #2, 441 chars]");
    expect(out).toContain(`PATH_REWRITE=: inspect @${fileA} @${fileB}`);
    expect(out).toContain("EXPAND_HAS_LITERAL_M1=yes");
    expect(out).toContain("EXPAND_HAS_LINE8=yes");
    expect(out).toContain("EXPAND_KEEPS_UNKNOWN=yes");
    expect(out).toContain("10 30 PASTE");
    expect(readFileSync(logFile, "utf8").trim()).toBe("PROMPT_FILE_BYTES=35000");
  });

  test("multiline widgets: Shift/Alt+Enter, Ctrl+J on ':' vs normal line, and trailing backslash continuation", () => {
    const script = `
source ${JSON.stringify(pluginPath)}

# Mock zle to record calls
Z_CALLED=""
zle() { Z_CALLED="$*"; return 0; }
_OMP_ZSH_ORIG_CTRLJ_WIDGET="accept-line"

# 1. _omp_zsh_newline_widget inserts newline
BUFFER=": line1"
LBUFFER=": line1"
RBUFFER=""
_omp_zsh_newline_widget
print -r -- "NL_COUNT=\$(print -rn -- \"\$LBUFFER\" | wc -l)"

# 2. _omp_zsh_ctrl_j_widget inserts newline on ':' line, delegates on normal line
BUFFER=": hello"
LBUFFER=": hello"
Z_CALLED=""
_omp_zsh_ctrl_j_widget
print -r -- "CJ_COLON_LINES=\$(print -rn -- \"\$LBUFFER\" | wc -l)|DELEGATED=\$Z_CALLED"

BUFFER="echo hi"
LBUFFER="echo hi"
Z_CALLED=""
_omp_zsh_ctrl_j_widget
print -r -- "CJ_NORMAL_DELEGATED=\$Z_CALLED"

# 3. Trailing single backslash + Enter continues on next line without submitting
CONTEXT="start"
BUFFER=': first line \\'
LBUFFER=': first line \\'
RBUFFER=""
Z_CALLED=""
_omp_zsh_accept_line
print -r -- "BS1_END=\$([[ \"\$LBUFFER\" == $': first line \\n' ]] && echo newline || echo other)|DELEGATED=\$Z_CALLED"

# 4. Trailing double backslash + Enter submits normally
CONTEXT="start"
BUFFER=': literal \\\\'
LBUFFER=': literal \\\\'
RBUFFER=""
Z_CALLED=""
_omp_zsh_accept_line
print -r -- "BS2_BUFFER=\$BUFFER|PENDING=\$_OMP_ZSH_PENDING_RAW"
`;

    const res = Bun.spawnSync(["zsh", "-fc", script], { stdout: "pipe", stderr: "pipe" });
    expect(res.exitCode).toBe(0);
    const out = res.stdout.toString();
    expect(out).toContain("NL_COUNT=1");
    expect(out).toContain("CJ_COLON_LINES=1|DELEGATED=");
    expect(out).toContain("CJ_NORMAL_DELEGATED=accept-line");
    expect(out).toContain("BS1_END=newline|DELEGATED=");
    expect(out).toContain("BS2_BUFFER=_omp_zsh_exec_pending|PENDING=: literal \\\\");
  });

  test("interactive PTY: exit status updates accurately after ':' turns (both 0 and non-0) and history excludes synthetic wrapper", () => {
    const dir = makeTempDir("omp-zsh-pty-rc-");
    const zdotdir = join(dir, "zdot");
    Bun.spawnSync(["mkdir", "-p", zdotdir]);
    writeFileSync(
      join(zdotdir, ".zshrc"),
      `
PROMPT='P> '
RPROMPT=''
STARSHIP_CMD_STATUS=0
prompt_starship_precmd() { STARSHIP_CMD_STATUS=$?; }
precmd_functions+=(prompt_starship_precmd)
source ${JSON.stringify(pluginPath)}
`,
    );

    const py = `
import os, pty, select, time
env = dict(os.environ, ZDOTDIR=${JSON.stringify(zdotdir)}, TERM="xterm-256color")
pid, fd = pty.fork()
if pid == 0:
    os.execvpe("zsh", ["zsh", "-i"], env)
buf = b""
def drain(t):
    global buf
    end = time.time() + t
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try:
                buf += os.read(fd, 8192)
            except OSError:
                break
drain(0.8)
# 1. Fail a command, then run :help (succeeds) -> $? and STARSHIP_CMD_STATUS must be 0
os.write(fd, b"false\\r")
drain(0.25)
os.write(fd, b":help\\r")
drain(0.5)
os.write(fd, b"echo AFTER_OK=$? S_OK=$STARSHIP_CMD_STATUS\\r")
drain(0.25)
# 2. Succeed a command, then run unknown :notacommand (fails) -> $? and STARSHIP_CMD_STATUS must be 1
os.write(fd, b"true\\r")
drain(0.25)
os.write(fd, b":notacommand\\r")
drain(0.4)
os.write(fd, b"echo AFTER_ERR=$? S_ERR=$STARSHIP_CMD_STATUS\\r")
drain(0.25)
# 3. History must contain :help and :notacommand, never _omp_zsh_exec_pending
os.write(fd, b"fc -l -n 1 | grep -c _omp_zsh_exec_pending | sed 's/^/HIST_SYNTH=/'\\r")
drain(0.25)
os.write(fd, b"echo TERM_CTX_COUNT=\${#_OMP_ZSH_TERM_COMMANDS[@]}\\r")
drain(0.25)
os.write(fd, b"exit\\r")
drain(0.25)
print(buf.decode("utf-8", "replace"))
`;

    const res = Bun.spawnSync(["python3", "-c", py], { stdout: "pipe", stderr: "pipe" });
    expect(res.exitCode).toBe(0);
    const out = res.stdout.toString();
    expect(out).toContain("AFTER_OK=0 S_OK=0");
    expect(out).toContain("AFTER_ERR=1 S_ERR=1");
    expect(out).toContain("HIST_SYNTH=0");
  });
});
