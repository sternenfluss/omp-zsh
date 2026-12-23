import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../src/git.ts";
import { editChanges, editStash, listChanges, listStashes } from "../src/git-ui.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omp-zsh-git-panel-"));
  roots.push(root);
  function git(...args: string[]) {
    const result = runGit(args, root);
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout;
  }
  function change(path: string) {
    const row = listChanges(root).find(row => row.path === path);
    if (!row) throw new Error(`Missing change: ${path}`);
    return row;
  }
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(root, "tracked"), "base\n");
  git("add", "tracked");
  git("commit", "-qm", "base");
  return { root, git, change };
}

describe("Git panel selection safety", () => {
  test("bulk toggles only literal filenames, with a count and no changes on refusal", () => {
    const { root, git, change } = fixture();
    const names = [":(glob)**", "--all\t'\n\x1b[2J "];
    for (const name of [...names, "unrelated"]) writeFileSync(join(root, name), "content");
    writeFileSync(join(root, "tracked"), "other work\n");
    const selected = names.map(change);
    editChanges(root, selected, false, question => {
      expect(question).toContain("Stage 2");
      expect(question).not.toContain("\x1b");
      return false;
    });
    expect(git("diff", "--cached", "--name-only")).toBe("");
    editChanges(root, selected, false, () => true);
    expect(git("diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean).sort()).toEqual([...names].sort());
    editChanges(root, names.map(change), false, () => true);
    expect(git("diff", "--cached", "--name-only")).toBe("");
  });

  test("unstaging a rename resets both sides, not another staged file", () => {
    const { root, git, change } = fixture();
    const name = "new\n name";
    git("mv", "tracked", name);
    writeFileSync(join(root, "other"), "another file\n");
    git("add", "other");
    editChanges(root, [change(name)], false);
    expect(git("diff", "--cached", "--name-only")).toBe("other\n");
    expect(readFileSync(join(root, name), "utf8")).toBe("base\n");
  });

  test("discard restores from the index and unlinks only the selected symlink", () => {
    const { root, git, change } = fixture();
    const tracked = join(root, "tracked");
    writeFileSync(tracked, "staged\n");
    git("add", "tracked");
    writeFileSync(tracked, "unstaged\n");
    writeFileSync(join(root, "keep"), "keep\n");
    symlinkSync("keep", join(root, "*"));
    editChanges(root, [change("tracked"), change("*")], true, question => {
      expect(question).toContain("1 unstaged");
      expect(question).toContain("1 untracked");
      return true;
    });
    expect(git("show", ":tracked")).toBe("staged\n");
    expect(readFileSync(tracked, "utf8")).toBe("staged\n");
    expect(existsSync(join(root, "*"))).toBe(false);
    expect(readFileSync(join(root, "keep"), "utf8")).toBe("keep\n");
    expect(() => editChanges(root, [change("tracked")], true, () => true)).toThrow(/Unstage first/);
  });

  test("declines directory pathspecs and stale deletes before any bulk mutation", () => {
    const { root, git, change } = fixture();
    const tracked = join(root, "tracked");
    unlinkSync(tracked);
    mkdirSync(tracked);
    writeFileSync(join(tracked, "inside"), "do not stage this\n");
    expect(() => editChanges(root, [change("tracked")], false)).toThrow(/ambiguous/);
    expect(() => editChanges(root, [change("tracked/inside")], false)).toThrow(/ambiguous/);
    expect(git("diff", "--cached", "--name-only")).toBe("");
    const paths = ["first", "second"];
    for (const name of paths) writeFileSync(join(root, name), "new");
    expect(() => editChanges(root, paths.map(change), true, () => {
      writeFileSync(join(root, "second"), "replaced during confirm");
      return true;
    })).toThrow(/changed/);
    expect(readFileSync(join(root, "first"), "utf8")).toBe("new");
    expect(readFileSync(join(root, "second"), "utf8")).toBe("replaced during confirm");
  });

  test("unmerged paths cannot be accidentally staged or discarded", () => {
    const { root, git, change } = fixture();
    git("switch", "-qc", "topic");
    writeFileSync(join(root, "tracked"), "theirs\n");
    git("commit", "-qam", "theirs");
    git("switch", "-q", "main");
    writeFileSync(join(root, "tracked"), "ours\n");
    git("commit", "-qam", "ours");
    expect(runGit(["merge", "topic"], root).status).toBe(1);
    const conflict = change("tracked");
    for (const discard of [false, true]) {
      expect(() => editChanges(root, [conflict], discard, () => true)).toThrow(/conflicts/);
    }
    expect(git("diff", "--diff-filter=U", "--name-only")).toBe("tracked\n");
  });

  test("a renumbered shared stash is never dropped in place of the chosen ID", () => {
    const { root, git } = fixture();
    writeFileSync(join(root, "tracked"), "first\n");
    git("stash", "push", "-m", "first");
    const [first] = listStashes(root);
    expect(() => editStash(root, first, true, () => {
      writeFileSync(join(root, "tracked"), "second\n");
      git("stash", "push", "-m", "second");
      return true;
    })).toThrow(/changed/);
    const [newest, older] = listStashes(root);
    expect(older.oid).toBe(first.oid);
    editStash(root, older, false, () => true);
    expect(readFileSync(join(root, "tracked"), "utf8")).toBe("first\n");
    editStash(root, older, true, () => false);
    expect(git("rev-parse", "stash@{1}").trim()).toBe(first.oid);
    editStash(root, older, true, () => true);
    expect(git("stash", "list", "--format=%H")).toBe(`${newest.oid}\n`);
  });
});
