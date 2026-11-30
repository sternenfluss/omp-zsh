import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const plugin = resolve(import.meta.dir, "../omp-zsh.plugin.zsh");
function fixture(run: (root: string, env: NodeJS.ProcessEnv) => void) {
  const root = mkdtempSync(join(tmpdir(), "omp-settings-shell-"));
  const bin = join(root, "bin");
  const config = join(root, "agent config");
  mkdirSync(bin);
  mkdirSync(config);
  const omp = join(bin, "omp");
  writeFileSync(omp, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] !== 'config') process.exit(1);
if (args[1] === 'path') console.log(process.env.PI_CODING_AGENT_DIR);
else if (args[1] === 'list') {
  if (args.includes('--json')) console.log(JSON.stringify(args.some(x => x.startsWith('--scope')) ? {} : {'colorBlindMode':{value:false,type:'boolean',description:'Accessible diffs'}}));
  else console.log('[appearance]\\n  colorBlindMode = false (boolean)');
} else process.exit(1);
`);
  chmodSync(omp, 0o700);
  const env = { ...process.env, HOME: root, PI_CODING_AGENT_DIR: config, PATH: `${bin}:${process.env.PATH}`, TMPDIR: root, OMP_ZSH_SHOW_THINKING: "0" };
  try { run(root, env); } finally { rmSync(root, { recursive: true, force: true }); }
}
function zsh(script: string, env: NodeJS.ProcessEnv) {
  return spawnSync("zsh", ["-f", "-c", `source "$1"\n${script}`, "settings-test", plugin], { env, encoding: "utf8" });
}

describe("settings in the parent Zsh", () => {
  test("applies shell preferences immediately, preserves literal commands, and resets to unset", () => {
    fixture((root, env) => {
      const result = zsh(`
_omp_zsh_dispatch ':settings set OMP_ZSH_SHOW_THINKING true' || exit $?
print -r -- "thinking=$OMP_ZSH_SHOW_THINKING"
_omp_zsh_dispatch "$SET_COMMAND" || exit $?
print -r -- "command=$OMP_ZSH_TEST_CMD"
_omp_zsh_dispatch ':settings reset OMP_ZSH_SHOW_THINKING' || exit $?
print -r -- "present=\${+OMP_ZSH_SHOW_THINKING}"
`, { ...env, SET_COMMAND: `:config set OMP_ZSH_TEST_CMD "printf '%s' $(touch ${join(root, "must-not-exist")})"` });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("thinking=1");
      expect(result.stdout).toContain(`command=printf '%s' $(touch ${join(root, "must-not-exist")})`);
      expect(existsSync(join(root, "must-not-exist"))).toBe(false);
      expect(result.stdout).toContain("present=0");
    });
  });

  test("rejects invalid buffer sizes without changing the current shell", () => {
    fixture((_root, env) => {
      const result = zsh(`
export OMP_ZSH_TERM_BUFFER_SIZE=20
_omp_zsh_dispatch ':settings set OMP_ZSH_TERM_BUFFER_SIZE -1'
print -r -- "rc=$? size=$OMP_ZSH_TERM_BUFFER_SIZE"
`, env);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("rc=1 size=20");
    });
  });

  test("config-edit retains config.yaml and supports editor arguments and paths with spaces", () => {
    fixture((root, env) => {
      const config = join(env.PI_CODING_AGENT_DIR!, "config.yaml");
      writeFileSync(config, "# existing configuration\n");
      const editor = join(root, "editor tool");
      writeFileSync(editor, '#!/bin/sh\n[ "$1" = "--from-settings" ] || exit 2\nprintf "colorBlindMode: true\\n" >> "$2"\n');
      chmodSync(editor, 0o700);
      const result = zsh("_omp_zsh_dispatch ':ce'", { ...env, VISUAL: `'${editor}' --from-settings` });
      expect(result.status).toBe(0);
      expect(readFileSync(config, "utf8")).toBe("# existing configuration\ncolorBlindMode: true\n");
    });
  });

  test(":help aligns every command description to a uniform column without tabs", () => {
    fixture((_root, env) => {
      const result = zsh("_omp_zsh_print_help", env);
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain("\t");
      const cmdLines = result.stdout
        .split("\n")
        .filter((line) => line.startsWith("  :"));
      expect(cmdLines.length).toBeGreaterThan(50);
      const goalLine = cmdLines.find((line) => line.includes(":goal "))!;
      const todoLine = cmdLines.find((line) => line.includes(":todo "))!;
      const dirsLine = cmdLines.find((line) => line.includes(":dirs "))!;
      const exportLine = cmdLines.find((line) => line.includes(":export "))!;
      const descStart = goalLine.indexOf("Foreground autonomous");
      expect(descStart).toBeGreaterThan(30);
      expect(todoLine.indexOf("Interactive fzf task board")).toBe(descStart);
      expect(dirsLine.indexOf("Manage extra workspace")).toBe(descStart);
      expect(exportLine.indexOf("Export active session")).toBe(descStart);
    });
  });
});
