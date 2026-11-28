import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyAddDir,
  applyModelPresetToConfig,
  applyRemoveDir,
  deleteModelPresetFromConfig,
  findCandidateDirs,
  formatDirShellArray,
  formatPluginPreview,
  formatPluginRow,
  formatPresetPreview,
  formatPresetRow,
  formatSkillPreview,
  formatSkillRow,
  formatSshHostPreview,
  formatSshHostRow,
  loadModelPresets,
  normalizeDirList,
  parsePluginListJson,
  parseSkillListJson,
  parseSshListJson,
  resolveUserPath,
  saveModelPresetToConfig,
} from "../src/omp-pickers.ts";

const picker = join(import.meta.dir, "../src/omp-pickers.ts");

describe("model presets", () => {
  test("merges scopes and matches all roles plus thinking regardless of role order", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-presets-"));
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "project");
      mkdirSync(agentDir);
      mkdirSync(join(cwd, ".omp"), { recursive: true });
      writeFileSync(join(agentDir, "config.yml"), `
modelRoles:
  default: provider/global
  smol: provider/smol
  removed: provider/old
  plan: provider/plan
defaultThinkingLevel: medium
modelPresets:
  work:
    modelRoles: { default: provider/global }
  global-only:
    modelRoles: { default: provider/global, smol: provider/smol, plan: provider/plan }
    defaultThinkingLevel: medium
  wrong-thinking:
    modelRoles: { default: provider/project, smol: provider/smol, plan: provider/plan }
    defaultThinkingLevel: medium
  extra-role:
    modelRoles: { default: provider/project, smol: provider/smol, plan: provider/plan, extra: provider/extra }
    defaultThinkingLevel: high
  missing-role:
    modelRoles: { default: provider/project, smol: provider/smol }
    defaultThinkingLevel: high
`);
      writeFileSync(join(cwd, ".omp/config.yaml"), `
modelRoles: { default: provider/project, removed: null }
defaultThinkingLevel: high
modelPresets:
  work:
    modelRoles: { plan: provider/plan, smol: provider/smol, default: provider/project }
    defaultThinkingLevel: high
`);
      const { presets, currentRoles, currentThinking } = loadModelPresets(cwd, agentDir);
      expect(currentRoles).toEqual({ default: "provider/project", smol: "provider/smol", plan: "provider/plan" });
      expect(currentThinking).toBe("high");
      expect(presets.map(({ name, scope, active }) => [name, scope, active])).toEqual([
        ["extra-role", "global", false],
        ["global-only", "global", false],
        ["missing-role", "global", false],
        ["work", "project", true],
        ["wrong-thinking", "global", false],
      ]);
      expect(presets.find(({ name }) => name === "work")?.modelRoles.default).toBe("provider/project");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("skips invalid YAML, accepts the alternate extension, and tolerates missing files", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-presets-"));
    try {
      const cwd = join(root, "no-project-config");
      writeFileSync(join(root, "config.yml"), "modelRoles: [unterminated\n");
      expect(loadModelPresets(cwd, root)).toEqual({ presets: [], currentRoles: {}, currentThinking: undefined });
      writeFileSync(join(root, "config.yaml"), `
modelRoles: { default: provider/global }
modelPresets:
  global:
    modelRoles: { default: provider/global }
  invalid: true
`);
      expect(loadModelPresets(cwd, root).presets).toEqual([{
        name: "global", scope: "global", modelRoles: { default: "provider/global" },
        defaultThinkingLevel: undefined, active: true,
      }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("formats preset scope, active state, model roles, and thinking in plain text or ANSI", () => {
    const entry = {
      name: "work", scope: "project" as const, active: true,
      modelRoles: { default: "provider/main", plan: "provider/plan" }, defaultThinkingLevel: "high",
    };
    expect(formatPresetRow(entry, 6, false)).toBe("* work    project · provider/main · high");
    expect(formatPresetRow({ ...entry, active: false }, 6, false)).toStartWith("  work");
    expect(formatPresetRow(entry, 6, true)).toContain("\x1b[32m*\x1b[0m");
    expect(formatPresetPreview(entry, false)).toBe([
      "work", "", "Scope: project", "Active: yes", "Default thinking: high",
      "default: provider/main", "plan: provider/plan",
    ].join("\n"));
    expect(formatPresetPreview(entry, true)).toContain("\x1b[");
  });
});

describe("SSH hosts", () => {
  test("preserves same-name hosts across scopes and reads alternate field names", () => {
    const hosts = parseSshListJson(JSON.stringify({
      project: { dev: { host: "dev.internal", user: "alice", port: 2222, key: "/tmp/id", desc: "Development" } },
      user: { dev: { hostname: "2001:db8::1", username: "bob", port: "22", compat: true } },
    }));
    expect(hosts).toHaveLength(2);
    expect(hosts[0]).toMatchObject({
      name: "dev", scope: "project", host: "dev.internal", user: "alice", port: 2222,
      identityFile: "/tmp/id", description: "Development",
    });
    expect(formatSshHostRow(hosts[1], 8, false)).toContain("user · bob@[2001:db8::1]:22");
    expect(formatSshHostPreview(hosts[0], false)).toContain("Identity file: /tmp/id");
    expect(formatSshHostPreview(hosts[1], false)).toContain("Compatibility mode: yes");
  });

  test("accepts a flat list and skips unusable records", () => {
    expect(parseSshListJson('[{"id":"home","address":"localhost","scope":"user"},{"host":"unnamed"},null]'))
      .toMatchObject([{ name: "home", host: "localhost", scope: "user" }]);
    expect(parseSshListJson("invalid JSON")).toEqual([]);
  });
});

describe("plugins", () => {
  test("handles grouped and flat lists, including disabled, feature, and source metadata", () => {
    const entries = parsePluginListJson(JSON.stringify({
      npm: [{ name: "@user/npm-plugin", version: "1.2.0", enabled: false, features: ["commands", { id: "tools" }] }],
      marketplace: [{
        id: "market/plugin", scope: "project", manifest: { description: "A plugin", features: { ui: true } },
        entries: [{ version: "4.3.2", installPath: "/opt/plugin", enabled: true }],
      }],
    }));
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      name: "@user/npm-plugin", id: "@user/npm-plugin", version: "1.2.0", enabled: false,
      features: ["commands", "tools"], source: "npm",
    });
    expect(entries[1]).toMatchObject({
      id: "market/plugin", scope: "project", source: "marketplace", features: ["ui"], version: "4.3.2", enabled: true,
    });
    expect(formatPluginRow(entries[0], 8, false)).toContain("1.2.0 · disabled · npm");
    expect(formatPluginPreview(entries[1], false)).toContain("Path: /opt/plugin\nDescription: A plugin");
    expect(parsePluginListJson('[{"id":"flat","name":"Flat","source":"local","disabled":false},{}]'))
      .toMatchObject([{ id: "flat", name: "Flat", source: "local", enabled: true }]);
    expect(parsePluginListJson("null")).toEqual([]);
  });
});

describe("skills", () => {
  test("ignores list warnings and supports array and wrapped search results", () => {
    const installed = parseSkillListJson(JSON.stringify({
      skills: [{ name: "@alice/notes", version: "2.1.0", scope: "global", path: "/skills/notes" }],
      warnings: ["A warning"],
    }));
    expect(installed).toMatchObject([{ id: "@alice/notes", spec: "@alice/notes", version: "2.1.0", scope: "global" }]);
    const results = [{ name: "notes", scope: "alice", latestVersion: "2.2.0", description: "Take notes" }];
    for (const body of [results, { skills: results }, { results }, { items: results }, { hits: results }]) {
      const entries = parseSkillListJson(JSON.stringify(body));
      expect(entries).toMatchObject([{
        id: "@alice/notes", spec: "@alice/notes", name: "notes", version: "2.2.0", description: "Take notes",
      }]);
      expect(formatSkillRow(entries[0], 8, false)).toContain("Take notes");
      expect(formatSkillPreview(entries[0], false)).toContain("Spec: @alice/notes");
    }
  });

  test("recovers registry packages and install scope from native discovered skill metadata", () => {
    const list = parseSkillListJson(JSON.stringify({ skills: [
      { name: "note-writer", source: "skillshare:user", filePath: "/store/@alice/notes/2.2.0/SKILL.md" },
      { name: "local", source: "native:project", filePath: "/workspace/.omp/skills/local/SKILL.md" },
    ] }));
    expect(list).toMatchObject([
      { id: "@alice/notes", spec: "@alice/notes", name: "note-writer", version: "2.2.0", scope: "user" },
      { id: "local", name: "local", scope: "project", path: "/workspace/.omp/skills/local/SKILL.md" },
    ]);
    expect(parseSkillListJson('[{"id":"id","spec":"@alice/notes@beta"},{}]'))
      .toMatchObject([{ id: "id", spec: "@alice/notes@beta" }]);
    expect(parseSkillListJson('{"warnings":["none"]}')).toEqual([]);
    expect(parseSkillListJson("invalid JSON")).toEqual([]);
  });
});

describe("extra directories", () => {
  test("resolves and deduplicates without stripping meaningful spaces", () => {
    expect(normalizeDirList(["lib", "./lib/", "", "  ", "../extra", "/opt/data", " dir "], "/work/project"))
      .toEqual(["/work/project/lib", "/work/extra", "/opt/data", "/work/project/ dir "]);
  });

  test("formats an empty array and quotes special characters for Zsh", () => {
    expect(formatDirShellArray([])).toBe("OMP_ZSH_EXTRA_DIRS=( )");
    expect(formatDirShellArray(["/work/one", "/work/it's $HOME; `cmd`", "/work/new\nline"]))
      .toBe("OMP_ZSH_EXTRA_DIRS=( '/work/one' '/work/it'\\''s $HOME; `cmd`' '/work/new\nline' )");
  });

  test("writes shell state for add, remove, and noninteractive listing", () => {
    const cwd = mkdtempSync(join(tmpdir(), "omp-zsh-dirs-"));
    try {
      const dir = join(cwd, "space's folder");
      const stateFile = join(cwd, "state");
      mkdirSync(dir);
      const run = (...args: string[]) => spawnSync(process.execPath, [
        picker, "dirs", "--cwd", cwd, "--state-file", stateFile, ...args,
      ], { encoding: "utf8" });
      const add = run("--", "add", "space's folder");
      expect(add.status).toBe(0);
      const added = readFileSync(stateFile, "utf8");
      expect(added).toStartWith(`${formatDirShellArray([dir])}\nOMP_ZSH_DIRS_ACTION='add'\n`);
      expect(added).toContain("OMP_ZSH_DIRS_MSG='Added directory:");
      expect(added).not.toContain("OMP_ZSH_CD_TARGET");
      const list = run("--extra-dir", dir);
      expect(list.status).toBe(0);
      expect(list.stdout).toBe(`${cwd}  [primary]\n${dir}  [extra]\n`);
      const remove = run("--extra-dir", dir, "--", "remove", "space's folder");
      expect(remove.status).toBe(0);
      expect(readFileSync(stateFile, "utf8")).toStartWith("OMP_ZSH_EXTRA_DIRS=( )\nOMP_ZSH_DIRS_ACTION='remove'\n");
      const invalid = run("--", "add", "missing");
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain("No such directory:");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("saves, applies, and deletes model presets in config.yml while preserving unrelated keys and comments", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-preset-persist-"));
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "proj");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(cwd, { recursive: true });
      const cfgPath = join(agentDir, "config.yml");
      writeFileSync(
        cfgPath,
        "# User comment\nsetupVersion: 3\nmodelRoles:\n  default: aigo-gemini/gemini-4-neon\n  smol: openai/gpt-4o-mini\nupdate:\n  auto: false\n",
      );

      saveModelPresetToConfig("daily", { cwd, agentDir, overrideModel: "anthropic/claude-opus-4-6:high" });
      const loaded1 = loadModelPresets(cwd, agentDir);
      expect(loaded1.presets.map((p) => p.name)).toEqual(["daily"]);
      expect(loaded1.presets[0]?.modelRoles.default).toBe("anthropic/claude-opus-4-6");
      expect(loaded1.presets[0]?.modelRoles.smol).toBe("openai/gpt-4o-mini");
      expect(loaded1.presets[0]?.defaultThinkingLevel).toBe("high");
      // Unrelated keys and comments preserved
      const raw1 = readFileSync(cfgPath, "utf8");
      expect(raw1).toContain("# User comment");
      expect(raw1).toContain("setupVersion: 3");
      expect(raw1).toContain("auto: false");

      // Apply preset updates global modelRoles and defaultThinkingLevel
      applyModelPresetToConfig(loaded1.presets[0]!, { cwd, agentDir });
      const loaded2 = loadModelPresets(cwd, agentDir);
      expect(loaded2.currentRoles.default).toBe("anthropic/claude-opus-4-6");
      expect(loaded2.currentThinking).toBe("high");
      expect(loaded2.presets[0]?.active).toBe(true);

      // Delete removes preset cleanly
      const del = deleteModelPresetFromConfig("daily", { cwd, agentDir });
      expect(del.deleted).toBe(true);
      expect(loadModelPresets(cwd, agentDir).presets).toEqual([]);
      expect(readFileSync(cfgPath, "utf8")).toContain("setupVersion: 3");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("dir-remove-live removes extra dir without touching primary and updates live list", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-dirs-live-test-"));
    try {
      const liveFile = join(root, "live.json");
      const cwd = join(root, "main");
      const d1 = join(root, "extra1");
      const d2 = join(root, "extra2");
      writeFileSync(liveFile, JSON.stringify({ cwd, paths: [d1, d2], removedCount: 0, addedCount: 0 }));

      // Index 0 ([primary]) is never removed
      expect(spawnSync(process.execPath, [picker, "dir-remove-live", liveFile, "0"]).status).toBe(0);
      expect(JSON.parse(readFileSync(liveFile, "utf8")).paths).toEqual([d1, d2]);

      // Index 1 removes extra1, keeping extra2
      expect(spawnSync(process.execPath, [picker, "dir-remove-live", liveFile, "1"]).status).toBe(0);
      const after = JSON.parse(readFileSync(liveFile, "utf8"));
      expect(after.paths).toEqual([d2]);
      expect(after.removedCount).toBe(1);

      const listed = spawnSync(process.execPath, [picker, "dir-list-live", liveFile], { encoding: "utf8" });
      expect(listed.status).toBe(0);
      expect(listed.stdout).toBe(`0\t${cwd}  [primary]\n1\t${d2}\n`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resolveUserPath expands ~ and ~/...; applyAddDir/applyRemoveDir guard non-existent, file, primary, and sibling dirs", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-dir-guards-"));
    try {
      const fakeHome = join(root, "home");
      const ws = join(fakeHome, "workspace");
      const proj = join(ws, "omp-zsh");
      const sibling = join(ws, "browser");
      const sub = join(proj, "src");
      const filePath = join(proj, "README.md");
      mkdirSync(sibling, { recursive: true });
      mkdirSync(sub, { recursive: true });
      writeFileSync(filePath, "hi");

      expect(resolveUserPath("~", proj, fakeHome)).toBe(fakeHome);
      expect(resolveUserPath("~/workspace/browser", proj, fakeHome)).toBe(sibling);
      expect(resolveUserPath("../browser", proj, fakeHome)).toBe(sibling);

      // findCandidateDirs includes sibling directories (not just subdirs of cwd!)
      const cands = findCandidateDirs(proj, fakeHome);
      expect(cands).toContain(sibling);
      expect(cands).toContain(sub);
      expect(cands).not.toContain(proj);

      const paths: string[] = [];
      // Add sibling via ~/...
      const added = applyAddDir("~/workspace/browser", proj, paths, fakeHome);
      expect(added).toEqual({ ok: true, changed: true, path: sibling, message: `Added directory: ${sibling}` });
      expect(paths).toEqual([sibling]);

      // Duplicate add is non-fatal with explicit message
      expect(applyAddDir("~/workspace/browser", proj, paths, fakeHome)).toMatchObject({
        ok: true,
        changed: false,
      });

      // Missing path vs regular file vs primary cwd
      expect(applyAddDir("~/workspace/nope", proj, paths, fakeHome)).toMatchObject({
        ok: false,
        message: `No such directory: ${join(ws, "nope")}`,
      });
      expect(applyAddDir("README.md", proj, paths, fakeHome)).toMatchObject({
        ok: false,
        message: `Not a directory: ${filePath}`,
      });
      expect(applyAddDir(".", proj, paths, fakeHome)).toMatchObject({
        ok: false,
        message: `Already the primary working directory: ${proj}`,
      });

      // Remove guards: primary cwd, non-added path, and valid ~/... path
      expect(applyRemoveDir(".", proj, paths, fakeHome)).toMatchObject({
        ok: false,
        message: `Cannot remove primary working directory (${proj}); use :move to change it.`,
      });
      expect(applyRemoveDir("~/workspace/nope", proj, paths, fakeHome)).toMatchObject({
        ok: false,
        message: `Not an extra directory: ${join(ws, "nope")}`,
      });
      expect(applyRemoveDir("~/workspace/browser", proj, paths, fakeHome)).toEqual({
        ok: true,
        changed: true,
        path: sibling,
        message: `Removed directory: ${sibling}`,
      });
      expect(paths).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("dirs anchors [primary] to active session cwd even when shell cd'd elsewhere", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-dirs-session-cwd-"));
    try {
      const dirA = join(root, "dirA");
      const dirB = join(root, "dirB");
      const stateFile = join(root, "state");
      const sessionFile = join(root, "2026-11-29T01-00-00-000Z_aaaa1111.jsonl");
      mkdirSync(dirA);
      mkdirSync(dirB);
      writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "aaaa1111", cwd: dirA })}\n`);

      const listed = spawnSync(
        process.execPath,
        [picker, "dirs", "--cwd", dirB, "--session-file", sessionFile, "--state-file", stateFile],
        { encoding: "utf8" },
      );
      expect(listed.status).toBe(0);
      expect(listed.stdout).toContain(`${dirA}  [primary]`);
      expect(listed.stdout).toContain(`shell cwd: ${dirB}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
