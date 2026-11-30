#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { shQuote } from "./fzf.ts";
import { splitModelSpec } from "./models.ts";
import { resolveConfigPath } from "./session.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2;38;5;245m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const MAX_COMMIT_DIFF_BYTES = 24 * 1024;

export interface GitRepoInfo {
  root: string;
  gitDir: string;
  head: string;
}

export interface GitSnapshotResult {
  root: string;
  tree: string;
  head: string;
}

export interface CommitPreviewContext {
  diff: string;
  stat: string;
  stagedOnly: boolean;
  hasUntracked: boolean;
  untrackedFiles: string[];
}

export interface UndoDeps {
  isTTY?: boolean;
  confirm?: (question: string) => boolean;
}

function writeVars(stateFile: string | undefined, vars: Record<string, string | undefined>): void {
  if (!stateFile) return;
  const lines: string[] = [];
  for (const [k, v] of Object.entries(vars)) {
    if (v !== undefined) {
      lines.push(`${k}=${shQuote(v)}`);
    }
  }
  writeFileSync(stateFile, lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
}

function runGit(
  args: string[],
  cwd: string,
  extraEnv?: Record<string, string>,
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: res.status ?? 1,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
  };
}

export function resolveGitRepo(cwd: string): GitRepoInfo | null {
  const top = runGit(["rev-parse", "--show-toplevel"], cwd);
  if (top.status !== 0 || !top.stdout.trim()) return null;
  const gd = runGit(["rev-parse", "--absolute-git-dir"], cwd);
  if (gd.status !== 0 || !gd.stdout.trim()) return null;
  const headRes = runGit(["rev-parse", "HEAD"], cwd);
  return {
    root: top.stdout.trim(),
    gitDir: gd.stdout.trim(),
    head: headRes.status === 0 ? headRes.stdout.trim() : "",
  };
}

/**
 * Captures a complete working-tree snapshot (tracked + untracked files) as a Git tree OID
 * using a temporary GIT_INDEX_FILE. Leaves the real index, working tree, stash list, and
 * reflog completely untouched.
 */
export function captureWorktreeTree(repo: GitRepoInfo): string | null {
  const tmpDir = mkdtempSync(join(tmpdir(), "omp-zsh-git-idx-"));
  const tmpIndex = join(tmpDir, "index");
  try {
    const realIndex = join(repo.gitDir, "index");
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, tmpIndex);
    }
    const env = { GIT_INDEX_FILE: tmpIndex, GIT_WORK_TREE: repo.root };
    const addRes = runGit(["add", "-A"], repo.root, env);
    if (addRes.status !== 0) return null;
    const treeRes = runGit(["write-tree"], repo.root, env);
    if (treeRes.status !== 0 || !treeRes.stdout.trim()) return null;
    return treeRes.stdout.trim();
  } catch {
    return null;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function captureSnapshot(cwd: string): GitSnapshotResult | null {
  const repo = resolveGitRepo(cwd);
  if (!repo) return null;
  const tree = captureWorktreeTree(repo);
  if (!tree) return null;
  return { root: repo.root, tree, head: repo.head };
}

function isSameRepo(repoRoot: string, recordedRoot: string | undefined): boolean {
  if (!recordedRoot?.trim()) return false;
  return resolve(repoRoot) === resolve(recordedRoot.trim());
}

function readTtyConfirm(question: string): boolean {
  process.stderr.write(question);
  let fd: number | null = null;
  try {
    fd = openSync("/dev/tty", "r");
    const buf = Buffer.alloc(1);
    const bytes: number[] = [];
    while (true) {
      const n = readSync(fd, buf, 0, 1, null);
      if (n <= 0) break;
      if (buf[0] === 0x0a) break;
      if (buf[0] !== 0x0d) bytes.push(buf[0]);
    }
    const ans = Buffer.from(bytes).toString("utf8").trim().toLowerCase();
    return ans === "y" || ans === "yes";
  } catch {
    process.stderr.write("\n");
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function writeDiffWithPager(diffText: string, isTTY: boolean): void {
  if (!diffText) return;
  if (!isTTY) {
    process.stdout.write(diffText);
    return;
  }

  if (Bun.which("delta")) {
    const res = spawnSync("delta", ["--paging=auto"], {
      input: diffText,
      stdio: ["pipe", "inherit", "inherit"],
    });
    if (!res.error) return;
  }

  const lineCount = diffText.split("\n").length;
  const rows = process.stdout.rows || 40;
  if (lineCount > Math.max(12, rows - 3)) {
    const pagerCmd = (process.env.PAGER || "").trim();
    if (pagerCmd) {
      const parts = pagerCmd.split(/\s+/).filter(Boolean);
      const res = spawnSync(parts[0], parts.slice(1), {
        input: diffText,
        stdio: ["pipe", "inherit", "inherit"],
      });
      if (!res.error) return;
    } else if (Bun.which("less")) {
      const res = spawnSync("less", ["-FRX"], {
        input: diffText,
        stdio: ["pipe", "inherit", "inherit"],
      });
      if (!res.error) return;
    }
  }

  process.stdout.write(diffText);
}

/**
 * Restores working-tree files so they match `targetTree` relative to `currentTree`:
 * - removes files added in `currentTree` that did not exist in `targetTree`
 * - restores files modified/deleted/type-changed from `targetTree` without leaving them staged
 */
export function restoreWorktreeToTree(
  repo: GitRepoInfo,
  targetTree: string,
  currentTree: string,
): { restored: number; removed: number; error?: string } {
  const addedRes = runGit(
    ["diff", "--name-only", "-z", "--diff-filter=A", targetTree, currentTree],
    repo.root,
  );
  if (addedRes.status !== 0) {
    return { restored: 0, removed: 0, error: addedRes.stderr.trim() || "Failed to diff added files." };
  }
  const changedRes = runGit(
    ["diff", "--name-only", "-z", "--diff-filter=MDTCR", targetTree, currentTree],
    repo.root,
  );
  if (changedRes.status !== 0) {
    return { restored: 0, removed: 0, error: changedRes.stderr.trim() || "Failed to diff changed files." };
  }

  const addedFiles = addedRes.stdout.split("\0").filter(Boolean);
  const changedFiles = changedRes.stdout.split("\0").filter(Boolean);

  let removed = 0;
  for (const rel of addedFiles) {
    const full = resolve(repo.root, rel);
    if (!full.startsWith(`${repo.root}/`) && full !== repo.root) continue;
    try {
      rmSync(full, { recursive: true, force: true });
      removed++;
    } catch (err) {
      return {
        restored: 0,
        removed,
        error: `Failed to remove ${rel}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (changedFiles.length > 0) {
    const coRes = runGit(["checkout", targetTree, "--", ...changedFiles], repo.root);
    if (coRes.status !== 0) {
      return { restored: 0, removed, error: coRes.stderr.trim() || "git checkout failed." };
    }
    // Keep restored files in the working tree without leaving them staged if HEAD exists
    if (repo.head) {
      runGit(["reset", "-q", "HEAD", "--", ...changedFiles], repo.root);
    }
  }

  return { restored: changedFiles.length, removed };
}

export function cleanCommitMessage(raw: string): string {
  let text = raw.replace(/\r\n/g, "\n").trim();
  if (!text) return "";

  const fenceMatch = text.match(/```(?:[a-zA-Z0-9_-]+)?\s*\n([\s\S]*?)```/);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }

  const lines = text
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l, idx, arr) => !(idx === 0 && !l.trim()) && !(idx === arr.length - 1 && !l.trim()));

  while (lines.length > 0) {
    const first = lines[0].trim();
    if (/^(?:commit message|suggested commit message|here is.*?):?\s*$/i.test(first)) {
      lines.shift();
      while (lines.length > 0 && !lines[0].trim()) lines.shift();
      continue;
    }
    break;
  }

  let joined = lines.join("\n").trim();
  if (
    (joined.startsWith('"') && joined.endsWith('"') && joined.indexOf('"', 1) === joined.length - 1) ||
    (joined.startsWith("'") && joined.endsWith("'") && joined.indexOf("'", 1) === joined.length - 1) ||
    (joined.startsWith("`") && joined.endsWith("`") && joined.indexOf("`", 1) === joined.length - 1)
  ) {
    joined = joined.slice(1, -1).trim();
  }
  return joined;
}

export function formatGitCommitCommand(
  message: string,
  opts: { stagedOnly: boolean; hasUntracked: boolean },
): string {
  const cleaned = cleanCommitMessage(message);
  if (!cleaned) return "";

  const paragraphs = cleaned
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  const subject = (paragraphs[0] ?? cleaned).split("\n")[0].trim();
  const bodyLines = paragraphs.slice(1);
  const firstExtra = (paragraphs[0] ?? "").split("\n").slice(1).join("\n").trim();
  if (firstExtra) bodyLines.unshift(firstExtra);

  const mArgs = [`-m ${shQuote(subject)}`];
  if (bodyLines.length > 0) {
    mArgs.push(`-m ${shQuote(bodyLines.join("\n\n"))}`);
  }

  if (opts.stagedOnly) {
    return `git commit ${mArgs.join(" ")}`;
  }
  if (opts.hasUntracked) {
    return `git add -A && git commit ${mArgs.join(" ")}`;
  }
  return `git commit -a ${mArgs.join(" ")}`;
}

export function readConfigCommitOrSmolModel(cwd: string): string | undefined {
  for (const scope of ["project", "global"] as const) {
    const cfgPath = resolveConfigPath(scope, cwd);
    if (!existsSync(cfgPath)) continue;
    try {
      const content = readFileSync(cfgPath, "utf8");
      const lines = content.split(/\r?\n/);
      let inModelRoles = false;
      const roles: Record<string, string> = {};
      for (const line of lines) {
        if (/^modelRoles\s*:/.test(line)) {
          inModelRoles = true;
          continue;
        }
        if (inModelRoles) {
          if (/^\S/.test(line) && !line.trimStart().startsWith("#")) {
            inModelRoles = false;
            continue;
          }
          const m = line.match(/^\s+(commit|smol)\s*:\s*(.+?)\s*$/);
          if (m) {
            const val = m[2].replace(/^['"]|['"]$/g, "").trim();
            if (val && !val.startsWith("#")) roles[m[1]] = val;
          }
        }
      }
      if (roles.commit) return roles.commit;
      if (roles.smol) return roles.smol;
    } catch {
      // ignore unreadable config
    }
  }
  return undefined;
}

export function buildCommitPreviewOmpArgs(
  ctx: CommitPreviewContext,
  opts: { userContext?: string; model?: string } = {},
): string[] {
  const systemPrompt = [
    "You are a git commit message generator.",
    "Output ONLY the commit message text (Conventional Commits format: `type: concise imperative subject`, max 72 chars on the first line).",
    "Optional short bulleted body separated by a blank line only if the diff spans multiple distinct changes.",
    "No markdown code fences, no quotes around the message, no preamble, no explanation.",
  ].join(" ");

  const rawModel = opts.model?.trim();
  const parsedModel = rawModel ? splitModelSpec(rawModel) : null;
  const thinking = parsedModel?.thinking ?? "off";

  const args = [
    "omp",
    "-p",
    "--no-session",
    "--no-tools",
    "--no-extensions",
    "--no-skills",
    "--no-rules",
    "--no-context-files",
    "--thinking",
    thinking,
    "--system-prompt",
    systemPrompt,
  ];
  if (parsedModel?.model) {
    args.push("--model", parsedModel.model);
  }

  let diffText = ctx.diff;
  if (Buffer.byteLength(diffText, "utf8") > MAX_COMMIT_DIFF_BYTES) {
    diffText = `${diffText.slice(0, MAX_COMMIT_DIFF_BYTES)}\n... [diff truncated]`;
  }

  const sections: string[] = [];
  if (opts.userContext?.trim()) {
    sections.push(`Additional context from user:\n${opts.userContext.trim()}`);
  }
  if (ctx.stat.trim()) {
    sections.push(`Diff stat:\n${ctx.stat.trim()}`);
  }
  if (ctx.untrackedFiles.length > 0 && !ctx.stagedOnly) {
    sections.push(`Untracked files:\n${ctx.untrackedFiles.slice(0, 40).join("\n")}`);
  }
  if (diffText.trim()) {
    sections.push(`Diff:\n${diffText.trim()}`);
  }

  args.push("--", sections.join("\n\n"));
  return args;
}

function collectCommitPreviewContext(
  repo: GitRepoInfo,
  opts: { forceStaged: boolean; forceAll: boolean },
): CommitPreviewContext | null {
  const hasStaged = runGit(["diff", "--cached", "--quiet"], repo.root).status === 1;
  const untrackedRes = runGit(["ls-files", "--others", "--exclude-standard"], repo.root);
  const untrackedFiles = untrackedRes.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  if (opts.forceStaged || (hasStaged && !opts.forceAll)) {
    const stat = runGit(["diff", "--cached", "--stat"], repo.root).stdout;
    const diff = runGit(["diff", "--cached"], repo.root).stdout;
    if (!diff.trim() && !stat.trim()) return null;
    return { diff, stat, stagedOnly: true, hasUntracked: false, untrackedFiles: [] };
  }

  const baseArgs = repo.head ? ["HEAD"] : [];
  const stat = runGit(["diff", ...baseArgs, "--stat"], repo.root).stdout;
  const diff = runGit(["diff", ...baseArgs], repo.root).stdout;
  if (!diff.trim() && !stat.trim() && untrackedFiles.length === 0) return null;
  return {
    diff,
    stat,
    stagedOnly: false,
    hasUntracked: untrackedFiles.length > 0,
    untrackedFiles,
  };
}

class Spinner {
  private timer: ReturnType<typeof setInterval> | undefined;
  private frame = 0;
  private active = false;

  constructor(private readonly enabled: boolean) {}

  start(label: string): void {
    if (!this.enabled) return;
    this.active = true;
    this.render(label);
    this.timer = setInterval(() => {
      this.frame = (this.frame + 1) % SPINNER_FRAMES.length;
      this.render(label);
    }, 80);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.enabled && this.active) {
      process.stderr.write("\r\x1b[2K");
    }
    this.active = false;
  }

  private render(label: string): void {
    process.stderr.write(`\r\x1b[2K${DIM}${SPINNER_FRAMES[this.frame]} ${label}${RESET}`);
  }
}

function parseFlags(argv: string[]): { flags: Record<string, string | boolean>; positional: string[] } {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  let afterDash = false;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (afterDash) {
      positional.push(tok);
      continue;
    }
    if (tok === "--") {
      afterDash = true;
    } else if (
      tok === "--cwd" ||
      tok === "--turn-tree" ||
      tok === "--turn-root" ||
      tok === "--redo-tree" ||
      tok === "--redo-root" ||
      tok === "--last-commit" ||
      tok === "--state-file" ||
      tok === "--model"
    ) {
      if (i + 1 < argv.length) flags[tok] = argv[++i];
    } else if (tok === "--staged" || tok === "-s" || tok === "--all" || tok === "-a" || tok === "--yes" || tok === "-y") {
      flags[tok] = true;
    } else {
      positional.push(tok);
    }
  }
  return { flags, positional };
}

function strFlag(flags: Record<string, string | boolean>, key: string): string {
  const v = flags[key];
  return typeof v === "string" ? v : "";
}

export function cmdSnapshot(argv: string[]): number {
  const { flags } = parseFlags(argv);
  const cwd = strFlag(flags, "--cwd") || process.cwd();
  const stateFile = strFlag(flags, "--state-file");
  const snap = captureSnapshot(cwd);
  if (!snap) return 0;
  if (stateFile) {
    writeVars(stateFile, {
      OMP_ZSH_LAST_TURN_ROOT: snap.root,
      OMP_ZSH_LAST_TURN_TREE: snap.tree,
      OMP_ZSH_LAST_TURN_HEAD: snap.head,
    });
  } else {
    process.stdout.write(`${snap.root}\t${snap.tree}\t${snap.head}\n`);
  }
  return 0;
}

export function cmdDiff(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const cwd = strFlag(flags, "--cwd") || process.cwd();
  const turnTree = strFlag(flags, "--turn-tree");
  const turnRoot = strFlag(flags, "--turn-root");
  const isTTY = Boolean(process.stdout.isTTY);
  const colorFlag = isTTY && !Bun.which("delta") ? "--color=always" : "--color=never";

  const repo = resolveGitRepo(cwd);
  if (!repo) {
    process.stderr.write(`${RED}Not inside a git repository.${RESET}\n`);
    return 1;
  }

  const first = positional[0] ?? "";
  const rest = positional.slice(1);

  if (first === "turn" || first === "last" || first === "--turn") {
    if (!turnTree || !isSameRepo(repo.root, turnRoot)) {
      process.stderr.write(`${DIM}No last-turn snapshot recorded for this repository yet.${RESET}\n`);
      return 0;
    }
    const curTree = captureWorktreeTree(repo);
    if (!curTree) {
      process.stderr.write(`${RED}Failed to snapshot current working tree.${RESET}\n`);
      return 1;
    }
    const res = runGit(["diff", colorFlag, turnTree, curTree, ...rest], repo.root);
    if (res.status !== 0) {
      process.stderr.write(`${RED}${res.stderr.trim() || "git diff failed"}${RESET}\n`);
      return res.status;
    }
    if (!res.stdout.trim()) {
      process.stderr.write(`${DIM}No changes since last agent turn.${RESET}\n`);
      return 0;
    }
    writeDiffWithPager(res.stdout, isTTY);
    return 0;
  }

  if (first === "staged" || first === "--staged" || first === "--cached" || first === "-s" || flags["--staged"] || flags["-s"]) {
    const extra = first === "staged" || first === "--staged" || first === "--cached" || first === "-s" ? rest : positional;
    const res = runGit(["diff", colorFlag, "--cached", ...extra], cwd);
    if (res.status !== 0) {
      process.stderr.write(`${RED}${res.stderr.trim() || "git diff --cached failed"}${RESET}\n`);
      return res.status;
    }
    if (!res.stdout.trim()) {
      process.stderr.write(`${DIM}No staged changes.${RESET}\n`);
      return 0;
    }
    writeDiffWithPager(res.stdout, isTTY);
    return 0;
  }

  if (first === "stat" || first === "--stat") {
    const base = repo.head ? ["HEAD"] : [];
    const statRes = runGit(["diff", colorFlag, "--stat", ...base, ...rest], cwd);
    const stRes = runGit(["status", "-sb"], cwd);
    if (stRes.stdout.trim()) process.stdout.write(stRes.stdout);
    if (statRes.stdout.trim()) process.stdout.write(statRes.stdout);
    if (turnTree && isSameRepo(repo.root, turnRoot)) {
      const curTree = captureWorktreeTree(repo);
      if (curTree) {
        const turnStat = runGit(["diff", colorFlag, "--stat", turnTree, curTree], repo.root);
        if (turnStat.stdout.trim()) {
          process.stdout.write(`\n${CYAN}Last turn:${RESET}\n${turnStat.stdout}`);
        }
      }
    }
    return 0;
  }

  if (positional.length === 0) {
    const base = repo.head ? ["HEAD"] : [];
    const res = runGit(["diff", colorFlag, ...base], cwd);
    const untracked = runGit(["ls-files", "--others", "--exclude-standard"], cwd).stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!res.stdout.trim() && untracked.length === 0) {
      process.stderr.write(`${DIM}Working tree clean.${RESET}\n`);
      return 0;
    }
    let out = res.stdout;
    if (untracked.length > 0) {
      const hdr = isTTY ? `${YELLOW}Untracked files (${untracked.length}):${RESET}` : `Untracked files (${untracked.length}):`;
      out += `${out && !out.endsWith("\n") ? "\n" : ""}${out ? "\n" : ""}${hdr}\n${untracked.map((f) => `  ?? ${f}`).join("\n")}\n`;
    }
    writeDiffWithPager(out, isTTY);
    return 0;
  }

  const res = runGit(["diff", colorFlag, ...positional], cwd);
  if (res.status !== 0) {
    process.stderr.write(`${RED}${res.stderr.trim() || "git diff failed"}${RESET}\n`);
    return res.status;
  }
  if (!res.stdout.trim()) {
    process.stderr.write(`${DIM}No diff output.${RESET}\n`);
    return 0;
  }
  writeDiffWithPager(res.stdout, isTTY);
  return 0;
}

export function cmdStatus(argv: string[]): number {
  const { flags } = parseFlags(argv);
  const cwd = strFlag(flags, "--cwd") || process.cwd();
  const turnTree = strFlag(flags, "--turn-tree");
  const turnRoot = strFlag(flags, "--turn-root");
  const lastCommit = strFlag(flags, "--last-commit");
  const useColor = Boolean(process.stdout.isTTY);

  const repo = resolveGitRepo(cwd);
  if (!repo) {
    process.stderr.write(`${RED}Not inside a git repository.${RESET}\n`);
    return 1;
  }

  const branchRes = runGit(["status", "-sb", "--porcelain=v1"], repo.root);
  const lines = branchRes.stdout.replace(/\r?\n$/, "").split("\n").filter(Boolean);
  const branchLine = (lines[0] ?? "").replace(/^##\s*/, "");
  const fileLines = lines.slice(1);

  const headInfo = repo.head
    ? runGit(["log", "-1", "--format=%h %s"], repo.root).stdout.trim()
    : "(no commits yet)";
  const lastTag = lastCommit && repo.head === lastCommit ? (useColor ? ` ${CYAN}[last :commit]${RESET}` : " [last :commit]") : "";

  const turnTouched = new Set<string>();
  if (turnTree && isSameRepo(repo.root, turnRoot)) {
    const curTree = captureWorktreeTree(repo);
    if (curTree) {
      const diffNames = runGit(["diff", "--name-only", "-z", turnTree, curTree], repo.root).stdout;
      for (const f of diffNames.split("\0").filter(Boolean)) turnTouched.add(f);
    }
  }

  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  for (const l of fileLines) {
    const x = l[0] ?? " ";
    const y = l[1] ?? " ";
    if (x === "?" && y === "?") {
      untracked++;
    } else {
      if (x !== " ") staged++;
      if (y !== " ") unstaged++;
    }
  }

  const c = (s: string, code: string) => (useColor ? `${code}${s}${RESET}` : s);
  process.stdout.write(`${c(branchLine || "HEAD", BOLD)}  ${c(headInfo, DIM)}${lastTag}\n`);

  if (fileLines.length === 0) {
    process.stdout.write(`${c("Working tree clean.", DIM)}\n`);
    return 0;
  }

  const counts: string[] = [];
  if (staged > 0) counts.push(c(`${staged} staged`, GREEN));
  if (unstaged > 0) counts.push(c(`${unstaged} modified`, YELLOW));
  if (untracked > 0) counts.push(c(`${untracked} untracked`, DIM));
  if (turnTouched.size > 0) counts.push(c(`${turnTouched.size} from last turn (*)`, CYAN));
  process.stdout.write(`${counts.join(" · ")}\n`);

  for (const l of fileLines.slice(0, 40)) {
    const code = l.slice(0, 2);
    const filePart = l.slice(3);
    const arrowIdx = filePart.indexOf(" -> ");
    const relPath = arrowIdx === -1 ? filePart : filePart.slice(arrowIdx + 4);
    const mark = turnTouched.has(relPath) ? c("*", CYAN) : " ";
    const codeColor = code === "??" ? DIM : code[0] !== " " && code[1] === " " ? GREEN : YELLOW;
    process.stdout.write(`  ${mark} ${c(code, codeColor)} ${filePart}\n`);
  }
  if (fileLines.length > 40) {
    process.stdout.write(`  ${c(`… and ${fileLines.length - 40} more`, DIM)}\n`);
  }
  return 0;
}

export async function cmdCommitPreview(argv: string[]): Promise<number> {
  const { flags, positional } = parseFlags(argv);
  const cwd = strFlag(flags, "--cwd") || process.cwd();
  const explicitModel = strFlag(flags, "--model");
  const forceStaged = Boolean(flags["--staged"] || flags["-s"]);
  const forceAll = Boolean(flags["--all"] || flags["-a"]);
  const userContext = positional.join(" ").trim();

  const repo = resolveGitRepo(cwd);
  if (!repo) {
    process.stderr.write(`${RED}Not inside a git repository.${RESET}\n`);
    return 1;
  }

  const ctx = collectCommitPreviewContext(repo, { forceStaged, forceAll });
  if (!ctx) {
    process.stderr.write(`${DIM}Nothing to commit (working tree clean).${RESET}\n`);
    return 1;
  }

  const scopeLabel = ctx.stagedOnly ? "staged changes" : ctx.hasUntracked ? "all changes + untracked" : "tracked changes";
  if (ctx.stat.trim()) {
    process.stderr.write(`${DIM}Commit preview (${scopeLabel}):${RESET}\n${ctx.stat.trimEnd()}\n`);
  } else {
    process.stderr.write(`${DIM}Commit preview (${scopeLabel}, ${ctx.untrackedFiles.length} untracked file(s))${RESET}\n`);
  }

  const model = explicitModel || readConfigCommitOrSmolModel(repo.root);
  const ompArgs = buildCommitPreviewOmpArgs(ctx, { userContext, model });

  const spinner = new Spinner(Boolean(process.stderr.isTTY));
  spinner.start("Generating commit message…");

  let stdoutText = "";
  let stderrText = "";
  let exitCode = 1;
  try {
    const proc = Bun.spawn(ompArgs, {
      cwd: repo.root,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    stdoutText = out;
    stderrText = err;
    exitCode = code;
  } catch (err) {
    spinner.stop();
    process.stderr.write(`${RED}Failed to run omp: ${err instanceof Error ? err.message : String(err)}${RESET}\n`);
    return 1;
  }
  spinner.stop();

  if (exitCode !== 0) {
    process.stderr.write(`${RED}${stderrText.trim() || `omp exited with status ${exitCode}`}${RESET}\n`);
    return exitCode;
  }

  const cmd = formatGitCommitCommand(stdoutText, {
    stagedOnly: ctx.stagedOnly,
    hasUntracked: ctx.hasUntracked,
  });
  if (!cmd) {
    process.stderr.write(`${RED}Model returned an empty commit message.${RESET}\n`);
    return 1;
  }

  process.stdout.write(`${cmd}\n`);
  return 0;
}

export function cmdUndo(argv: string[], deps: UndoDeps = {}): number {
  const { flags, positional } = parseFlags(argv);
  const cwd = strFlag(flags, "--cwd") || process.cwd();
  const lastCommit = strFlag(flags, "--last-commit");
  const turnTree = strFlag(flags, "--turn-tree");
  const turnRoot = strFlag(flags, "--turn-root");
  const redoTree = strFlag(flags, "--redo-tree");
  const redoRoot = strFlag(flags, "--redo-root");
  const stateFile = strFlag(flags, "--state-file");
  const yes = Boolean(flags["--yes"] || flags["-y"]);
  const isTTY = deps.isTTY ?? Boolean(process.stderr.isTTY);
  const confirmFn = deps.confirm ?? readTtyConfirm;

  const repo = resolveGitRepo(cwd);
  if (!repo) {
    process.stderr.write(`${RED}Not inside a git repository.${RESET}\n`);
    return 1;
  }

  let target = positional[0] ?? "";
  if (!target) {
    if (lastCommit && repo.head === lastCommit) {
      target = "commit";
    } else if (turnTree && isSameRepo(repo.root, turnRoot)) {
      target = "turn";
    } else {
      process.stderr.write(
        `${DIM}Nothing tracked to undo in this repo. Use ':undo commit', ':undo turn', ':undo <file>', or ':undo redo'.${RESET}\n`,
      );
      return 1;
    }
  }

  if (target === "commit") {
    if (!repo.head) {
      process.stderr.write(`${RED}No commits to undo.${RESET}\n`);
      return 1;
    }
    const parentCheck = runGit(["rev-parse", "--verify", "HEAD~1"], repo.root);
    if (parentCheck.status !== 0) {
      process.stderr.write(`${RED}Cannot soft-reset the root commit (no HEAD~1).${RESET}\n`);
      return 1;
    }
    const shortSha = runGit(["rev-parse", "--short", "HEAD"], repo.root).stdout.trim();
    const subject = runGit(["log", "-1", "--format=%s"], repo.root).stdout.trim();
    const stat = runGit(["log", "-1", "--stat"], repo.root).stdout.trimEnd();
    if (stat) process.stderr.write(`\n${stat}\n\n`);

    if (!lastCommit || lastCommit !== repo.head) {
      process.stderr.write(
        `${YELLOW}Note: HEAD (${shortSha}) was not created by :commit in this shell.${RESET}\n`,
      );
    }

    const remoteBranches = runGit(["branch", "-r", "--contains", "HEAD"], repo.root).stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (remoteBranches.length > 0) {
      process.stderr.write(
        `${YELLOW}Warning: ${shortSha} is already on remote branch(es): ${remoteBranches.join(", ")}.${RESET}\n`,
      );
    }

    if (!yes) {
      if (!isTTY) {
        process.stderr.write(`${RED}Refusing to undo commit without TTY confirmation (pass -y/--yes).${RESET}\n`);
        return 1;
      }
      if (!confirmFn(`Soft-reset commit ${shortSha} ("${subject}")? [y/N] `)) {
        process.stderr.write(`${DIM}Cancelled.${RESET}\n`);
        return 0;
      }
    }

    const resetRes = runGit(["reset", "--soft", "HEAD~1"], repo.root);
    if (resetRes.status !== 0) {
      process.stderr.write(`${RED}${resetRes.stderr.trim() || "git reset --soft HEAD~1 failed"}${RESET}\n`);
      return 1;
    }
    writeVars(stateFile, { OMP_ZSH_LAST_COMMIT_SHA: "" });
    process.stderr.write(`${GREEN}Soft-reset ${shortSha} (changes kept staged).${RESET}\n`);
    return 0;
  }

  if (target === "turn" || target === "redo") {
    const isRedo = target === "redo";
    const srcTree = isRedo ? redoTree : turnTree;
    const srcRoot = isRedo ? redoRoot : turnRoot;
    if (!srcTree || !isSameRepo(repo.root, srcRoot)) {
      process.stderr.write(
        `${DIM}No ${isRedo ? "pre-undo" : "last-turn"} snapshot available for this repository.${RESET}\n`,
      );
      return 1;
    }
    const curTree = captureWorktreeTree(repo);
    if (!curTree) {
      process.stderr.write(`${RED}Failed to snapshot current working tree.${RESET}\n`);
      return 1;
    }
    const diffNames = runGit(["diff", "--name-only", "-z", srcTree, curTree], repo.root).stdout
      .split("\0")
      .filter(Boolean);
    if (diffNames.length === 0) {
      process.stderr.write(`${DIM}No changes to ${isRedo ? "restore" : "revert"}.${RESET}\n`);
      return 0;
    }
    const stat = runGit(["diff", "--stat", srcTree, curTree], repo.root).stdout.trimEnd();
    if (stat) process.stderr.write(`\n${stat}\n\n`);

    const countLabel = `${diffNames.length} file${diffNames.length === 1 ? "" : "s"}`;
    const promptMsg = isRedo
      ? `Restore ${countLabel} from pre-undo snapshot? [y/N] `
      : `Revert ${countLabel} from last agent turn? [y/N] `;
    if (!yes) {
      if (!isTTY) {
        process.stderr.write(`${RED}Refusing to ${isRedo ? "redo" : "revert"} without TTY confirmation (pass -y/--yes).${RESET}\n`);
        return 1;
      }
      if (!confirmFn(promptMsg)) {
        process.stderr.write(`${DIM}Cancelled.${RESET}\n`);
        return 0;
      }
    }

    const res = restoreWorktreeToTree(repo, srcTree, curTree);
    if (res.error) {
      process.stderr.write(`${RED}${res.error}${RESET}\n`);
      return 1;
    }

    writeVars(stateFile, {
      OMP_ZSH_UNDO_REDO_ROOT: repo.root,
      OMP_ZSH_UNDO_REDO_TREE: curTree,
    });
    const verb = isRedo ? "Restored" : "Reverted";
    const parts: string[] = [];
    if (res.restored > 0) parts.push(`${res.restored} restored`);
    if (res.removed > 0) parts.push(`${res.removed} removed`);
    process.stderr.write(
      `${GREEN}${verb} ${countLabel} (${parts.join(", ")}). Run ':undo redo' to reverse.${RESET}\n`,
    );
    return 0;
  }

  // Single file path rollback (from last-turn tree if present & differing, else HEAD)
  const relFile = target;
  const useTurn = Boolean(turnTree && isSameRepo(repo.root, turnRoot));
  const refTree = useTurn ? turnTree : repo.head;
  if (!refTree) {
    process.stderr.write(`${RED}No snapshot or HEAD commit to restore ${relFile} from.${RESET}\n`);
    return 1;
  }

  const curTree = captureWorktreeTree(repo);
  if (!curTree) {
    process.stderr.write(`${RED}Failed to snapshot working tree.${RESET}\n`);
    return 1;
  }
  const diffRes = runGit(["diff", "--stat", refTree, curTree, "--", relFile], repo.root);
  if (!diffRes.stdout.trim()) {
    process.stderr.write(`${DIM}No changes to undo in ${relFile}.${RESET}\n`);
    return 0;
  }
  process.stderr.write(`\n${diffRes.stdout.trimEnd()}\n\n`);

  if (!yes) {
    if (!isTTY) {
      process.stderr.write(`${RED}Refusing to restore ${relFile} without TTY confirmation (pass -y/--yes).${RESET}\n`);
      return 1;
    }
    if (!confirmFn(`Restore ${relFile} to ${useTurn ? "pre-turn snapshot" : "HEAD"}? [y/N] `)) {
      process.stderr.write(`${DIM}Cancelled.${RESET}\n`);
      return 0;
    }
  }

  const existsInRef = runGit(["cat-file", "-e", `${refTree}:${relFile}`], repo.root).status === 0;
  if (!existsInRef) {
    const full = resolve(repo.root, relFile);
    if (full.startsWith(`${repo.root}/`)) {
      rmSync(full, { recursive: true, force: true });
    }
  } else {
    const coRes = runGit(["checkout", refTree, "--", relFile], repo.root);
    if (coRes.status !== 0) {
      process.stderr.write(`${RED}${coRes.stderr.trim() || "git checkout failed"}${RESET}\n`);
      return 1;
    }
    if (repo.head) runGit(["reset", "-q", "HEAD", "--", relFile], repo.root);
  }

  writeVars(stateFile, {
    OMP_ZSH_UNDO_REDO_ROOT: repo.root,
    OMP_ZSH_UNDO_REDO_TREE: curTree,
  });
  process.stderr.write(`${GREEN}Restored ${relFile}. Run ':undo redo' to reverse.${RESET}\n`);
  return 0;
}

export function cmdStash(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const cwd = strFlag(flags, "--cwd") || process.cwd();
  const repo = resolveGitRepo(cwd);
  if (!repo) {
    process.stderr.write(`${RED}Not inside a git repository.${RESET}\n`);
    return 1;
  }

  const sub = positional[0] ?? "";
  const rest = positional.slice(1);
  const gitStashSubcmds = new Set(["list", "show", "drop", "pop", "apply", "branch", "push", "clear", "create", "store"]);

  let gitArgs: string[];
  if (!sub) {
    const dirty = runGit(["status", "--porcelain"], repo.root).stdout.trim();
    gitArgs = dirty ? ["stash", "push", "-u"] : ["stash", "list"];
  } else if (gitStashSubcmds.has(sub) || sub.startsWith("-")) {
    gitArgs = ["stash", sub, ...rest];
  } else {
    gitArgs = ["stash", "push", "-u", "-m", positional.join(" ")];
  }

  const res = spawnSync("git", gitArgs, { cwd: repo.root, stdio: "inherit" });
  return res.status ?? 1;
}

export function cmdBranch(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const cwd = strFlag(flags, "--cwd") || process.cwd();
  const repo = resolveGitRepo(cwd);
  if (!repo) {
    process.stderr.write(`${RED}Not inside a git repository.${RESET}\n`);
    return 1;
  }

  if (positional.length === 0) {
    const res = spawnSync(
      "git",
      [
        "branch",
        "--sort=-committerdate",
        "--format=%(HEAD) %(color:cyan)%(refname:short)%(color:reset) %(color:dim)(%(committerdate:relative))%(color:reset) %(contents:subject)",
      ],
      { cwd: repo.root, stdio: "inherit" },
    );
    return res.status ?? 1;
  }

  const first = positional[0];
  const rest = positional.slice(1);
  if (first === "-") {
    return spawnSync("git", ["switch", "-"], { cwd: repo.root, stdio: "inherit" }).status ?? 1;
  }
  if (first === "new" || first === "-c" || first === "create") {
    if (rest.length === 0) {
      process.stderr.write(`${RED}Usage: :gb -c <new-branch> [start-point]${RESET}\n`);
      return 1;
    }
    return spawnSync("git", ["switch", "-c", ...rest], { cwd: repo.root, stdio: "inherit" }).status ?? 1;
  }
  if (first.startsWith("-")) {
    return spawnSync("git", ["branch", ...positional], { cwd: repo.root, stdio: "inherit" }).status ?? 1;
  }

  return spawnSync("git", ["switch", ...positional], { cwd: repo.root, stdio: "inherit" }).status ?? 1;
}

async function main(): Promise<number> {
  const [sub, ...rest] = process.argv.slice(2);
  switch (sub) {
    case "snapshot":
      return cmdSnapshot(rest);
    case "diff":
      return cmdDiff(rest);
    case "status":
      return cmdStatus(rest);
    case "commit-preview":
      return await cmdCommitPreview(rest);
    case "undo":
      return cmdUndo(rest);
    case "stash":
      return cmdStash(rest);
    case "branch":
      return cmdBranch(rest);
    default:
      process.stderr.write(`${RED}Unknown git command: ${sub ?? "(none)"}${RESET}\n`);
      return 1;
  }
}

if (import.meta.main) {
  process.exit(await main());
}
