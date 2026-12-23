import { expect, test } from "bun:test";
import { resolve } from "node:path";

const editor = resolve(import.meta.dir, "../src/next/predict-editor.zsh");
function shell(script: string, lines: string[] = []) {
  const p = Bun.spawnSync(["zsh", "-fc", `source "$1" || exit 1
    CONTEXT=start
    ${script}`, "predict-test", editor], {
    env: { PATH: process.env.PATH, LANG: "C.UTF-8", TERM: "xterm-256color" },
    stdin: Buffer.from(lines.map(s => s + "\0").join("")), stdout: "pipe", stderr: "pipe",
  });
  expect(p.stderr.toString()).toBe("");
  expect(p.exitCode).toBe(0);
  return p.stdout.toString().split("\0").slice(0, -1);
}

const candidates = `while IFS= read -rd '' line; do
  if _omp_zsh_predict_candidate "$line"; then print -rN -- "$reply[1]:$reply[2]"; fi
  done`;

test("word and next opt-ins are independent and keep the exact editable body", () => {
  const drafts = [":", ": ", ":  ", ": 日本語 ", ":>do more", ":; ask", ":;", ":run whoami", ":!date", "::log", "echo : hi", ": hi\nthere", ": " + "x".repeat(640)];
  expect(shell(candidates, drafts)).toEqual([]);
  expect(shell(`OMP_ZSH_PREDICT_NEXT=1; ${candidates}`, drafts)).toEqual(["next:"]);
  expect(shell(`OMP_ZSH_PREDICT_WORD=1; ${candidates}`, drafts)).toEqual(["word:日本語 ", "word:do more", "word:ask"]);
});

test("only ambiguous prose reaches intent; known commands, paths, shell syntax and secrets stay local", () => {
  const drafts = ["aliasword status", "localword help", "cd somewhere", "env info", "./localword foo", "why /tmp", "FOO=bar why", " why now", "why --now", "why $(false)", "why a;b", "why a|b", "why *", "why? now", "why\nnow", "why\tnow", "my PASSWORD here", "use bearer credentials", "my api key", "randomword abcdefghijklmnopqrstuvwxyz", "singleword", "why is this slow"];
  expect(shell(`OMP_ZSH_INTENT_MODEL=local/model
    alias aliasword='echo ok'
    localword() { return 0; }
    ${candidates}`, drafts)).toEqual(["intent:why is this slow"]);
});

test("late replies, cursor motion and other plugins' ghost text cannot claim a draft", () => {
  expect(shell(`_OMP_ZSH_PREDICT_KIND=word _OMP_ZSH_PREDICT_REV=3
    BUFFER=': hi' _OMP_ZSH_PREDICT_BUFFER=': hi' CURSOR=4
    region_highlight=('0 1 bold memo=other')
    _omp_zsh_predict_show 2 'stale' && exit 1
    CURSOR=2
    _omp_zsh_predict_show 3 'midline' && exit 1
    CURSOR=4 BUFFER=': ho'
    _omp_zsh_predict_show 3 'other draft' && exit 1
    BUFFER=': hi' POSTDISPLAY='history'
    _omp_zsh_predict_show 3 'override' && exit 1
    print -rN -- "$POSTDISPLAY"
    POSTDISPLAY=''
    _omp_zsh_predict_show 3 ' there' || exit 1
    _omp_zsh_predict_paint
    print -rN -- "$POSTDISPLAY"
    POSTDISPLAY='new history'
    _omp_zsh_predict_clear
    print -rN -- "$POSTDISPLAY" "$region_highlight[@]"`)).toEqual(["history", " there", "new history", "0 1 bold memo=other"]);
});

test("intent is a non-insertable hint until explicit acceptance, and only the prefix can be inserted", () => {
  expect(shell(`_OMP_ZSH_PREDICT_KIND=intent _OMP_ZSH_PREDICT_REV=8
    BUFFER='why now' _OMP_ZSH_PREDICT_BUFFER='why now' CURSOR=7
    _omp_zsh_predict_show 8 'run this' && exit 1
    _omp_zsh_predict_show 8 ': ' || exit 1
    print -rN -- "$BUFFER" "$POSTDISPLAY"
    _omp_zsh_predict_accept
    print -rN -- "$BUFFER" "$CURSOR"`)).toEqual(["why now", "", ": why now", "9"]);
});
