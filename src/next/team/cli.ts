#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { ensureDaemonRunning } from "../../daemon/client.ts";
import { getDaemonSocketPath } from "../../daemon/protocol.ts";
import { stripAnsiAndControls } from "../scrollback.ts";
import type { MemberSpec, TeamRequest } from "./api.ts";
import { declaredTeams } from "./spec.ts";
import { requestTeam } from "./tools.ts";

const help = `Usage: :team [--json] <command>
  create <name> [name[:agent][=prompt] ...] [--worktrees] [--panes tmux|cmux]
    Omit members to load .omp-zsh/teams/<name>/config.json (project, then home).
    Inline members default to task. Quote each assignment containing spaces.
    Example: :team create audit 'scout=Check tests' 'reviewer:review=Review changes'
  list                         Declared teams and the active team
  status [name]                Members, output, shared tasks and inbox
  send <member|'*'> <message...>  Send to one member or broadcast
  task add <title...> [--owner member] [--description text]
  task list | task get <id> | task claim <id> [owner]
  task update <id> [open|claimed|completed|blocked] [notes...] [--owner member] [--notes text]
  shutdown <member> [reason...]  Request graceful shutdown
  approve|reject <member> [reason...]
  delete [--force]             Tear down the team
  stop                         Force-stop the team`;

type Command = Pick<TeamRequest, "action" | "args">;

function parseMember(word: string): MemberSpec {
  const match = /^([^:=\s]+)(?::([^:=\s]+))?(?:=([\s\S]+))?$/.exec(word);
  if (!match) throw new Error(`Expected name[:agent][=prompt], got ${JSON.stringify(word)}`);
  const [, name, agent, prompt] = match;
  return { name: name!, ...(agent && { subagent_type: agent }), ...(prompt && { prompt }) };
}

function taskCommand([verb, ...rest]: string[]): Command {
  if (verb === "add") {
    const { values, positionals } = parseArgs({
      args: rest, allowPositionals: true, options: { owner: { type: "string" }, description: { type: "string" } },
    });
    const title = positionals.join(" ");
    if (!title.trim()) throw new Error("task add requires a title");
    return { action: "team_task_create", args: { title, ...values } };
  }
  if (verb === "list" && !rest.length) return { action: "team_task_list", args: {} };
  const [id, owner] = rest;
  if (!id?.trim() || id.startsWith("-")) throw new Error("Expected task add, list, get <id>, claim <id> or update <id>");
  if (verb === "get" && rest.length === 1) return { action: "team_task_get", args: { id } };
  if (verb === "claim" && rest.length <= 2 && !owner?.startsWith("-")) {
    return { action: "team_task_update", args: { id, status: "claimed", owner } };
  }
  if (verb === "update") {
    const { values, positionals: [status, ...words] } = parseArgs({
      args: rest.slice(1), allowPositionals: true, options: { owner: { type: "string" }, notes: { type: "string" } },
    });
    if (status !== undefined && !["open", "claimed", "completed", "blocked"].includes(status)) {
      throw new Error("Task status must be open, claimed, completed or blocked");
    }
    if (words.length && values.notes !== undefined) throw new Error("Supply notes either after the status or via --notes");
    const notes = words.length ? words.join(" ") : values.notes;
    if (!status && !values.owner && !notes) throw new Error("task update requires a status, --owner or --notes");
    return { action: "team_task_update", args: { id, status, owner: values.owner, notes } };
  }
  throw new Error("Invalid task command. See :team help");
}

export function parseTeamCommand([command, ...rest]: string[]): Command {
  const [first, ...words] = rest;
  switch (command) {
    case "create": {
      const { values, positionals: [name, ...members] } = parseArgs({
        args: rest, allowPositionals: true, options: { worktrees: { type: "boolean" }, panes: { type: "string" } },
      });
      if (!name?.trim()) throw new Error("create requires a team name");
      if (values.panes !== undefined && values.panes !== "tmux" && values.panes !== "cmux") {
        throw new Error("--panes requires tmux or cmux");
      }
      if (members.length > 8) throw new Error("A team can have at most 8 members");
      const args: Record<string, unknown> = { name, ...values };
      if (members.length) args.members = members.map(parseMember);
      return { action: "team_create", args };
    }
    case "list":
    case "stop":
      if (!rest.length) return { action: `team_${command}`, args: {} };
      break;
    case "status":
      if (!words.length && !first?.startsWith("-")) return { action: "team_status", args: { name: first } };
      break;
    case "send": {
      const message = words.join(" ");
      if (!first?.trim() || !message.trim()) throw new Error("Usage: :team send <member|'*'> <message...>");
      return { action: "team_send_message", args: { to: first, message } };
    }
    case "task": return taskCommand(rest);
    case "shutdown":
    case "approve":
    case "reject": {
      if (!first?.trim()) throw new Error(`${command} requires a member`);
      const action = command === "shutdown" ? "team_shutdown_request" : `team_${command}_shutdown`;
      return { action, args: { member: first, reason: words.join(" ") || undefined } };
    }
    case "delete":
      if (!rest.length || (first === "--force" && !words.length)) return { action: "team_delete", args: { force: !!first } };
      break;
  }
  throw new Error(`Invalid :team ${command} command. See :team help`);
}

interface Task {
  id: string;
  title: string;
  status: string;
  owner?: string;
  description?: string;
  notes?: string;
}

function taskLines(tasks: Task[]): string[] {
  const lines: string[] = [];
  for (const t of tasks) {
    lines.push(`#${t.id} [${t.status}] ${t.title}${t.owner ? ` (${t.owner})` : ""}`);
    if (t.description) lines.push(`  ${t.description}`);
    if (t.notes) lines.push(`  Notes: ${t.notes}`);
  }
  return lines.length ? lines : ["No tasks."];
}

function resultLines(action: string, result: unknown): string[] {
  switch (action) {
    case "team_list": {
      const { active, declared } = result as { active?: string; declared: string[] };
      return [`Active: ${active || "none"}`, `Declared: ${declared.join(", ") || "none"}`];
    }
    case "team_create":
    case "team_status": {
      const status = result as {
        name: string; runId: string; warnings?: string[]; tasks: Task[];
        members: Array<{ name: string; status: string; cwd: string; sessionId?: string; output?: string; error?: string }>;
        messages: Array<{ from: string; to: string; message: string }>;
      };
      const lines = [`Team ${status.name} (${status.runId})`];
      for (const warning of status.warnings || []) lines.push(`Warning: ${warning}`);
      for (const member of status.members) {
        lines.push(`${member.name} [${member.status}]  cwd: ${member.cwd}${member.sessionId ? `  session: ${member.sessionId}` : ""}`);
        if (member.output) lines.push(`  Answer: ${member.output}`);
        if (member.error) lines.push(`  Error: ${member.error}`);
      }
      lines.push("Tasks:", ...taskLines(status.tasks), "Inbox:");
      if (!status.messages.length) lines.push("No messages.");
      for (const msg of status.messages) lines.push(`${msg.from} -> ${msg.to}: ${msg.message}`);
      return lines;
    }
    case "team_task_list": return taskLines(result as Task[]);
    case "team_task_create":
    case "team_task_get":
    case "team_task_update": return taskLines([result as Task]);
    case "team_send_message": {
      const { delivered } = result as { delivered: string[] };
      return [`Delivered to: ${delivered.join(", ") || "nobody"}`];
    }
    case "team_stop":
    case "team_delete": {
      const { name, retainedWorktrees, warnings } = result as { name: string; retainedWorktrees: string[]; warnings: string[] };
      return [
        `${action === "team_stop" ? "Stopped" : "Deleted"} team ${name}`,
        ...retainedWorktrees.map(path => `Retained worktree: ${path}`), ...warnings.map(w => `Warning: ${w}`),
      ];
    }
    case "team_shutdown_request":
    case "team_approve_shutdown":
    case "team_reject_shutdown": {
      const { member, status } = result as { member: string; status: string };
      return [`${member}: ${status}`];
    }
    default: throw new Error(`Unsupported team action: ${action}`);
  }
}

export function formatTeamResult(action: string, result: unknown): string {
  return stripAnsiAndControls(resultLines(action, result).join("\n"));
}

async function run(shellPid: number, request: TeamRequest): Promise<unknown> {
  if (request.action === "team_create") {
    if (process.env.OMP_ZSH_DAEMON === "0") throw new Error("Team Mode requires OMP_ZSH_DAEMON=1.");
    return requestTeam(await ensureDaemonRunning(shellPid), request);
  }
  try {
    return await requestTeam(getDaemonSocketPath(shellPid), request);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ECONNREFUSED") throw error;
    if (request.action === "team_list") return { declared: declaredTeams(request.cwd) };
    throw new Error("No team daemon for this shell. Start a team with :team create <name>");
  }
}

async function main(): Promise<void> {
  const { values, positionals: args } = parseArgs({
    args: process.argv.slice(2), allowPositionals: true,
    options: { "shell-pid": { type: "string" }, session: { type: "string" }, model: { type: "string" }, json: { type: "boolean" } },
  });
  // The shell passes its own flags before `--`. Never reinterpret message or reason text as launcher options.
  let json = values.json;
  if (args[0] === "--json") { json = true; args.shift(); }
  if (!args.length || ["help", "--help", "-h"].includes(args[0]!)) return console.log(help);
  if (args.at(-1) === "--json" && !args.includes("--") && !["send", "shutdown", "approve", "reject"].includes(args[0]!)) {
    json = true;
    args.pop();
  }
  const command = parseTeamCommand(args);
  const shellPid = Number(values["shell-pid"]);
  if (!Number.isSafeInteger(shellPid) || shellPid < 1) throw new Error("Expected --shell-pid <pid> before --");
  const result = await run(shellPid, {
    ...command, cwd: process.cwd(), sessionId: values.session || undefined, model: values.model || undefined,
  });
  console.log(json ? JSON.stringify(result) : formatTeamResult(command.action, result));
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(`:team: ${stripAnsiAndControls(error instanceof Error ? error.message : String(error))}`);
    process.exitCode = 1;
  });
}
