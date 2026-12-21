import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGoalArgs } from "../src/goal.ts";
import {
  parseWorkflowCli,
  parseWorkflowOptions,
  workflowCompletions,
  workflowPromptIndices,
} from "../src/next/workflow-options.ts";

describe("workflow options before dispatch", () => {
  test("goal controls, launcher separation and literal user arguments are distinct", () => {
    expect(parseWorkflowOptions(">", ["--bg", "pause"])).toMatchObject({
      goalOp: "pause", promptIndices: [], backgroundIndex: 0,
    });
    const words = ["-b", "1.25k", "--", "drop", "--loop", "--bg", "--model", "verbatim"];
    const goal = parseWorkflowOptions("goal", words);
    expect(goal).toMatchObject({
      kind: "goal", goalOp: "create", objective: "drop --loop --bg --model verbatim", tokenBudget: 1250,
      background: false, promptIndices: [3, 4, 5, 6, 7],
    });
    expect(goal.backgroundIndex).toBeUndefined();
    expect(parseGoalArgs(["--session", "a", "--model", "default", "--", ...words])).toMatchObject({
      op: "create", sessionId: "a", model: "default", objective: goal.objective, tokenBudget: 1250,
    });
    expect(workflowPromptIndices(">", ["create", "ask", "--token-budget=2m", "orchestrate"])).toEqual([1, 3]);
    expect(workflowPromptIndices("goal", ["drop", "--yes"])).toEqual([]);
  });

  test("all Ralph selectors keep promises, models, checks and limits out of prose", () => {
    const words = ["--completion-promise", "orchestrate DONE", "fix", "--max-iterations=3", "-m", "model:high",
      "--check=echo one", "the\nparser", "-c", "printf 'two words'", "--background"];
    for (const cmd of [">", "goal", "loop", "ralph"]) {
      expect(parseWorkflowOptions(cmd, words)).toMatchObject({
        kind: "ralph", objective: "fix the\nparser", promptIndices: [2, 7], completionPromise: "orchestrate DONE",
        maxIterations: 3, model: "model:high", checkCommands: ["echo one", "printf 'two words'"],
        backgroundIndex: 10, verifyGate: true, preview: "Background · Ralph · max 3 · gate on",
      });
    }
    expect(parseWorkflowOptions("goal", ["--loop", "pause", "--no-verify"]).preview).toBe("Ralph · max 5 · gate off");
    expect(parseWorkflowOptions("goal", ["--promise=--bg", "task"])).toMatchObject({
      kind: "ralph", background: false, completionPromise: "--bg", objective: "task",
    });
    expect(parseWorkflowOptions(">", ["task", "--qa"])).toMatchObject({ kind: "ralph", verifyGate: true });
  });

  test("deep planning aliases share stage options and only the topic is prose", () => {
    const words = ["--slug", "orchestrate", "--fast", "review", "--max-reviews=3", "this", "--", "--no-review"];
    for (const cmd of ["plan", "p"]) {
      expect(parseWorkflowOptions(cmd, ["deep", ...words])).toMatchObject({
        kind: "ulw-plan", planSlug: "orchestrate", fast: true, maxReviews: 3, promptIndices: [4, 6, 8],
        objective: "review this --no-review",
      });
      expect(workflowPromptIndices(cmd, ["review", "orchestrate"])).toEqual([]);
      expect(workflowPromptIndices(cmd, ["ordinary", "topic"])).toEqual([]);
    }
    expect(parseWorkflowOptions("uplan", words)).toEqual(parseWorkflowOptions("ulw-plan", words));
    expect(parseWorkflowCli("ulw-plan", ["--session", "s", ...words])).toMatchObject({
      sessionId: "s", fast: true, objective: "review this --no-review",
    });
    expect(workflowCompletions("p", "deep")).toEqual(workflowCompletions("uplan"));
    expect(workflowCompletions("goal").some(row => row.startsWith("--check\t"))).toBe(true);
    expect(workflowCompletions("verify").some(row => row.startsWith("--ship\t"))).toBe(false);
  });

  test("execution aliases never consume an unambiguous slug as an optional worktree path", () => {
    const expected = { kind: "ulw-execute", planSlug: "parser", worktreePath: true, verifyGate: true, background: true, promptIndices: [] };
    for (const cmd of ["ulw-execute", "uexec", "start-work"]) {
      expect(parseWorkflowOptions(cmd, ["--worktree", "parser", "--bg"])).toMatchObject(expected);
      expect(parseWorkflowOptions(cmd, ["--worktree", "../dir with spaces", "parser", "--ship"])).toMatchObject({
        planSlug: "parser", worktreePath: "../dir with spaces", ship: true, makePr: true,
      });
    }
    expect(parseWorkflowOptions("plan", ["execute", "parser", "--worktree", "--bg"])).toMatchObject({ ...expected, backgroundIndex: 3 });
    expect(parseWorkflowOptions("p", ["exec", "--slug=parser", "--bg", "--worktree"])).toMatchObject(expected);
    expect(parseWorkflowOptions("bd", ["resume", "parser", "--worktree", "--bg"])).toMatchObject(expected);
    expect(parseWorkflowOptions("boulder", ["resume", "--worktree=branch", "--max=2"])).toMatchObject({
      worktreePath: "branch", maxIterations: 2, kind: "ulw-execute",
    });
    expect(workflowPromptIndices("boulder", ["notepad", "orchestrate"])).toEqual([]);
  });

  test("standalone verification excludes metadata but retains literal trailing flags", () => {
    const words = ["--plan=workflowz", "--qa", "--check", "echo jevify", "audit", "-c=echo orchestrate", "--", "--check", "chillax"];
    const expected = {
      planSlug: "workflowz", checkCommands: ["echo jevify", "echo orchestrate"], includeQa: true,
      objective: "audit --check chillax", promptIndices: [4, 7, 8],
    };
    expect(parseWorkflowOptions("vg", words)).toMatchObject(expected);
    expect(parseWorkflowCli("verify", words)).toMatchObject(expected);
  });

  test("reject mixed owners, gate contradictions, bad values and unknown flags", () => {
    const invalid: [string, string[]][] = [
      ["goal", ["--max", "3", "--budget", "1k", "task"]], [">", ["-b=20k", "--loop", "task"]],
      ["goal", ["--budget=", "task"]], ["goal", ["--budget=0.5", "task"]], ["goal", ["--budget", "1k"]],
      ["goal", ["--loop"]], ["goal", ["--no-verify", "--qa", "task"]], ["goal", ["fix", "--unknown"]],
      ["loop", ["--check", "false", "--no-verify-gate", "task"]], ["loop", ["task", "--promise", "--bg"]],
      ["ralph", ["--max=3x", "task"]], ["ralph", ["--max", "0", "task"]], ["ralph", ["--max", "-1", "task"]],
      ["ralph", ["--max-iterations=9007199254740992", "task"]], ["ralph", ["--promise=", "task"]],
      ["verify", ["--check", "  "]], ["verify", ["--qa=false"]], ["verify", ["-c"]],
      ["plan", ["execute", "one", "two"]], ["plan", ["deep", "--max-reviews", "1.2", "topic"]],
      ["uplan", ["--slug", "--fast", "topic"]], ["uplan", ["--fast"]], ["bd", ["pause", "--ship"]],
      ["uexec", ["--worktree="]], ["uexec", ["--slug", "../bad"]], ["uexec", ["--no-verify", "--check=test"]],
    ];
    for (const [cmd, args] of invalid) expect(() => parseWorkflowOptions(cmd, args)).toThrow();
  });

  test("an invalid verification invocation never runs a preceding local check or writes receipts", () => {
    const cwd = mkdtempSync(join(tmpdir(), "omp-zsh-invalid-check-"));
    try {
      const result = Bun.spawnSync([
        process.execPath, join(import.meta.dir, "../src/next/verify-gate.ts"),
        "--check", "touch executed; exit 1", "--plan=",
      ], { cwd, stderr: "pipe", stdout: "pipe" });
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain("--plan");
      expect(existsSync(join(cwd, "executed"))).toBe(false);
      expect(existsSync(join(cwd, ".omp-zsh"))).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
