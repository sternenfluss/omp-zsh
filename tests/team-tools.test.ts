import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatTeamResult, parseTeamCommand } from "../src/next/team/cli.ts";

test("create distinguishes named specs from inline workers and splits only the selector", () => {
  const spec = parseTeamCommand(["create", "audit", "--panes", "tmux"]);
  expect(spec.args).not.toHaveProperty("members");
  expect(spec.args).not.toHaveProperty("worktrees");
  const prompt = "check a=b:c\n--worktrees $(pwd)";
  const inline = parseTeamCommand(["create", "audit", `scout:review=${prompt}`, "other"]);
  expect(inline.args.members).toEqual([{ name: "scout", subagent_type: "review", prompt }, { name: "other" }]);
  expect(inline.args).not.toHaveProperty("worktrees");
  expect(() => parseTeamCommand(["create", "audit", "worker:=bad"])).toThrow();
  expect(() => parseTeamCommand(["create", "audit", "--panes", "shell"])).toThrow();
});

test("mailbox text is not parsed as identity, and destructive commands require exact flags", () => {
  const request = parseTeamCommand(["send", "*", "--session", "other", "--force", "--json"]);
  expect(request.args).toEqual({ to: "*", message: "--session other --force --json" });
  expect(() => parseTeamCommand(["send", "*", "  "])).toThrow();
  expect(() => parseTeamCommand(["delete", "--force", "wrong-team"])).toThrow();
  expect(() => parseTeamCommand(["stop", "wrong-team"])).toThrow();
  expect(() => parseTeamCommand(["task", "add", "--token", "other", "task"])).toThrow();
});

test("editing task notes need not reset a claim, and conflicting updates are rejected", () => {
  const update = parseTeamCommand(["task", "update", "7", "--notes", "Have a fix"]);
  expect(update.args.status).toBeUndefined();
  expect(update.args.owner).toBeUndefined();
  expect(update.args.notes).toBe("Have a fix");
  expect(() => parseTeamCommand(["task", "update", "7", "blocked", "waiting", "--notes", "finished"])).toThrow();
  expect(() => parseTeamCommand(["task", "update", "7", "finished"])).toThrow();
  expect(() => parseTeamCommand(["task", "update", "7"])).toThrow();
});

test("status keeps worker diagnostics and mailbox text but strips terminal control sequences", () => {
  const output = formatTeamResult("team_status", {
    name: "dev", runId: "run", tasks: [],
    members: [{ name: "worker", cwd: "/repo/wt", status: "failed", output: "partial\x1b[2J", error: "timeout" }],
    messages: [{ from: "worker", to: "lead", message: "\x1b]52;c;Zm9v\x07retry?" }],
  });
  expect(output).toContain("/repo/wt");
  expect(output).toContain("partial");
  expect(output).toContain("timeout");
  expect(output).toContain("retry?");
  expect(output).not.toMatch(/[\x1b\x07]|Zm9v/);
});

test("offline list finds declared teams without launching a daemon; status does not invent an empty team", () => {
  const root = mkdtempSync(join(tmpdir(), "omp-team-cli-"));
  try {
    const cwd = join(root, "project");
    const daemon = join(root, "daemon");
    for (const [dir, name] of [[root, "shared"], [cwd, "local"], [cwd, "shared"]] as const) {
      const path = join(dir, ".omp-zsh/teams", name);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "config.json"), JSON.stringify({ name, members: [{ name: "worker" }] }));
    }
    const run = (command: string) => spawnSync(process.execPath, [
      join(import.meta.dir, "../src/next/team/cli.ts"), "--shell-pid", String(process.pid), "--session", "", "--model", "", "--", "--json", command,
    ], { cwd, env: { HOME: root, PATH: process.env.PATH, OMP_ZSH_DAEMON_DIR: daemon }, encoding: "utf8" });
    const list = run("list");
    expect(list.status).toBe(0);
    expect(JSON.parse(list.stdout).declared.sort()).toEqual(["local", "shared"]);
    const status = run("status");
    expect(status.status).not.toBe(0);
    expect(status.stderr).toContain(":team create");
    expect(existsSync(daemon)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
