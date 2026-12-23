import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TeamService } from "../src/next/team/service.ts";
import { runHyperplan } from "../src/next/team/hyperplan.ts";
import { parseWorkflowOptions } from "../src/next/workflow-options.ts";
import type { TeamRequest } from "../src/next/team/api.ts";
import type { TurnExecutor } from "../src/next/rpc-turn.ts";

let home: string;
let cwd: string;
let opts: { socketPath: string; env: Record<string, string> };
const services: TeamService[] = [];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "omp-team-test-"));
  cwd = join(home, "workspace");
  mkdirSync(cwd);
  opts = { socketPath: join(home, "test.sock"), env: { HOME: home, PI_CODING_AGENT_DIR: join(home, "agent") } };
});
afterEach(async () => {
  await Promise.all(services.splice(0).map(s => s.stop()));
  rmSync(home, { recursive: true, force: true });
});
function runtime(execute?: TurnExecutor) {
  const svc = new TeamService({ ...opts, execute });
  services.push(svc);
  return svc;
}
const request = (action: string, args: Record<string, unknown> = {}): TeamRequest => ({ cwd, action, args, sessionId: "main" });
const create = () => request("team_create", { name: "audit", members: [{ name: "one" }, { name: "two", subagent_type: "review" }] });
const success = (text: string, sessionId?: string) => ({ ok: true, status: "completed" as const, text, sessionId, toolCalls: 0 });

test("one writer per workspace and team, isolated runs, stale session and membership rejected", async () => {
  const a = runtime(), b = runtime();
  await a.request(create());
  await a.request(request("team_task_create", { title: "only first lease" }));
  await expect(b.request(create())).rejects.toThrow("already active");
  await expect(a.request({ ...request("team_status"), sessionId: "another" })).rejects.toThrow("lead session");
  await expect(a.request(request("team_delete"))).rejects.toThrow("shutdown");
  await expect(a.request({ ...request("team_task_list"), token: "invalid", runId: "expired" })).rejects.toThrow("credentials");
  await a.stop();
  await b.request(create());
  expect(await b.request(request("team_task_list"))).toEqual([]);
});

test("peer inbox triggers a separate turn, resumes the same session and cannot steal a claim or spoof the lead", async () => {
  const members: TeamRequest[] = [];
  const received: string[] = [];
  const svc = runtime(async ({ env, prompt, sessionId }) => {
    if (prompt.startsWith("From ")) received.push(`${sessionId}: ${prompt}`);
    else members.push({ cwd, action: "team_status", args: {}, token: env!.OMP_ZSH_TEAM_TOKEN, runId: env!.OMP_ZSH_TEAM_RUN });
    return success("done", sessionId || prompt.split(": ").at(-1));
  });
  await svc.request(create());
  await svc.round({ one: "first", two: "second" });
  const [one, two] = members;
  expect(one.token).not.toBe(two.token);
  await svc.request(request("team_task_create", { title: "check parser" }));
  const claim = { action: "team_task_update", args: { id: "1", status: "claimed" } };
  expect(await svc.request({ ...one, ...claim })).toMatchObject({ owner: "one" });
  await expect(svc.request({ ...two, ...claim })).rejects.toThrow("claim");
  await expect(svc.request({ ...two, action: "team_delete", args: { force: true } })).rejects.toThrow("lead");
  await expect(svc.request({ ...two, action: "team_send_message", args: { to: "one", from: "lead", message: "false" } })).rejects.toThrow("identity");
  await svc.request({ ...two, action: "team_send_message", args: { to: "one", message: "review tokenization @private.md" } });
  await svc.round({ two: "barrier" });
  expect(received).toEqual(["first: From two: review tokenization \\@private.md"]);
  await svc.request(request("team_shutdown_request", { member: "one" }));
  await expect(svc.request({ ...two, action: "team_approve_shutdown", args: { member: "one" } })).rejects.toThrow("another member");
  await svc.request({ ...one, action: "team_reject_shutdown", args: { member: "one", reason: "still working" } });
  await svc.request(request("team_shutdown_request", { member: "one" }));
  await svc.request({ ...one, action: "team_approve_shutdown", args: { member: "one" } });
  await expect(svc.request(one)).rejects.toThrow("credentials");
});

test("malformed declarations cannot escape the workspace or spawn duplicate, hidden or excess members", async () => {
  const svc = runtime();
  for (const members of [[{ name: "lead" }], [{ name: "x" }, { name: "X" }], [{ name: "../x" }],
    [{ name: "x", category: "missing", subagent_type: "review" }], Array.from({ length: 9 }, (_, n) => ({ name: `m${n}` }))]) {
    await expect(svc.request(request("team_create", { name: "bad", members }))).rejects.toThrow();
  }
  expect(existsSync(join(cwd, ".omp-zsh"))).toBeFalse();
});

test("a worker cannot relax the project's approval policy or interpret an assignment as a slash command", async () => {
  mkdirSync(join(cwd, ".omp"));
  writeFileSync(join(cwd, ".omp/config.yml"), "tools:\n  approvalMode: always-ask\n");
  const svc = runtime(async turn => success(`${turn.approvalMode}: ${turn.prompt}`));
  await svc.request(create());
  const reply = await svc.round({ one: "/move /tmp" });
  expect(reply.one).toBe("always-ask: Assignment from lead: /move /tmp");
});

test("stopping removes only owned untouched worktrees, preserving ignored files and local commits", async () => {
  function git(dir: string, ...args: string[]) {
    return execFileSync("git", ["-c", "user.email=user@example.org", "-c", "user.name=Test", ...args], {
      cwd: dir, env: { ...opts.env, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8",
    }).trim();
  }
  git(cwd, "init", "-q", "-b", "main");
  writeFileSync(join(cwd, ".gitignore"), "cache\n");
  git(cwd, "add", "--", ".gitignore");
  git(cwd, "commit", "-qm", "fixture");
  const head = git(cwd, "rev-parse", "HEAD");
  const svc = runtime();
  const result = await svc.request(request("team_create", { name: "trees", worktrees: true,
    members: ["clean", "local", "ignored"].map(name => ({ name })),
  })) as { members: {cwd: string}[] };
  const [clean, local, ignored] = result.members.map(m => m.cwd);
  git(local, "commit", "--allow-empty", "-qm", "member work");
  writeFileSync(join(ignored, "cache"), "do not discard");
  const stopped = await svc.request(request("team_stop"));
  expect(stopped).toMatchObject({ retainedWorktrees: [local, ignored] });
  expect(existsSync(clean)).toBeFalse();
  expect(readFileSync(join(ignored, "cache"), "utf8")).toBe("do not discard");
  expect(git(local, "rev-parse", "HEAD")).not.toBe(head);
  expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
});

test("hyperplan stops on incomplete evidence and never persists or authorizes an unreviewed plan", async () => {
  for (const flag of ["--no-review", "--fast"]) expect(() => parseWorkflowOptions("hyperplan", [flag, "topic"])).toThrow("requires");
  const request = { type: "hyperplan" as const, reqId: "a", cwd, topic: "port parser", target: {} };
  const signal = new AbortController().signal;
  await expect(runHyperplan(request, { ...opts, signal, progress() {}, execute: async ({ prompt }) =>
    success(prompt.includes("(skeptic)") ? "" : "partial"),
  })).rejects.toThrow("no output");
  expect(existsSync(join(cwd, ".omp-zsh"))).toBeFalse();
});
