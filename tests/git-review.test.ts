import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureSnapshot, resolveGitRepo } from "../src/git.ts";
import { buildGitReview } from "../src/git-review.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omp-zsh-review-test-"));
  dirs.push(root);
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" });
  const write = (name: string, text: string) => writeFileSync(join(root, name), text);
  const cli = (args: string[], cwd = root, extraEnv: Record<string, string> = {}) =>
    spawnSync(process.execPath, [join(import.meta.dir, "../src/git-review.ts"), ...args], {
      cwd, env: { ...env, ...extraEnv }, encoding: "utf8",
    });
  git("init", "-q");
  git("config", "user.name", "Test User");
  git("config", "user.email", "test@example.com");
  write("tracked", "original\n");
  write("other", "untouched\n");
  git("add", ".");
  git("commit", "-qm", "initial");
  return { root, git, write, cli };
}

test("file selection keeps staged and unstaged lines, confines literal paths and leaves the index alone", () => {
  const { root, write, git } = fixture();
  const name = ":(glob)* $(touch INJECTED) 'x'\nnext";
  write("tracked", "staged\n");
  git("add", "tracked");
  write("tracked", "staged\nunstaged\n");
  write("other", "unrelated dirty file\n");
  write(name, "explicit new file\n");
  write("private", "private untracked content\n");
  const index = git("ls-files", "--stage");
  const repo = resolveGitRepo(root)!;
  const review = buildGitReview(repo, { kind: "files", paths: ["tracked", name] });
  expect(review).toContain("+staged\n+unstaged");
  expect(review).toContain("+explicit new file");
  expect(review).not.toContain("unrelated");
  expect(review).not.toContain("private");
  expect(existsSync(join(root, "INJECTED"))).toBe(false);
  expect(git("ls-files", "--stage")).toBe(index);
  const staged = buildGitReview(repo, { kind: "staged" });
  expect(staged).toContain("+staged");
  expect(staged).not.toContain("+unstaged");
  expect(staged).not.toContain("explicit new file");
  const broad = buildGitReview(repo, { kind: "diff" });
  expect(broad).toContain("unrelated dirty file");
  expect(broad).not.toContain("private");
  expect(broad).not.toContain("explicit new file");
});

test("a patch cannot request an attachment or a model by mentioning it", () => {
  const { root, write } = fixture();
  write("tracked", "prose @private @\"other\" (`@diagram.png`) ^model a@b.example\n");
  const scoped = buildGitReview(resolveGitRepo(root)!, { kind: "files", paths: ["tracked"] });
  expect(scoped).toContain("+prose \\@private \\@\"other\" (`\\@diagram.png`) \\^model a@b.example");
  expect(scoped).toContain("@@ -1 +1 @@");
});

test("CLI resolves paths from a subdirectory without interpreting flags, pathspecs or focus as Git options", () => {
  const { root, cli, write } = fixture();
  const subdir = join(root, "sub dir");
  mkdirSync(subdir);
  write("sub dir/--output=pwned", "literal file\n");
  write("sub dir/:(glob)*", "literal pathspec\n");
  write("sub dir/unrelated", "private\n");
  write("tracked", "outside selection\n");
  const selected = cli(["ask", "look", "closely", "--", "--output=pwned", ":(glob)*"], subdir);
  expect(selected.status).toBe(0);
  expect(selected.stdout).toContain("Focus: look closely");
  expect(selected.stdout).toContain("+literal file");
  expect(selected.stdout).toContain("+literal pathspec");
  expect(selected.stdout).not.toContain("private");
  expect(selected.stdout).not.toContain("outside selection");
  const implicit = cli(["review", "../tracked", "edge cases"], subdir);
  expect(implicit.stdout).toContain("+outside selection");
  expect(implicit.stdout).toContain("Focus: edge cases");
  expect(implicit.stdout).not.toContain("literal file");
  const prose = cli(["ask", "--output=pwned", "risk"]);
  expect(prose.stdout).toContain("+outside selection");
  expect(existsSync(join(root, "pwned"))).toBe(false);
});

test("review isolates one commit, ask includes the worktree, and ranges preserve merge-base semantics", () => {
  const { git, write, cli } = fixture();
  git("checkout", "-qb", "left");
  write("other", "left change\n");
  git("commit", "-qam", "left");
  git("checkout", "-qb", "right", "HEAD~1");
  write("tracked", "right change\n");
  git("commit", "-qam", "right");
  write("tracked", "dirty change\n");
  const single = cli(["review", "HEAD", "correctness"]).stdout;
  expect(single).toContain("+right change");
  expect(single).not.toContain("untouched");
  expect(single).not.toContain("dirty change");
  expect(single).toContain("Focus: correctness");
  expect(cli(["ask", "HEAD"]).stdout).toContain("-right change\n+dirty change");
  const direct = cli(["review", "left..right"]).stdout;
  expect(direct).toContain("-left change");
  expect(direct).toContain("+right change");
  expect(direct).not.toContain("dirty change");
  const base = cli(["ask", "left...right"]).stdout;
  expect(base).not.toContain("left change");
  expect(base).toContain("+right change");
  expect(cli(["review", "left..missing"]).status).not.toBe(0);
  expect(cli(["review", "HEAD~99"]).status).not.toBe(0);
  expect(cli(["ask", "--staged"]).status).not.toBe(0);
});

test("last-turn review compares trees, not HEAD or index, and rejects other worktrees", () => {
  const { root, write, cli } = fixture();
  write("tracked", "pre-existing dirty edit\n");
  write("new", "before turn\n");
  const snap = captureSnapshot(root)!;
  const env = { OMP_ZSH_LAST_TURN_ROOT: snap.root, OMP_ZSH_LAST_TURN_TREE: snap.tree };
  write("new", "after turn\n");
  write("other", "also changed\n");
  const review = cli(["ask", "turn", "--", "new"], root, env);
  expect(review.stdout).toContain("-before turn\n+after turn");
  expect(review.stdout).not.toContain("pre-existing dirty edit");
  expect(review.stdout).not.toContain("also changed");
  const mismatch = cli(["review", "turn"], root, { ...env, OMP_ZSH_LAST_TURN_ROOT: join(root, "other") });
  expect(mismatch.status).not.toBe(0);
  expect(mismatch.stderr).toContain("snapshot");
  expect(mismatch.stdout).toBe("");
});

test("clean, empty and out-of-repository selections cannot fall back to a broader review", () => {
  const { root, write, cli } = fixture();
  const repo = resolveGitRepo(root)!;
  write("private", "untracked\n");
  expect(() => buildGitReview(repo, { kind: "diff" })).toThrow(/No changes/);
  write("tracked", "changed\n");
  expect(() => buildGitReview(repo, { kind: "files", paths: [] })).toThrow();
  expect(() => buildGitReview(repo, { kind: "files", paths: ["other"] })).toThrow(/No changes/);
  expect(() => buildGitReview(repo, { kind: "commit", ref: "--all" })).toThrow();
  for (const args of [["ask", "--"], ["ask", "--", ".."], ["ask", "--", "missing"], ["review", "turn"]]) {
    const result = cli(args);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
  }
});

test("external diff and textconv stay disabled; multibyte evidence is safely bounded", () => {
  const { root, git, write } = fixture();
  git("config", "diff.external", "false");
  git("config", "diff.custom.textconv", "false");
  write(".gitattributes", "tracked diff=custom\n");
  write("tracked", `\x1b[2J${"界".repeat(25_000)}\n`);
  const review = buildGitReview(resolveGitRepo(root)!, { kind: "diff" });
  expect(review).toContain("[diff truncated]");
  expect(review).toContain("界");
  expect(review).not.toContain("\x1b");
  expect(review).not.toContain("\ufffd");
  expect(Buffer.byteLength(review)).toBeLessThan(26 * 1024);
});
