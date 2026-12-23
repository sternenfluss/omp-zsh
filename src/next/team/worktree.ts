import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync, rmdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_TERMINAL_PROMPT: "0" },
    timeout: 15000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

export class MemberWorktree {
  readonly path: string;
  private readonly repo: string;
  private readonly base: string;
  private readonly ino: number;
  private readonly dev: number;

  constructor(cwd: string, runId: string, member: string, requested?: string) {
    if (requested && !isAbsolute(requested) && !requested.includes(sep)) {
      throw new Error("worktreePath must be an absolute or relative filesystem path, not a branch name");
    }
    this.repo = realpathSync(git(cwd, "rev-parse", "--show-toplevel"));
    this.base = git(this.repo, "rev-parse", "--verify", "HEAD");
    const target = requested ? resolve(cwd, requested) : join(dirname(this.repo), `omp-team-${runId}-${member}`);
    // Resolve any symlinked ancestor before testing containment or creating directories.
    let parent = dirname(target);
    while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
    const path = this.path = join(realpathSync(parent), target.slice(parent.length));
    if (path === this.repo || path.startsWith(this.repo + sep)) throw new Error(`Worktree must be outside ${this.repo}`);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Never adopt a pre-existing directory, even an empty one accepted by Git.
    mkdirSync(path, { mode: 0o700 });
    const stat = lstatSync(path);
    this.dev = stat.dev;
    this.ino = stat.ino;
    try {
      git(this.repo, "worktree", "add", "--detach", "--", path, this.base);
    } catch (err) {
      try { rmdirSync(path); } catch { /* Git may have removed it or left a partial checkout. */ }
      throw err;
    }
  }

  // Never force-remove. Git also checks for changes between our inspection and removal.
  removeIfUnchanged(): boolean {
    const stat = lstatSync(this.path, { throwIfNoEntry: false });
    if (!stat) return true;
    if (!stat.isDirectory() || stat.dev !== this.dev || stat.ino !== this.ino || realpathSync(this.path) !== this.path ||
      !lstatSync(join(this.path, ".git"), { throwIfNoEntry: false })?.isFile() ||
      git(this.path, "rev-parse", "HEAD") !== this.base || git(this.path, "rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" ||
      git(this.path, "status", "--porcelain", "-z", "--ignored", "--untracked-files=all", "--ignore-submodules=none")) return false;
    git(this.repo, "worktree", "remove", "--", this.path);
    return true;
  }
}
