import { DaemonConnection } from "../../daemon/client.ts";
import type { OmpExtensionToolDefinition } from "../../term-context-ext.ts";
import { TEAM_TOOLS, type TeamRequest } from "./api.ts";

// Use OMP's injected omptype/TypeBox builder, not a separately installed schema library.
interface TeamExtensionAPI {
  registerTool(tool: OmpExtensionToolDefinition): void;
  typebox: {
    Type: {
      Object(fields: Record<string, unknown>, opts: { additionalProperties: false }): unknown;
      String(opts: { minLength: number }): unknown;
      Boolean(): unknown;
      Array(element: unknown, opts: { minItems: number; maxItems: number }): unknown;
      Union(values: unknown[]): unknown;
      Literal(value: string): unknown;
      Optional(schema: unknown): unknown;
    };
  };
}

export async function requestTeam(socket: string, request: TeamRequest, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  const connection = await DaemonConnection.connect(socket);
  try {
    signal?.throwIfAborted();
    const reply = await connection.request({ type: "team", ...request }, request.action === "team_create" ? 30_000 : 15_000);
    if (!reply.ok) throw new Error(reply.error);
    if (!reply.data || !("result" in reply.data)) throw new Error("Invalid team response from omp-zshd");
    return reply.data.result;
  } finally {
    connection.close();
  }
}

export default function registerTeamTools(pi: TeamExtensionAPI, env: Record<string, string | undefined> = process.env): void {
  const { OMP_ZSH_TEAM_SOCKET: socket, OMP_ZSH_TEAM_TOKEN: token, OMP_ZSH_TEAM_ROOT: cwd, OMP_ZSH_TEAM_RUN: runId } = env;
  if (!socket && !token && !cwd && !runId) return;
  if (!socket || !token?.trim() || !cwd) throw new Error("Team tools require a socket, token and project root from omp-zshd");

  const T = pi.typebox.Type;
  const strict = { additionalProperties: false } as const;
  const text = T.String({ minLength: 1 });
  const optional = T.Optional(text);
  const choice = (...values: string[]) => T.Optional(T.Union(values.map(value => T.Literal(value))));
  const member = T.Object({
    name: text, category: optional, subagent_type: optional, prompt: optional, model: optional, worktreePath: optional,
  }, strict);
  const team = { name: optional };
  const shutdown = { ...team, member: text, reason: optional };
  type Definition = [description: string, approval: NonNullable<OmpExtensionToolDefinition["approval"]>, fields: Record<string, unknown>];
  const definitions: Record<string, Definition> = {
    team_create: [
      "Lead only. Start a declared team by name or supply 1–8 members. Choose category or subagent_type per member (default task). Optional worktreePath per member or worktrees for all.",
      "exec", {
        name: text, members: T.Optional(T.Array(member, { minItems: 1, maxItems: 8 })),
        panes: choice("tmux", "cmux"), worktrees: T.Optional(T.Boolean()),
      },
    ],
    team_delete: ["Lead only. Tear down the team. Active members require force.", "exec", { ...team, force: T.Optional(T.Boolean()) }],
    team_status: ["Inspect members, outputs, tasks and your inbox for the active team.", "read", team],
    team_list: ["List declared teams and the active team.", "read", {}],
    team_shutdown_request: ["Lead only. Ask a member to wrap up and acknowledge shutdown.", "exec", shutdown],
    team_approve_shutdown: ["Approve pending shutdown as the member or lead.", "write", shutdown],
    team_reject_shutdown: ["Reject pending shutdown as the member or lead.", "write", shutdown],
    team_send_message: [
      "Send a message to a member or lead. Only the lead may broadcast to '*'. Does not wait for a reply.",
      "write", { ...team, to: text, message: text },
    ],
    team_task_create: [
      "Add a task to the shared board, optionally assigning an owner.",
      "write", { ...team, title: text, description: optional, owner: optional },
    ],
    team_task_get: ["Read one shared task by id.", "read", { ...team, id: text }],
    team_task_list: ["List shared tasks and their owners.", "read", team],
    team_task_update: [
      "Update a task's status, owner or notes. Use status claimed to claim work before starting.",
      "write", { ...team, id: text, status: choice("open", "claimed", "completed", "blocked"), owner: optional, notes: optional },
    ],
  };

  for (const name of TEAM_TOOLS) {
    if (runId && ["team_create", "team_delete", "team_shutdown_request"].includes(name)) continue;
    const [description, approval, fields] = definitions[name]!;
    pi.registerTool({
      name, label: name.replaceAll("_", " "), description, approval, loadMode: "essential", parameters: T.Object(fields, strict),
      async execute(_id, args, signal, _onUpdate, ctx) {
        try {
          if (ctx?.agent?.kind === "sub") throw new Error("Nested agents cannot act for a team participant");
          // Identity and operation come exclusively from the launch and registered tool, never from model input.
          const result = await requestTeam(socket, { action: name, args, cwd, token, runId }, signal);
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { isError: true, content: [{ type: "text", text: `${name}: ${message}` }] };
        }
      },
    });
  }
}
