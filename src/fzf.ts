import { spawnSync } from "node:child_process";

export const FZF_BASE_ARGS = ["--ansi", "--layout=reverse", "--border=rounded"] as const;

export function shQuote(val: string): string {
  return `'${val.replace(/'/g, "'\\''")}'`;
}

export function hasFzf(): boolean {
  return Boolean(Bun.which("fzf"));
}

/**
 * Checks whether an interactive `fzf` session should open.
 * By default requires `stdout` to be a TTY (so `$(cmd)` pipelines get clean non-TTY fallback).
 * Pass `allowPipedStdout: true` only when the caller intentionally captures stdout from the picker
 * (e.g. `:local` returning a chosen file path to Zsh).
 */
export function canUseInteractiveFzf(opts?: { allowPipedStdout?: boolean }): boolean {
  if (!hasFzf()) return false;
  if (opts?.allowPipedStdout) {
    return Boolean(process.stderr.isTTY);
  }
  return Boolean(process.stdout.isTTY);
}

export interface RunFzfResult {
  code: number;
  stdout: string;
}

export function runFzf(
  lines: string[],
  extraArgs: string[],
  opts?: { cwd?: string },
): RunFzfResult {
  const fzfPath = Bun.which("fzf");
  if (!fzfPath) {
    return { code: 127, stdout: "" };
  }
  const res = spawnSync(fzfPath, extraArgs, {
    cwd: opts?.cwd,
    input: lines.join("\n") + (lines.length ? "\n" : ""),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"],
  });
  if (res.error) {
    return { code: 127, stdout: "" };
  }
  return {
    code: res.status ?? (res.signal === "SIGINT" ? 130 : 1),
    stdout: res.stdout ?? "",
  };
}
