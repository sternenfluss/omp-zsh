import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { resolveWorkspaceRoot } from "../orch-state.ts";
import type { MemberSpec, TeamSpec } from "./api.ts";

type Env = Record<string, string | undefined>;
const validName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

export function text(value: unknown, field: string, limit = 32768): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > limit) {
    throw new Error(`${field} must be non-empty text of at most ${limit} bytes`);
  }
  return value;
}

export function teamName(value: unknown): string {
  if (typeof value !== "string" || !validName.test(value)) throw new Error("Invalid team or member name");
  return value;
}

export function teamDirectory(cwd: string, env: Env): string {
  const root = resolveWorkspaceRoot(cwd);
  // A user-level declaration directory doesn't make every project under HOME one workspace.
  return join(root === resolve(env.HOME || homedir()) ? resolve(cwd) : root, ".omp-zsh", "teams");
}

function directories(cwd: string, env: Env) {
  return new Set([teamDirectory(cwd, env), join(env.HOME || homedir(), ".omp-zsh", "teams")]);
}

export function declaredTeams(cwd: string, env: Env = process.env): string[] {
  const names = new Set<string>();
  for (const dir of directories(cwd, env)) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && validName.test(entry.name) &&
        lstatSync(join(dir, entry.name, "config.json"), { throwIfNoEntry: false })?.isFile()) names.add(entry.name);
    }
  }
  return [...names].sort();
}

function declaration(cwd: string, env: Env, name: string): TeamSpec {
  for (const dir of directories(cwd, env)) {
    const file = join(dir, name, "config.json");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || stat.size > 512 * 1024) throw new Error(`Invalid team config: ${file}`);
    const spec = JSON.parse(readFileSync(file, "utf8"));
    if (!spec || (spec.name !== undefined && spec.name !== name)) throw new Error(`Invalid team name in ${file}`);
    return spec;
  }
  throw new Error(`No declared team '${name}'. Supply members or add .omp-zsh/teams/${name}/config.json.`);
}

export function parseTeam(cwd: string, env: Env, args: Record<string, unknown>): TeamSpec {
  const name = teamName(args.name);
  const spec = args.members === undefined ? { ...declaration(cwd, env, name), ...args } : args;
  const { members, panes, worktrees } = spec;
  if (!Array.isArray(members) || members.length < 1 || members.length > 8) throw new Error("Specify 1–8 team members");
  if (panes !== undefined && panes !== "tmux" && panes !== "cmux") throw new Error("panes must be tmux or cmux");
  if (worktrees !== undefined && typeof worktrees !== "boolean") throw new Error("worktrees must be boolean");
  const names = new Set(["lead"]);
  for (const member of members as MemberSpec[]) {
    const key = teamName(member?.name).toLowerCase();
    if (names.has(key)) throw new Error(`Duplicate or reserved member: ${member.name}`);
    names.add(key);
    if (member.category !== undefined && member.subagent_type !== undefined) {
      throw new Error(`${member.name}: choose category or subagent_type, not both`);
    }
    for (const field of ["category", "subagent_type", "model", "worktreePath", "prompt"] as const) {
      if (member[field] !== undefined) text(member[field], field, field === "prompt" ? 32768 : 1024);
    }
  }
  return { name, members, panes, worktrees };
}
