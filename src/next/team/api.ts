import type { DaemonClientRequest } from "../../daemon/protocol.ts";

export type TeamRequest = Omit<Extract<DaemonClientRequest, { type: "team" }>, "reqId" | "type">;

export interface MemberSpec {
  name: string;
  category?: string;
  subagent_type?: string;
  prompt?: string;
  worktreePath?: string;
  model?: string;
}

export interface TeamSpec {
  name: string;
  members: MemberSpec[];
  panes?: "tmux" | "cmux";
  worktrees?: boolean;
}

export const TEAM_TOOLS = [
  "team_create", "team_delete", "team_status", "team_list",
  "team_shutdown_request", "team_approve_shutdown", "team_reject_shutdown",
  "team_send_message", "team_task_create", "team_task_get", "team_task_list", "team_task_update",
];
