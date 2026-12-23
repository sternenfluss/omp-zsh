import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeWorktrees, worktreeDestination } from "../src/worktrees.ts";

test("linked Git records override stale managed branch names without losing ovnfs or detached checkouts", () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-worktree-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: dir, env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8",
    });
    git("init", "-q", "-b", "base");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "commit", "--allow-empty", "-qm", "base");
    const linked = join(dir, "with space");
    const detached = join(dir, "detached\ncheckout");
    git("worktree", "add", "-q", "-b", "topic", linked);
    git("worktree", "lock", "--reason", "keep this", linked);
    git("worktree", "add", "-q", "--detach", detached);
    const ovnfs = join(dir, "virtual");
    const orphan = join(dir, "old");
    const rows = mergeWorktrees(git("worktree", "list", "--porcelain", "-z"), [
      { path: linked, kind: "pr-checkout", parentRepo: dir, branch: "stale" },
      { path: ovnfs, kind: "ovnfs", parentRepo: dir, branch: "overlay" },
      { path: orphan, kind: "pr-checkout", orphanReason: "missing parent" },
      { path: "../untrusted", kind: "ovnfs" },
    ]);
    expect(rows.size).toBe(5);
    expect(rows.get(dir)?.branch).toBe("base");
    expect(rows.get(linked)).toMatchObject({ kind: "pr-checkout", locked: "keep this", branch: "topic" });
    expect(rows.get(detached)?.head).toBe(git("rev-parse", "HEAD").trim());
    expect(rows.get(detached)?.branch).toBeUndefined();
    expect(rows.get(ovnfs)).toMatchObject({ kind: "ovnfs", branch: "overlay", parentRepo: dir });
    expect(rows.get(orphan)?.unavailable).toBe("missing parent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an RPC acknowledgement, a different branch or a warning alone cannot redirect the shell", () => {
  const git = "Warning: hook\nMoved to worktree /tmp/with spaces on branch team/api (checked out, uncommitted changes carried over).\n";
  expect(worktreeDestination(git, "team/api")).toBe("/tmp/with spaces");
  expect(worktreeDestination(git, "team/ui")).toBeUndefined();
  expect(worktreeDestination("Worktree creation failed: already exists", "team/api")).toBeUndefined();
  expect(worktreeDestination("", "team/api")).toBeUndefined();
  const mount = "Moved to ovnfs checkout abc at /tmp/isolation on branch wt/automatic (started from clean HEAD; `ovnfs land abc` lands its commits).\nWarning: hook";
  expect(worktreeDestination(mount, "")).toBe("/tmp/isolation");
});
