#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FZF_BASE_ARGS, canUseInteractiveFzf, formatFzfHeader, getFzfPaneWidth, getFzfPreviewWindow, runFzf, shQuote,
} from "./fzf.ts";
import { readTtyConfirm, resolveGitRepo, runGit } from "./git.ts";
import { buildGitReview } from "./git-review.ts";
import { listWorktrees, type WorktreeRow } from "./worktrees.ts";

const MODES = ["changes", "commits", "worktrees", "stashes", "branches"] as const;
type Mode = typeof MODES[number];
type Change = {
  mode: "changes"; label: string; path: string; from?: string; xy: string; record: string; stamp?: string;
};
type Stash = { mode: "stashes"; label: string; ref: string; oid: string };
type Branch = { mode: "branches"; label: string; branch: string; oid: string; path?: string };
type Row = Change | Stash | Branch | { mode: "commits"; label: string; oid: string }
  | ({ mode: "worktrees" } & WorktreeRow);

function printable(text: string, multiline = false): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, c => {
    if (c === "\n") return multiline ? c : "\\n";
    if (c === "\t") return "\\t";
    return `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

function git(root: string, args: string[], diffNoIndex = false): string {
  const result = runGit(["--literal-pathspecs", ...args], root);
  if (result.status !== 0 && !(diffNoIndex && result.status === 1)) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${args[0]} failed`);
  }
  return result.stdout;
}

// Git's porcelain v2 records have a fixed number of space-delimited fields,
// then a literal filename. A rename's source is a separate NUL field.
export function listChanges(root: string): Change[] {
  const records = git(root, ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--renames"]).split("\0");
  const rows: Change[] = [];
  for (let i = 0; i < records.length - 1; i++) {
    const record = records[i];
    const kind = record[0];
    const fields = kind === "?" ? 1 : kind === "1" ? 8 : kind === "2" ? 9 : 10;
    let start = 0;
    for (let n = 0; n < fields; n++) start = record.indexOf(" ", start) + 1;
    const path = record.slice(start);
    const from = kind === "2" ? records[++i] : undefined;
    const xy = kind === "?" ? "??" : record.slice(2, 4);
    const label = `${xy}  ${from ? `${from} → ` : ""}${path}`.replaceAll("\\", "\\\\");
    const row: Change = { mode: "changes", record, path, from, xy, label };
    if (xy[1] !== "." && xy[1] !== "D") {
      const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
      if (stat?.isFile() || stat?.isSymbolicLink()) {
        row.stamp = `${stat.ino}:${stat.size}:${stat.ctimeMs}:${stat.mtimeMs}`;
      }
    }
    rows.push(row);
  }
  return rows;
}

function pathsOf(row: Change): string[] {
  return row.from && row.xy.includes("R") ? [row.from, row.path] : [row.path];
}

function validateChanges(root: string, rows: Change[]): void {
  const current = listChanges(root);
  const byPath = new Map(current.map(row => [row.path, row]));
  const ambiguous = new Set<string>();
  for (const row of current) {
    for (const path of pathsOf(row)) {
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
        const parent = path.slice(0, i);
        if (byPath.has(parent)) {
          // Staging a/b when the index tracks a would also stage removal of a.
          ambiguous.add(parent);
          ambiguous.add(path);
        }
      }
    }
  }
  for (const row of rows) {
    const fresh = byPath.get(row.path);
    if (!fresh || row.record !== fresh.record || row.from !== fresh.from || row.stamp !== fresh.stamp) {
      throw new Error(`Selection changed; reopen the panel: ${row.path}`);
    }
    // Even a literal pathspec for a directory would sweep its children.
    if (row.record.startsWith("u ") || (row.xy !== "??" && row.record[5] === "S") ||
        (row.xy[1] !== "." && row.xy[1] !== "D" && !row.stamp) ||
        pathsOf(row).some(path => path.includes("\ufffd") || ambiguous.has(path) ||
          lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory())) {
      throw new Error(`Handle conflicts, submodules or ambiguous paths directly in Git: ${row.path}`);
    }
  }
}

export function editChanges(root: string, rows: Change[], discard: boolean, confirm = readTtyConfirm): void {
  if (!rows.length) return;
  const unstaged = rows.filter(row => row.xy[1] !== ".");
  const staged = rows.filter(row => row.xy[1] === ".");
  const names = rows.map(row => JSON.stringify(row.path)).join(", ");
  if (discard) {
    if (staged.length || rows.some(row => /[RC]/.test(row.xy[1]))) {
      throw new Error("Discard only affects unstaged edits and untracked files. Unstage first or handle renames in Git.");
    }
    const untracked = rows.filter(row => row.xy === "??");
    const tracked = rows.filter(row => row.xy !== "??");
    if (!confirm(`Discard ${tracked.length} unstaged edit(s) and permanently delete ${untracked.length} untracked file(s) (keep index): ${printable(names)}? [y/N] `)) return;
    validateChanges(root, rows);
    if (tracked.length) git(root, ["restore", "--worktree", "--", ...tracked.map(row => row.path)]);
    for (const row of untracked) unlinkSync(join(root, row.path));
    return;
  }
  if (rows.length > 1 && !confirm(`Stage ${unstaged.length}, unstage ${staged.length}: ${printable(names)}? [y/N] `)) return;
  validateChanges(root, rows);
  if (unstaged.length) {
    const paths = unstaged.flatMap(row => row.xy[1] === "R" ? pathsOf(row) : [row.path]);
    git(root, ["add", "-A", "--", ...paths]);
  }
  if (staged.length) git(root, ["reset", "-q", "--", ...staged.flatMap(pathsOf)]);
}

export function listStashes(root: string): Stash[] {
  const fields = git(root, ["stash", "list", "-z", "--no-show-signature", "--format=%H%x00%gs"]).split("\0");
  const rows: Stash[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const ref = `stash@{${rows.length}}`;
    rows.push({ mode: "stashes", ref, oid: fields[i], label: `${ref}  ${fields[i].slice(0, 10)}  ${fields[i + 1]}` });
  }
  return rows;
}

export function editStash(root: string, row: Stash, drop: boolean, confirm = readTtyConfirm): void {
  const action = drop ? "Drop shared stash from all worktrees" : "Apply shared stash here (keep stash)";
  if (!confirm(`${action}: ${printable(row.label)}? [y/N] `)) return;
  // Another worktree can renumber the reflog while the picker or prompt is open.
  if (git(root, ["rev-parse", "--verify", row.ref]).trim() !== row.oid) {
    throw new Error("Shared stash list changed; reopen the panel.");
  }
  git(root, drop ? ["stash", "drop", row.ref] : ["stash", "apply", row.oid]);
}

function listBranches(root: string): Branch[] {
  const format = "%(HEAD)%(refname:lstrip=2)%00%(objectname)%00%(subject)%00%(worktreepath)%00";
  const fields = git(root, ["for-each-ref", `--format=${format}`, "refs/heads"]).split("\0");
  const rows: Branch[] = [];
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const name = fields[i].replace(/^\n/, "");
    const path = fields[i + 3];
    const label = `${name}  ${path ? `[${path}]  ` : ""}${fields[i + 2]}`;
    rows.push({ mode: "branches", label, branch: name.slice(1), oid: fields[i + 1], path });
  }
  return rows;
}

function listRows(root: string, mode: Mode, hasHead: boolean): Row[] {
  switch (mode) {
    case "changes": return listChanges(root);
    case "worktrees": return listWorktrees(root).map(row => ({ ...row, mode }));
    case "branches": return listBranches(root);
    case "stashes": return listStashes(root);
    case "commits": {
      if (!hasHead) return [];
      const fields = git(root, ["log", "-200", "-z", "--no-show-signature", "--format=%H%x00%h  %ar  %an  %s"]).split("\0");
      const rows: Row[] = [];
      for (let i = 0; i + 1 < fields.length; i += 2) rows.push({ mode, oid: fields[i], label: fields[i + 1] });
      return rows;
    }
  }
}

function preview(root: string, row: Row): string {
  const opts = ["--no-color", "--no-ext-diff", "--no-textconv"];
  switch (row.mode) {
    case "changes": {
      if (row.xy === "??") {
        const stat = lstatSync(join(root, row.path));
        if (!stat.isFile() && !stat.isSymbolicLink()) return "Not a regular file or symlink";
        return git(root, ["diff", ...opts, "--no-index", "--", "/dev/null", `./${row.path}`], true);
      }
      const parts = [];
      if (row.xy[0] !== ".") parts.push("Staged", git(root, ["diff", ...opts, "--cached", "--", ...pathsOf(row)]));
      if (row.xy[1] !== ".") parts.push("Unstaged", git(root, ["diff", ...opts, "--", ...pathsOf(row)]));
      return parts.join("\n");
    }
    case "commits": return git(root, ["show", ...opts, "--stat", "--patch", row.oid, "--"]);
    case "branches": return git(root, ["log", "--no-color", "--oneline", "--decorate", "-20", row.oid, "--"]);
    case "stashes": return git(root, ["stash", "show", ...opts, "--include-untracked", "--patch", row.oid]);
    case "worktrees": return row.detail;
  }
}

const HINTS: Record<Mode, [string, string][]> = {
  changes: [["Tab", "select"], ["Enter", "stage/unstage"], ["^X", "discard unstaged"], ["^R", "review files"]],
  commits: [["Enter", "view commit"], ["^R", "review commit"]],
  worktrees: [["Enter", "cd"]],
  stashes: [["Enter", "apply shared stash"], ["^X", "drop shared stash"]],
  branches: [["Enter", "switch/cd"]],
};

function pick(root: string, mode: Mode, rows: Row[], query: string) {
  const dir = mkdtempSync(join(tmpdir(), "omp-zsh-git-"));
  try {
    const file = join(dir, "rows.json");
    writeFileSync(file, JSON.stringify(rows));
    const title = mode[0].toUpperCase() + mode.slice(1);
    const status = mode === "commits" ? "Latest 200 commits" : mode === "changes" ? "XY  index / worktree" : null;
    const header = formatFzfHeader(status, [
      ...HINTS[mode], ["^G", "next mode"], ["^O", "omp git"], ["^C", "commit"], ["^P", "preview"], ["^T", "review whole turn"], ["Esc", "close"],
    ], { maxWidth: getFzfPaneWidth(52) });
    const keys = ["enter", "ctrl-g", "ctrl-o", "ctrl-c", "ctrl-p", "ctrl-t"];
    if (mode === "changes" || mode === "commits") keys.push("ctrl-r");
    if (mode === "changes" || mode === "stashes") keys.push("ctrl-x");
    const result = runFzf(rows.length ? rows.map((row, i) => `${i}\t${printable(row.label)}`) : [`-\t(no ${mode})`], [
      ...FZF_BASE_ARGS, mode === "changes" ? "--multi" : "--no-multi", "+1", "+0",
      "--delimiter=\t", "--with-nth=2..", `--prompt=${title} > `, `--header=${header}`, `--query=${query}`,
      `--expect=${keys.join(",")}`, `--preview-window=${getFzfPreviewWindow()}`,
      `--preview=${shQuote(process.execPath)} ${shQuote(import.meta.path)} --preview ${shQuote(file)} {1}`,
    ], { cwd: root });
    if (result.code === 130) return;
    if (result.code !== 0 && result.code !== 1) throw new Error(`fzf exited with status ${result.code}`);
    const [key, ...lines] = result.stdout.split("\n");
    if (!keys.includes(key)) return;
    const selected: Row[] = [];
    for (const line of lines) {
      if (!line || !rows.length) continue;
      const index = line.split("\t", 1)[0];
      if (!/^\d+$/.test(index) || !rows[Number(index)]) throw new Error("Invalid Git panel selection");
      selected.push(rows[Number(index)]);
    }
    return { key, selected };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function worktreePath(root: string, path: string, selected?: WorktreeRow): string {
  const fresh = listWorktrees(root).find(item => item.path === path);
  if (!fresh || (selected && fresh.branch !== selected.branch)) throw new Error("Worktree changed; reopen the panel.");
  if (selected?.unavailable || fresh.unavailable) throw new Error(selected?.unavailable || fresh.unavailable);
  return path;
}

function view(root: string, row?: Row): void {
  const args = ["git"];
  if (row?.mode === "commits" || row?.mode === "stashes" || row?.mode === "branches") args.push(row.oid);
  const cwd = row?.mode === "worktrees" ? worktreePath(root, row.path, row) : root;
  const tty = openSync("/dev/tty", "r+");
  try {
    const res = spawnSync("omp", args, { cwd, stdio: [tty, tty, tty] });
    if (res.error) throw res.error;
    if (res.status !== 0 && res.status !== 130 && res.signal !== "SIGINT") throw new Error("omp git failed");
  } finally {
    closeSync(tty);
  }
}

function commitScope(root: string): string {
  const diff = runGit(["diff", "--cached", "--quiet", "--no-ext-diff", "--"], root);
  if (diff.status === 0) return "all changes (nothing staged; omp commit will stage everything)";
  if (diff.status === 1) return "staged changes only";
  throw new Error(diff.stderr || "Cannot determine commit scope");
}

function frame(action: "cd" | "commit" | "preview" | "review", value = ""): void {
  if (value.includes("\0")) throw new Error("Invalid NUL in Git panel action");
  process.stdout.write(`${action}\0${value}\0end`);
}

function main([initial = "changes", query = "", index]: string[]): void {
  if (initial === "--preview") {
    if (!/^\d+$/.test(index)) return;
    const row: Row = JSON.parse(readFileSync(query, "utf8"))[Number(index)];
    if (row) process.stdout.write(printable(preview(process.cwd(), row), true));
    return;
  }
  let mode = initial as Mode;
  if (!MODES.includes(mode)) throw new Error(`Choose a Git panel: ${MODES.join(", ")}`);
  if (!canUseInteractiveFzf({ allowPipedStdout: true })) throw new Error("Git panel needs fzf and an interactive terminal");
  for (;;) {
    const repo = resolveGitRepo(process.cwd());
    if (!repo && mode !== "worktrees") throw new Error("Not in a Git worktree");
    const root = repo?.root ?? process.cwd();
    const result = pick(root, mode, listRows(root, mode, !!repo?.head), query);
    if (!result) return;
    const { key, selected } = result;
    const row = selected[0];
    // OMP's global checkout inventory is also useful from outside a repository.
    if (row?.mode === "worktrees" && key === "enter") return frame("cd", worktreePath(root, row.path, row));
    if (key === "ctrl-o" && (repo || row?.mode === "worktrees")) {
      view(root, row);
      continue;
    }
    if (!repo) throw new Error("Enter a worktree first.");
    if (key === "ctrl-g") {
      mode = MODES[(MODES.indexOf(mode) + 1) % MODES.length];
      query = "";
      continue;
    }
    if (key === "ctrl-c") {
      const scope = commitScope(root);
      if (!readTtyConfirm(`Run omp commit on ${scope}? [y/N] `)) return;
      if (scope !== commitScope(root)) throw new Error("Commit scope changed; reopen the panel.");
      return frame("commit");
    }
    if (key === "ctrl-p") return frame("preview");
    if (key === "ctrl-t") return frame("review", buildGitReview(repo, { kind: "turn" }));
    if (!row) return;
    switch (row.mode) {
      case "changes": {
        const changes = selected as Change[];
        if (key === "ctrl-r") {
          validateChanges(root, changes);
          return frame("review", buildGitReview(repo, { kind: "files", paths: changes.flatMap(pathsOf) }));
        }
        editChanges(root, changes, key === "ctrl-x");
        break;
      }
      case "commits":
        if (key === "ctrl-r") return frame("review", buildGitReview(repo, { kind: "commit", ref: row.oid }));
        view(root, row);
        break;
      case "stashes":
        editStash(root, row, key === "ctrl-x");
        break;
      case "branches": {
        const fresh = listBranches(root).find(item => item.branch === row.branch);
        if (!fresh || fresh.oid !== row.oid || fresh.path !== row.path || row.branch.includes("\ufffd")) throw new Error("Branch changed; reopen the panel.");
        if (row.path) return frame("cd", worktreePath(root, row.path));
        git(root, ["switch", "--no-guess", "--no-overwrite-ignore", "--", row.branch]);
        return;
      }
    }
  }
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`git ui: ${printable(error instanceof Error ? error.message : String(error), true)}\n`);
    process.exitCode = 1;
  }
}
