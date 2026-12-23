import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const plugin = resolve(import.meta.dir, "../omp-zsh.plugin.zsh");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omp-zsh-local-ho-"));
  roots.push(root);
  const brief = join(root, "saved brief.log");
  const compacted = join(root, "compacted");
  const session = join(root, "session.jsonl");
  writeFileSync(session, '{"type":"session","id":"active"}\n');
  writeFileSync(join(root, "omp"), `#!${process.execPath}
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const { VERSION, RESULT, BRIEF, COMPACTED } = process.env;
if (process.argv.includes("--version")) { console.log(VERSION); process.exit(Number(process.env.VERSION_EXIT)); }
console.log(JSON.stringify({ type: "ready", supportedProtocolVersions: [1, 2] }));
for await (const cmd of createInterface({ input: process.stdin })) {
  const { type, id, local, customInstructions } = JSON.parse(cmd);
  const response = { type: "response", id, command: type, success: true };
  if (type === "handoff") {
    if (!local || VERSION !== "omp/19.8.3") {
      writeFileSync(COMPACTED, customInstructions || "unfocused");
    } else if (customInstructions !== undefined) {
      response.success = false;
      response.error = "Local handoff does not take custom instructions";
    } else if (RESULT === "empty") response.data = null;
    else if (RESULT === "no-path") response.data = {};
    else {
      if (RESULT !== "missing") writeFileSync(BRIEF, JSON.stringify({requests:["test task"]}));
      response.data = { savedPath: BRIEF, sessionId: "different" };
    }
  }
  console.log(JSON.stringify(response));
}
`, { mode: 0o755 });
  const run = (command: string, version = "omp/19.8.3", result = "saved", versionExit = 0) => spawnSync("zsh", ["-fc", `
source "$1"
export OMP_ZSH_SESSION_ID=active OMP_ZSH_SESSION_FILE="$SESSION" OMP_ZSH_BTW_ID=aside
export OMP_ZSH_PREV_SESSION_ID=previous OMP_ZSH_MODEL=probe/primary OMP_ZSH_MODEL_OVERRIDE=probe/other
_omp_zsh_dispatch "$2"
rc=$?
[[ "$OMP_ZSH_SESSION_ID:$OMP_ZSH_PREV_SESSION_ID:$OMP_ZSH_BTW_ID:$OMP_ZSH_MODEL:$OMP_ZSH_MODEL_OVERRIDE" == active:previous:aside:probe/primary:probe/other && "$OMP_ZSH_SESSION_FILE" == "$SESSION" ]] || exit 42
exit $rc
`, "local-handoff", plugin, command], {
    cwd: root, encoding: "utf8", timeout: 5000,
    env: {
      ...process.env, HOME: root, PATH: `${root}:${process.env.PATH}`, PI_CODING_AGENT_DIR: root,
      OMP_ZSH_DAEMON_DIR: root, VERSION: version, VERSION_EXIT: String(versionExit), RESULT: result,
      BRIEF: brief, COMPACTED: compacted, SESSION: session,
    },
  });
  return { run, brief, compacted };
}

describe("local handoff", () => {
  test("both spellings return only the artifact path without applying session changes", () => {
    const { run, brief, compacted } = fixture();
    for (const cmd of [":handoff --local", ":ho --local"]) {
      const res = run(cmd);
      expect(res.status).toBe(0);
      expect(res.stdout).toBe(`${brief}\n`);
      expect(JSON.parse(readFileSync(brief, "utf8")).requests).toEqual(["test task"]);
      rmSync(brief);
    }
    expect(existsSync(compacted)).toBe(false);
  });

  test("older v2 runtimes and unknown versions never receive local handoff as compaction", () => {
    const { run, compacted } = fixture();
    for (const version of ["omp/19.8.2", "omp/19.8.3-rc.1", "unknown"]) {
      const res = run(":ho --local", version);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("19.8.3");
      expect(existsSync(compacted)).toBe(false);
    }
    const failed = run(":ho --local", "omp/19.8.11", "saved", 1);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("19.8.3");
    expect(existsSync(compacted)).toBe(false);
    expect(run(":handoff focus on tests", "omp/19.8.2").status).toBe(0);
    expect(readFileSync(compacted, "utf8")).toBe("focus on tests");
  });

  test("a focus cannot turn local mode into a model-backed handoff", () => {
    const { run, brief, compacted } = fixture();
    for (const cmd of [":ho --local focus", ":handoff focus --local", ":ho --local=focus"]) {
      const res = run(cmd);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("Usage: :handoff --local");
    }
    expect(existsSync(brief)).toBe(false);
    expect(existsSync(compacted)).toBe(false);
  });

  test("reports an empty branch, missing response path or missing artifact as a failure", () => {
    const { run, compacted } = fixture();
    for (const [kind, message] of [["empty", "No recorded task"], ["no-path", "no local handoff path"], ["missing", "file not found"]] as const) {
      const res = run(":handoff --local", "omp/19.8.3", kind);
      expect(res.status).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain(message);
    }
    expect(existsSync(compacted)).toBe(false);
  });
});
