import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCommitPreviewOmpArgs,
  captureSnapshot,
  cleanCommitMessage,
  cmdDiff,
  cmdStatus,
  cmdUndo,
  formatGitCommitCommand,
} from "../src/git.ts";

function initTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "omp-zsh-git-test-"));
  const run = (args: string[]) => {
    const res = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (res.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    }
  };
  run(["init", "-q"]);
  run(["config", "user.name", "Test User"]);
  run(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "a.txt"), "hello\n", "utf8");
  run(["add", "a.txt"]);
  run(["commit", "-q", "-m", "chore: initial commit"]);
  return dir;
}

describe("git helpers (Phase 1)", () => {
  test("cleanCommitMessage and formatGitCommitCommand handle fences, quotes, multi-line, staged, and untracked modes", () => {
    expect(cleanCommitMessage("```\nfeat: add login\n```")).toBe("feat: add login");
    expect(cleanCommitMessage('Commit message:\n"fix: handle empty diff"')).toBe("fix: handle empty diff");

    expect(formatGitCommitCommand("feat: add diff helper", { stagedOnly: true, hasUntracked: false })).toBe(
      "git commit -m 'feat: add diff helper'",
    );
    expect(formatGitCommitCommand("feat: add diff helper", { stagedOnly: false, hasUntracked: false })).toBe(
      "git commit -a -m 'feat: add diff helper'",
    );
    expect(formatGitCommitCommand("feat: add new file", { stagedOnly: false, hasUntracked: true })).toBe(
      "git add -A && git commit -m 'feat: add new file'",
    );
    expect(
      formatGitCommitCommand("feat: multi-line\n\n- item one\n- item two", {
        stagedOnly: true,
        hasUntracked: false,
      }),
    ).toBe("git commit -m 'feat: multi-line' -m '- item one\n- item two'");
  });

  test("buildCommitPreviewOmpArgs uses isolated -p --no-tools flags and optional model/thinking", () => {
    const args = buildCommitPreviewOmpArgs(
      {
        diff: "+const x = 1; // @local-file",
        recentSubjects: "Document @example in API guide",
        stat: " src/a.ts | 1 +",
        stagedOnly: true,
        hasUntracked: false,
        untrackedFiles: [],
      },
      { userContext: "focus on parser", model: "openai/gpt-5-mini:low" },
    );
    expect(args.slice(0, 8)).toEqual([
      "omp",
      "-p",
      "--no-session",
      "--no-tools",
      "--no-extensions",
      "--no-skills",
      "--no-rules",
      "--no-context-files",
    ]);
    expect(args).toContain("--thinking");
    expect(args[args.indexOf("--thinking") + 1]).toBe("low");
    expect(args).toContain("--model");
    expect(args[args.indexOf("--model") + 1]).toBe("openai/gpt-5-mini");
    const prompt = args[args.length - 1];
    expect(prompt).toContain("focus on parser");
    expect(prompt).toContain("+const x = 1; // \\@local-file");
    expect(prompt).toContain("Document \\@example in API guide");
  });

  test("pre-turn snapshot captures dirty + untracked delta without mutating real index, and :undo turn + :undo redo round-trip cleanly", () => {
    const dir = initTempRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "omp-zsh-git-state-"));
    try {
      // Pre-existing dirty edit before the agent turn
      writeFileSync(join(dir, "a.txt"), "hello\nuser edit\n", "utf8");

      const snap = captureSnapshot(dir);
      expect(snap).not.toBeNull();
      // Real index remains clean (nothing staged by snapshot)
      const cached = spawnSync("git", ["diff", "--cached", "--name-only"], { cwd: dir, encoding: "utf8" });
      expect(cached.stdout.trim()).toBe("");

      // Simulate an agent turn: modifies a.txt and adds new untracked file b.txt
      writeFileSync(join(dir, "a.txt"), "hello\nuser edit\nagent edit\n", "utf8");
      writeFileSync(join(dir, "b.txt"), "brand new file\n", "utf8");

      // Undo turn with confirmation -> restores a.txt to pre-turn dirty state and deletes b.txt
      const stateFile = join(stateDir, "undo-state.sh");
      const seenQuestions: string[] = [];
      const undoRc = cmdUndo(
        [
          "--cwd",
          dir,
          "--turn-tree",
          snap!.tree,
          "--turn-root",
          snap!.root,
          "--state-file",
          stateFile,
        ],
        {
          isTTY: true,
          confirm: (q) => {
            seenQuestions.push(q);
            return true;
          },
        },
      );

      expect(undoRc).toBe(0);
      expect(seenQuestions).toEqual(["Revert 2 files from last agent turn? [y/N] "]);
      expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("hello\nuser edit\n");
      expect(existsSync(join(dir, "b.txt"))).toBe(false);

      // Extract saved redo tree from stateFile and run :undo redo
      const stateText = readFileSync(stateFile, "utf8");
      const redoMatch = stateText.match(/OMP_ZSH_UNDO_REDO_TREE='([^']+)'/);
      expect(redoMatch).not.toBeNull();

      const redoRc = cmdUndo(
        [
          "--cwd",
          dir,
          "--redo-tree",
          redoMatch![1],
          "--redo-root",
          snap!.root,
          "--state-file",
          stateFile,
          "--yes",
          "--",
          "redo",
        ],
        { isTTY: true },
      );

      expect(redoRc).toBe(0);
      expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("hello\nuser edit\nagent edit\n");
      expect(existsSync(join(dir, "b.txt"))).toBe(true);
      expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("brand new file\n");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cmdUndo soft-resets tracked :commit while keeping changes staged and clears OMP_ZSH_LAST_COMMIT_SHA", () => {
    const dir = initTempRepo();
    const stateDir = mkdtempSync(join(tmpdir(), "omp-zsh-git-state-"));
    try {
      writeFileSync(join(dir, "a.txt"), "hello\ncommitted change\n", "utf8");
      spawnSync("git", ["add", "a.txt"], { cwd: dir });
      spawnSync("git", ["commit", "-q", "-m", "feat: second commit"], { cwd: dir });
      const headSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
      const stateFile = join(stateDir, "undo-commit.sh");

      // Cancel preserves commit
      const cancelled = cmdUndo(
        ["--cwd", dir, "--last-commit", headSha, "--state-file", stateFile],
        { isTTY: true, confirm: () => false },
      );
      expect(cancelled).toBe(0);
      expect(spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim()).toBe(headSha);

      // Confirm soft-resets HEAD~1 and keeps changes staged
      let prompt = "";
      const rc = cmdUndo(
        ["--cwd", dir, "--last-commit", headSha, "--state-file", stateFile],
        {
          isTTY: true,
          confirm: (q) => {
            prompt = q;
            return true;
          },
        },
      );
      expect(rc).toBe(0);
      expect(prompt).toContain("Soft-reset commit");
      expect(prompt).toContain("feat: second commit");
      expect(spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim()).not.toBe(headSha);
      expect(spawnSync("git", ["diff", "--cached", "--name-only"], { cwd: dir, encoding: "utf8" }).stdout.trim()).toBe("a.txt");
      expect(readFileSync(stateFile, "utf8")).toContain("OMP_ZSH_LAST_COMMIT_SHA=''");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cmdDiff turn and cmdStatus run cleanly on turn changes", () => {
    const dir = initTempRepo();
    try {
      const snap = captureSnapshot(dir)!;
      writeFileSync(join(dir, "c.txt"), "new turn file\n", "utf8");
      expect(cmdDiff(["--cwd", dir, "--turn-tree", snap.tree, "--turn-root", snap.root, "--", "turn"])).toBe(0);
      expect(cmdStatus(["--cwd", dir, "--turn-tree", snap.tree, "--turn-root", snap.root])).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
