#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { readTtyConfirm, runGit } from "./git.ts";
import { findSessionFile, getAgentDir, readSessionHeader } from "./session.ts";

interface Checkout {
  path: string;
  branch?: string;
  head?: string;
  locked?: string;
  unavailable?: string;
  kind?: string;
  parentRepo?: string;
}

export interface WorktreeRow extends Checkout {
  current: boolean;
  label: string;
  detail: string;
  sessions: string[];
}

function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function canonical(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function parseGitWorktrees(text: string): Checkout[] {
  const result: Checkout[] = [];
  for (const record of text.split("\0\0")) {
    if (!record.startsWith("worktree ")) continue;
    const [path, ...fields] = record.split("\0");
    const row: Checkout = { path: path.slice("worktree ".length) };
    for (const field of fields) {
      if (field.startsWith("branch refs/heads/")) row.branch = field.slice("branch refs/heads/".length);
      else if (field.startsWith("HEAD ")) row.head = field.slice(5);
      else if (field === "bare") row.unavailable = "bare repository";
      else if (field.startsWith("locked")) row.locked = field.slice(7) || "locked";
      else if (field.startsWith("prunable")) row.unavailable = field.slice(9) || "prunable";
    }
    result.push(row);
  }
  return result;
}

function ompWorktreeJson(args: string[], cwd: string): unknown {
  const res = spawnSync("omp", ["worktree", ...args, "--json"], { cwd, encoding: "utf8", timeout: 10_000 });
  if (res.error || res.status !== 0) throw new Error(res.error?.message || res.stderr?.trim() || "omp worktree failed");
  return JSON.parse(res.stdout);
}

export function mergeWorktrees(git: string, managed: unknown[]): Map<string, Checkout> {
  const rows = new Map<string, Checkout>();
  for (const row of parseGitWorktrees(git)) rows.set(canonical(row.path), row);
  for (const value of managed) {
    const entry = value as Record<string, unknown>;
    if (typeof entry?.path !== "string" || !isAbsolute(entry.path) || typeof entry.kind !== "string") continue;
    const key = canonical(entry.path);
    const row: Checkout = rows.get(key) ?? { path: entry.path };
    row.kind = entry.kind;
    if (typeof entry.parentRepo === "string") row.parentRepo = canonical(entry.parentRepo);
    if (typeof entry.branch === "string") row.branch ??= entry.branch;
    if (typeof entry.orphanReason === "string") row.unavailable ??= entry.orphanReason;
    if (entry.kind === "task-isolation") row.unavailable ??= "task sandbox";
    rows.set(key, row);
  }
  return rows;
}

function inventory(cwd: string): Map<string, Checkout> {
  const git = runGit(["worktree", "list", "--porcelain", "-z"], cwd);
  // OMP's inventory is global, can overlap Git's, and also includes ovnfs.
  // A missing OMP binary must not hide ordinary linked checkouts.
  let managed: unknown[] = [];
  try {
    const result = ompWorktreeJson(["list"], cwd);
    if (!Array.isArray(result)) throw new Error("Invalid omp worktree list --json response");
    managed = result;
  } catch (error) {
    if (git.status) throw error;
    console.error(`Managed worktrees unavailable: ${error instanceof Error ? error.message : error}`);
  }
  return mergeWorktrees(git.status ? "" : git.stdout, managed);
}

function enclosing(rows: Map<string, Checkout>, path: string): string | undefined {
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    if (rows.has(dir)) return dir;
    if (dirname(dir) === dir) return;
  }
}

export function listWorktrees(cwd: string): WorktreeRow[] {
  const rows = inventory(cwd);
  if (!rows.size) return [];
  const current = enclosing(rows, canonical(cwd));
  const sessions = new Map<string, Set<string>>();
  // `omp worktree list --json` does not identify sessions. Match persisted
  // header cwds (including subdirectories), never infer ownership from a slug.
  const bind = (file: string) => {
    const header = readSessionHeader(file, 0);
    if (!header?.cwd || header.origin === "chrome") return;
    const root = enclosing(rows, header.cwd);
    if (!root) return;
    const ids = sessions.get(root) ?? new Set<string>();
    ids.add(header.id);
    sessions.set(root, ids);
  };
  if (process.env.OMP_ZSH_SESSION_FILE) bind(process.env.OMP_ZSH_SESSION_FILE);
  const dir = join(getAgentDir(), "sessions");
  if (existsSync(dir)) {
    for (const file of new Bun.Glob("*/*.jsonl").scanSync({ cwd: dir, absolute: true })) {
      if (file !== process.env.OMP_ZSH_SESSION_FILE) bind(file);
    }
  }
  return Array.from(rows, ([key, row]) => {
    const ids = Array.from(sessions.get(key) ?? []);
    const active = ids.includes(process.env.OMP_ZSH_SESSION_ID ?? "");
    const session = active ? process.env.OMP_ZSH_SESSION_ID : ids[0];
    const branch = row.branch || (row.head ? `detached ${row.head.slice(0, 9)}` : "—");
    const kind = row.kind ? `omp:${row.kind}` : "git";
    if (!statSync(row.path, { throwIfNoEntry: false })?.isDirectory()) row.unavailable ??= "missing or offline";
    const tags = [kind, row.locked && "locked", row.unavailable,
      session && `${active ? "active" : "session"} ${session.slice(0, 8)}${ids.length > 1 ? ` +${ids.length - 1}` : ""}`].filter(Boolean);
    const label = printable(`${key === current ? "*" : " "} ${branch}  ${row.path}  [${tags.join(" · ")}]`);
    const detail = [row.path, branch, row.head, kind, row.parentRepo && `Source: ${row.parentRepo}`,
      row.locked && `Locked: ${row.locked}`, row.unavailable, ...ids.map(id => `Session: ${id}`)]
      .filter((s): s is string => !!s).map(printable).join("\n");
    return { ...row, current: key === current, label, detail, sessions: ids };
  });
}

/** A same-named branch in an unrelated OMP project is not a switch target. */
export function findBranchWorktree(cwd: string, branch: string): string | undefined {
  if (branch.startsWith("-") || runGit(["check-ref-format", `refs/heads/${branch}`], cwd).status) {
    throw new Error("Invalid branch name. Use :wt <branch> or :wt add <path> [<commit>].");
  }
  const rows = inventory(cwd);
  const current = enclosing(rows, canonical(cwd));
  if (!current) throw new Error("Not inside a Git worktree.");
  const primary = rows.keys().next().value!;
  const family = rows.get(current)?.parentRepo ?? primary;
  const matches = Array.from(rows).filter(([key, row]) => row.branch === branch &&
    (row.head || key === current || key === family || row.parentRepo === family));
  if (matches.length > 1) throw new Error("Multiple worktrees use that branch. Choose one with :wt.");
  const row = matches[0]?.[1];
  if (row?.unavailable) throw new Error(printable(row.unavailable));
  if (row && /[\p{Cc}]|\s$/u.test(row.path)) throw new Error("Worktree path cannot be represented by OMP /move.");
  return row?.path;
}

export function confirmWorktreeCreation(branch: string, sessionId?: string, sessionFile?: string): boolean {
  const cwd = process.cwd();
  if (branch && (branch.startsWith("-") || runGit(["check-ref-format", `refs/heads/${branch}`], cwd).status)) {
    throw new Error("Usage: :wt <new-branch>");
  }
  const root = runGit(["rev-parse", "--show-toplevel"], cwd);
  if (root.status) throw new Error("Not inside a Git worktree.");
  if (sessionId) {
    const source = sessionFile || findSessionFile(sessionId);
    const header = source && readSessionHeader(source);
    if (!header || header.id !== sessionId || !header.cwd || runGit(["rev-parse", "--show-toplevel"], header.cwd).stdout !== root.stdout) {
      throw new Error("The active session is not in this checkout. Use :move first.");
    }
  }
  const dirty = runGit(["status", "--porcelain", "--untracked-files=normal"], cwd);
  if (dirty.status) throw new Error("Could not check worktree status.");
  if (!dirty.stdout) return true;
  if (!process.stderr.isTTY) throw new Error("Creating a worktree from a dirty checkout requires confirmation in a terminal.");
  return readTtyConfirm("Carry uncommitted changes into the new worktree? OMP can clean the source checkout (worktree.cleanSource). [y/N] ");
}

// 19.8.11 get_state supplies sessionFile but no cwd; /wt also works with no session.
export function worktreeDestination(output: string, branch: string): string | undefined {
  const moved = /^Moved to (?:worktree|ovnfs checkout .+? at) (\/.+) on branch (\S+) \(/m.exec(output);
  if (!moved || (branch && moved[2] !== branch)) return;
  return moved[1];
}

function clearWorktrees(cwd: string, all: boolean): number {
  const args = all ? ["clear", "--all"] : ["clear"];
  const preview = ompWorktreeJson([...args, "--dry-run"], cwd) as { wouldRemove?: string[]; removed?: number };
  if (preview.removed === 0) {
    console.log("No managed worktrees to remove.");
    return 0;
  }
  const paths = preview.wouldRemove;
  if (!Array.isArray(paths) || !paths.length || !paths.every(p => typeof p === "string" && isAbsolute(p))) {
    throw new Error("Could not verify OMP worktree cleanup targets.");
  }
  const session = process.env.OMP_ZSH_SESSION_FILE && readSessionHeader(process.env.OMP_ZSH_SESSION_FILE)?.cwd;
  const protectedDirs = [canonical(cwd), ...(session ? [canonical(session)] : [])];
  for (const path of paths) {
    const root = canonical(path);
    if (protectedDirs.some(dir => dir === root || dir.startsWith(root + sep))) throw new Error("Leave the active worktree before clearing it.");
    console.error(`  ${printable(path)}`);
  }
  if (!process.stderr.isTTY) throw new Error("Worktree cleanup requires a terminal. Use :wt clear --dry-run to inspect.");
  if (!readTtyConfirm(`Remove ${paths.length} ${all ? "managed (including live)" : "orphaned"} worktree(s) across all projects? [y/N] `)) return 0;
  // The native CLI only supports global cleanup, not deletion by path.
  const check = ompWorktreeJson([...args, "--dry-run"], cwd) as typeof preview;
  if (JSON.stringify(check.wouldRemove?.sort()) !== JSON.stringify(paths.sort())) throw new Error("Cleanup targets changed; try again.");
  return spawnSync("omp", ["worktree", ...args], { cwd, stdio: "inherit" }).status ?? 1;
}

if (import.meta.main) {
  const [action, arg] = process.argv.slice(2);
  try {
    const cwd = process.cwd();
    if (action === "locate") {
      const path = findBranchWorktree(cwd, arg);
      if (path) process.stdout.write(path);
    } else if (action === "clear") {
      process.exitCode = clearWorktrees(cwd, arg === "--all");
    } else {
      const rows = listWorktrees(cwd);
      console.log(rows.length ? rows.map(row => row.label).join("\n") : "No worktrees found.");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
