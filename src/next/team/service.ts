import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { discoverAgents, findAgentByName, resolveAgentModelSelector } from "../../agents.ts";
import { getAgentDir, resolveConfigPath } from "../../session.ts";
import { loadNextRoutingConfig } from "../routing.ts";
import { executeRpcTurn, type RpcTurnOptions, type TurnExecutor } from "../rpc-turn.ts";
import { TEAM_TOOLS, type MemberSpec, type TeamRequest } from "./api.ts";
import { TeamPanes } from "./panes.ts";
import { declaredTeams, parseTeam, teamDirectory, teamName, text } from "./spec.ts";
import { stripAnsiAndControls } from "../scrollback.ts";
import { TeamStore } from "./store.ts";
import { MemberWorktree } from "./worktree.ts";

interface ServiceOptions {
  socketPath: string;
  env: Record<string, string | undefined>;
  ompBin?: string;
  execute?: TurnExecutor;
  /** Host-only cross-critique rounds never publish a shared board. */
  ephemeral?: boolean;
}

interface Member {
  name: string;
  token: string;
  options: Omit<RpcTurnOptions, "prompt">;
  worktree?: MemberWorktree;
  prompt?: string;
  controller?: AbortController;
  shutdownRequested?: boolean;
  shutdownReason?: string;
  stopped?: boolean;
  turns: number;
  depth: number;
  output?: string;
  error?: string;
}

interface StoppedTeam {
  name: string;
  runId: string;
  retainedWorktrees: string[];
  warnings: string[];
}

interface Team {
  name: string;
  runId: string;
  cwd: string;
  sessionId?: string;
  members: Map<string, Member>;
  store: TeamStore;
  panes: TeamPanes;
  queue: Set<Member>;
  jobs: Set<Promise<void>>;
  timer: ReturnType<typeof setTimeout>;
  closing?: Promise<StoppedTeam>;
}

const memberTools = TEAM_TOOLS.filter(name => !["team_create", "team_delete", "team_shutdown_request"].includes(name));
const defaultTools = ["read", "grep", "glob", "lsp", "web_search", "bash", "edit", "write"];

// Noninteractive workers cap privileges at write, but must not relax a
// stricter native project or user setting via --approval-mode.
function strictApproval(cwd: string, agentDir: string, env: ServiceOptions["env"]): boolean {
  if (env.OMP_ZSH_APPROVAL_MODE?.startsWith("always-ask")) return true;
  for (const scope of ["global", "project"] as const) {
    const path = resolveConfigPath(scope, cwd, agentDir);
    if (!existsSync(path)) continue;
    const config = Bun.YAML.parse(readFileSync(path, "utf8")) as { tools?: { approvalMode?: string }; "tools.approvalMode"?: string };
    if ((config?.tools?.approvalMode ?? config?.["tools.approvalMode"])?.startsWith("always-ask")) return true;
  }
  return false;
}

function specialists(members: MemberSpec[], cwd: string, env: ServiceOptions["env"], model?: string) {
  const agentDir = getAgentDir(env);
  const strict = strictApproval(cwd, agentDir, env);
  const agents = members.some(m => !m.category) ? discoverAgents(cwd, agentDir) : [];
  const categories = members.some(m => m.category) ? loadNextRoutingConfig(cwd, env).categories : {};
  return members.map(spec => {
    const options: Member["options"] = { cwd, model: spec.model || model };
    const directive = `You are team member ${spec.name}. Your peers are lead and ${members.filter(m => m !== spec).map(m => m.name).join(", ") || "no other workers"}. ` +
      "Do not spawn children or teams. Use team_task_list and claim open work with team_task_update before editing. " +
      "Send only necessary messages via team_send_message; do not acknowledge routine messages. Finish with a concise result. " +
      "On shutdown request use team_approve_shutdown or team_reject_shutdown with your own member name.";
    let tools = defaultTools;
    if (spec.category) {
      const key = spec.category.toLowerCase();
      const route = Object.hasOwn(categories, key) && categories[key];
      if (!route) throw new Error(`Unknown category '${spec.category}'. Configured: ${Object.keys(categories).join(", ") || "none"}`);
      options.model = spec.model || route.models[0];
      options.thinking = route.thinking;
      options.appendSystemPrompt = directive;
    } else {
      const type = spec.subagent_type || "task";
      const agent = findAgentByName(agents, type);
      if (!agent || agent.disabled) throw new Error(`Unknown or disabled agent: ${type}`);
      options.model = spec.model || resolveAgentModelSelector(agent.overrideModel || agent.model, cwd, agentDir) || model;
      options.thinking = agent.thinkingLevel;
      options.serviceTier = agent.serviceTier;
      options.approvalMode = agent.approvalMode;
      if (agent.tools && !agent.tools.includes("*")) tools = agent.tools;
      const instructions = agent.systemPrompt ? `${agent.systemPrompt}\n\n${directive}` : directive;
      if (agent.promptMode === "replace") options.systemPrompt = instructions;
      else options.appendSystemPrompt = instructions;
    }
    // Background RPC has no approval UI. Never inherit a yolo profile or allow nested delegation.
    options.approvalMode = strict || options.approvalMode?.startsWith("always-ask") ? "always-ask" : "write";
    options.tools = [...tools.filter(tool => tool !== "task" && !tool.startsWith("team_")), ...memberTools].join(",");
    return { spec, options };
  });
}

function memberNamed(team: Team, name: unknown): Member {
  const member = team.members.get(teamName(name));
  if (!member || member.stopped) throw new Error(`Unknown or stopped member: ${name}`);
  return member;
}

function status(team: Team, member: Member) {
  if (member.stopped) return "stopped";
  if (member.shutdownRequested) return "shutdown_requested";
  if (member.controller) return "running";
  if (team.queue.has(member)) return "queued";
  if (member.error) return "error";
  return member.turns ? "completed" : "ready";
}

export class TeamService {
  private team?: Team;
  constructor(private readonly opts: ServiceOptions) {}

  get active(): boolean { return !!this.team; }

  async request(req: TeamRequest): Promise<unknown> {
    const { args, action, token, runId } = req;
    if (!args || typeof args !== "object" || Array.isArray(args) || !isAbsolute(req.cwd)) throw new Error("Invalid team request");
    if (Object.hasOwn(args, "from") || Object.hasOwn(args, "actor")) throw new Error("Team identity is not a tool argument");
    const cwd = realpathSync(req.cwd);
    const team = this.team;
    let caller: Member | undefined;
    if (token !== undefined || runId !== undefined) {
      if (team && runId === team.runId && !req.sessionId) {
        caller = [...team.members.values()].find(m => !m.stopped && m.token === token);
      }
      if (!caller) throw new Error("Invalid or expired team member credentials");
    }
    if (team) {
      if (team.closing) throw new Error("Team is stopping");
      if ((action !== "team_stop" && cwd !== team.cwd) || (args.name !== undefined && args.name !== team.name)) throw new Error("Wrong team or workspace");
      if (!caller && action !== "team_stop") {
        if (team.sessionId && req.sessionId !== team.sessionId) throw new Error("Team belongs to another lead session");
        if (req.sessionId) team.sessionId ??= req.sessionId;
      }
    }
    if (caller && !memberTools.includes(action)) throw new Error(`Only the lead may use ${action}`);
    if (action === "team_list") return { active: team?.name, declared: declaredTeams(cwd, this.opts.env) };
    if (action === "team_create") {
      if (team) throw new Error(`Team '${team.name}' is already active`);
      return this.create(req, cwd);
    }
    if (!team) throw new Error("No active team");
    const actor = caller?.name || "lead";
    switch (action) {
      case "team_status": return this.snapshot(team, actor);
      case "team_stop":
      case "team_delete": {
        if (action === "team_delete" && args.force !== true && [...team.members.values()].some(m => !m.stopped)) {
          throw new Error("Request shutdown of all members first, or specify force: true");
        }
        return this.close(team);
      }
      case "team_send_message": {
        if (args.to === "*" && caller) throw new Error("Only the lead may broadcast");
        if (args.to === actor) throw new Error("Cannot send messages to yourself");
        const targets = args.to === "*" ? [...team.members.values()].filter(m => !m.stopped)
          : args.to === "lead" ? [] : [memberNamed(team, args.to)];
        const delivered = args.to === "lead" ? ["lead"] : targets.map(m => m.name);
        if (!delivered.length) throw new Error("No live recipients");
        if (caller && targets.length && caller.depth >= 8) throw new Error("Peer message limit reached; report to lead");
        team.store.send(actor, delivered, text(args.message, "message"), caller ? caller.depth + 1 : 0);
        for (const member of targets) team.queue.add(member);
        this.pump(team);
        return { from: actor, to: args.to, delivered };
      }
      case "team_task_list": return team.store.tasks();
      case "team_task_get": return team.store.task(args.id);
      case "team_task_create":
      case "team_task_update": {
        if (args.owner !== undefined && args.owner !== "lead") memberNamed(team, args.owner);
        const { task, notify } = team.store.changeTask(actor, args, action === "team_task_create");
        if (notify) {
          team.queue.add(memberNamed(team, notify));
          this.pump(team);
        }
        return task;
      }
      case "team_shutdown_request":
      case "team_approve_shutdown":
      case "team_reject_shutdown": {
        const member = memberNamed(team, args.member);
        if (caller && caller !== member) throw new Error("Cannot answer another member's shutdown request");
        const reason = args.reason === undefined ? undefined : text(args.reason, "reason", 4096);
        if (action === "team_shutdown_request") {
          if (member.shutdownRequested) throw new Error("Shutdown already requested");
          team.store.send("lead", [member.name], `Shutdown requested. Approve or reject shutdown for ${member.name}.${reason ? ` Reason: ${reason}` : ""}`);
          member.shutdownRequested = true;
          team.queue.add(member);
          this.pump(team);
        } else {
          if (!member.shutdownRequested) throw new Error("No pending shutdown request");
          member.shutdownRequested = false;
          if (action === "team_approve_shutdown") {
            member.stopped = true;
            team.queue.delete(member);
            member.controller?.abort();
            team.panes.close(member.name);
          }
        }
        member.shutdownReason = reason;
        return { member: member.name, status: status(team, member) };
      }
      default: throw new Error(`Unknown team action: ${action}`);
    }
  }

  private async create(req: TeamRequest, cwd: string) {
    const { env } = this.opts;
    const spec = parseTeam(cwd, env, req.args);
    const workers = specialists(spec.members, cwd, env, req.model);
    const runId = randomUUID();
    const panes = new TeamPanes(spec.panes, runId, env);
    const store = new TeamStore(this.opts.ephemeral ? undefined : teamDirectory(cwd, env), spec.name, runId);
    const team: Team = {
      name: spec.name, runId, cwd, sessionId: req.sessionId || undefined, members: new Map(), panes, store,
      queue: new Set(), jobs: new Set(), timer: setTimeout(() => void this.close(team), 120 * 60 * 1000),
    };
    team.timer.unref();
    this.team = team;
    try {
      for (const { spec: member, options } of workers) {
        const { name, prompt, worktreePath } = member;
        const worktree = worktreePath || spec.worktrees ? new MemberWorktree(cwd, runId, name, worktreePath) : undefined;
        if (worktree) options.cwd = worktree.path;
        const worker: Member = { name, options, worktree, prompt, token: randomUUID(), turns: 0, depth: 0 };
        team.members.set(name, worker);
        panes.open(name, options.cwd);
        if (prompt) team.queue.add(worker);
      }
      this.pump(team);
      return this.snapshot(team, "lead");
    } catch (err) {
      const stopped = await this.close(team);
      if (stopped.retainedWorktrees.length) throw new Error(`${err}; retained worktrees: ${stopped.retainedWorktrees.join(", ")}`);
      throw err;
    }
  }

  private snapshot(team: Team, actor: string) {
    const messages = team.store.inbox(actor, false);
    if (actor === "lead" && messages.length) team.store.delivered(actor, messages.at(-1)!.id);
    return {
      name: team.name, runId: team.runId, cwd: team.cwd, warnings: team.panes.warnings,
      members: [...team.members.values()].map(m => ({
        name: m.name, cwd: m.options.cwd, model: m.options.model, sessionId: m.options.sessionId,
        status: status(team, m), shutdownReason: m.shutdownReason, output: m.output, error: m.error,
      })),
      tasks: team.store.tasks(), messages: messages.map(({ from, to, message }) => ({ from, to, message })),
    };
  }

  private pump(team: Team) {
    if (team.closing) return;
    for (const member of team.queue) {
      if (team.jobs.size >= 4) break;
      if (member.controller || member.stopped) continue;
      team.queue.delete(member);
      const controller = member.controller = new AbortController();
      // Register the slot before an executor can issue any reentrant tool requests.
      const job = Promise.resolve().then(() => this.turn(team, member, controller.signal)).catch(err => {
        if (!controller.signal.aborted) {
          member.error = stripAnsiAndControls(err instanceof Error ? err.message : String(err)).slice(0, 2048);
          team.panes.write(member.name, `\n[error] ${member.error}\n`);
        }
      }).finally(() => {
        member.controller = undefined;
        team.jobs.delete(job);
        this.pump(team);
      });
      team.jobs.add(job);
    }
  }

  private async turn(team: Team, member: Member, signal: AbortSignal) {
    if (signal.aborted || team.closing) return;
    const inbox = team.store.inbox(member.name, true);
    if (!member.prompt && !inbox.length) return;
    if (member.turns >= 500) throw new Error("Member turn limit reached");
    const body = inbox.map(mail => `From ${mail.from}: ${mail.message}`).join("\n\n");
    // The initial assignment is data, never a native slash command. Peer
    // messages also cannot make OMP auto-attach a file in another checkout.
    const assignment = member.prompt ? `Assignment from lead: ${member.prompt}` : "";
    const prompt = [assignment, body].filter(Boolean).join("\n\n").replace(/(^|[\s([{<"'`])([@^])(?=\S)/g, "$1\\$2");
    member.prompt = undefined;
    member.depth = inbox.reduce((depth, mail) => Math.max(depth, mail.depth), 0);
    member.turns++;
    member.error = undefined;
    const result = await (this.opts.execute || executeRpcTurn)({
      ...member.options, prompt, signal, ompBin: this.opts.ompBin,
      env: {
        ...this.opts.env, OMP_ZSH_TEAM_SOCKET: this.opts.socketPath, OMP_ZSH_TEAM_TOKEN: member.token,
        OMP_ZSH_TEAM_ROOT: team.cwd, OMP_ZSH_TEAM_RUN: team.runId, OMP_ZSH_APPROVAL_MODE: member.options.approvalMode,
      },
      onTextDelta: delta => team.panes.write(member.name, delta),
      onToolStart: tool => team.panes.write(member.name, `\n[${tool}]\n`),
    });
    if (result.sessionId) member.options.sessionId = result.sessionId;
    if (signal.aborted) return;
    member.output = result.text.slice(-32768);
    if (!result.ok || result.status !== "completed") throw new Error(result.error || result.status);
    // A failed turn leaves its batch available for the next explicit wake, never a retry loop.
    if (inbox.length) team.store.delivered(member.name, inbox.at(-1)!.id);
    team.panes.write(member.name, "\n[completed]\n");
  }

  /** Daemon-only batch barrier for hyperplan. Not exposed as a tool action. */
  async round(prompts: Record<string, string>): Promise<Record<string, string>> {
    const team = this.team;
    if (!team || team.closing) throw new Error("No active team");
    const batch = Object.entries(prompts).map(([name, prompt]) => {
      const member = memberNamed(team, name);
      if (member.controller || team.queue.has(member) || member.shutdownRequested) throw new Error(`${name} is not idle`);
      return { member, prompt: text(prompt, "prompt", 1024 * 1024) };
    });
    if (!batch.length) throw new Error("No members in round");
    for (const { member, prompt } of batch) {
      member.prompt = prompt;
      team.queue.add(member);
    }
    this.pump(team);
    while (batch.some(({ member }) => member.controller || team.queue.has(member))) {
      await Promise.race(team.jobs);
      if (team.closing) throw new Error("Team round aborted");
    }
    return Object.fromEntries(batch.map(({ member }) => {
      if (member.stopped || member.error || !member.output?.trim()) {
        throw new Error(`${member.name}: ${member.error || (member.stopped ? "aborted" : "no output")}`);
      }
      return [member.name, member.output];
    }));
  }

  async stop(): Promise<void> {
    if (this.team) await this.close(this.team);
  }

  private close(team: Team): Promise<StoppedTeam> {
    return team.closing ??= Promise.resolve().then(async () => {
      clearTimeout(team.timer);
      team.queue.clear();
      for (const member of team.members.values()) member.controller?.abort();
      await Promise.allSettled(team.jobs);
      const warnings = [...team.panes.warnings];
      const retainedWorktrees: string[] = [];
      try { team.panes.close(); } catch (err) { warnings.push(String(err)); }
      for (const { worktree } of team.members.values()) {
        if (!worktree) continue;
        try { if (worktree.removeIfUnchanged()) continue; } catch (err) { warnings.push(String(err)); }
        retainedWorktrees.push(worktree.path);
      }
      try { team.store.close(); } catch (err) { warnings.push(String(err)); }
      this.team = undefined;
      return { name: team.name, runId: team.runId, retainedWorktrees, warnings };
    });
  }
}
