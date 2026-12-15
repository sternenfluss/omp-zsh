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
  discoverExtensions,
  discoverLocalSkills,
  findCandidateDirs,
  formatDirShellArray,
  formatExtensionPreview,
  formatExtensionRow,
  formatExtensionsSummary,
  formatPluginPreview,
  formatPluginRow,
  formatPresetPreview,
  formatPresetRow,
  formatSkillPreview,
  formatSkillRow,
  formatSshHostPreview,
  formatSshHostRow,
  loadDisabledExtensions,
  loadModelPresets,
  normalizeDirList,
  parsePluginListJson,
  parseSkillListJson,
  parseSshListJson,
  resolveDirectoryPickerOutput,
  resolveUserPath,
  saveModelPresetToConfig,
} from "../src/omp-pickers.ts";

const picker = join(import.meta.dir, "../src/omp-pickers.ts");

describe("model presets", () => {
  test("preset switch preserves base model settings and preset null overrides through save/delete", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-presets-"));
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "project");
      mkdirSync(agentDir);
      mkdirSync(join(cwd, ".omp"), { recursive: true });
      const cfg = join(agentDir, "config.yml");
      writeFileSync(cfg, `
modelRoles: { default: base/main, smol: base/small, plan: base/plan }
defaultThinkingLevel: medium
modelPresets:
  curated:
    modelRoles: { default: preset/main, plan: null }
    defaultThinkingLevel: high
`);
      const preset = loadModelPresets(cwd, agentDir).presets[0]!;
      expect(preset.modelRoles).toEqual({ default: "preset/main", plan: null });
      expect(preset.active).toBe(false);

      applyModelPresetToConfig(preset, { cwd, agentDir });
      const afterSwitch = readFileSync(cfg, "utf8");
      expect(afterSwitch).toContain("modelPreset: curated");
      expect(afterSwitch).toContain("default: base/main");
      expect(afterSwitch).toContain("defaultThinkingLevel: medium");
      expect(loadModelPresets(cwd, agentDir).currentRoles).toEqual({ default: "preset/main", smol: "base/small" });
      expect(loadModelPresets(cwd, agentDir).currentThinking).toBe("high");

      saveModelPresetToConfig("snapshot", { cwd, agentDir });
      expect(readFileSync(cfg, "utf8")).toContain("plan: null");
      deleteModelPresetFromConfig("curated", { cwd, agentDir });
      expect(readFileSync(cfg, "utf8")).not.toContain("modelPreset:");
      expect(readFileSync(cfg, "utf8")).toContain("plan: null");
      expect(readFileSync(cfg, "utf8")).toContain("default: base/main");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps selected preset configuration scoped to its project config", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-presets-"));
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "project");
      mkdirSync(agentDir);
      mkdirSync(join(cwd, ".omp"), { recursive: true });
      const global = "modelPreset: shared\nmodelPresets:\n  shared:\n    modelRoles: { default: global/main }\n";
      writeFileSync(join(agentDir, "config.yml"), global);
      const project = join(cwd, ".omp/config.yml");
      writeFileSync(project, "modelRoles: { default: base/main }\nmodelPresets:\n  local:\n    modelRoles: { default: project/main }\n");
      const { presets } = loadModelPresets(cwd, agentDir);
      applyModelPresetToConfig(presets.find((preset) => preset.name === "local")!, { cwd, agentDir });
      expect(readFileSync(project, "utf8")).toContain("modelPreset: local");
      expect(loadModelPresets(cwd, agentDir).currentRoles.default).toBe("project/main");
      applyModelPresetToConfig(presets.find((preset) => preset.name === "shared")!, { cwd, agentDir });
      expect(readFileSync(project, "utf8")).toContain("modelPreset: shared");
      expect(loadModelPresets(cwd, agentDir).currentRoles.default).toBe("global/main");
      expect(readFileSync(join(agentDir, "config.yml"), "utf8")).toBe(global);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("legacy switch rewrites model settings without modelPreset", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-presets-legacy-"));
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "project");
      mkdirSync(agentDir);
      mkdirSync(cwd);
      const cfg = join(agentDir, "config.yml");
      writeFileSync(cfg, "setupVersion: 3\nmodelRoles: { default: base/main, smol: base/small }\ndefaultThinkingLevel: low\n");
      const preset = {
        name: "legacy", scope: "global" as const, active: false,
        modelRoles: { default: "preset/main", plan: null }, defaultThinkingLevel: "high",
      };
      applyModelPresetToConfig(preset, { cwd, agentDir, legacy: true });
      const saved = readFileSync(cfg, "utf8");
      expect(saved).toContain("setupVersion: 3");
      expect(saved).toContain("default: preset/main");
      expect(saved).toContain("plan: null");
      expect(saved).toContain("defaultThinkingLevel: high");
      expect(saved).not.toContain("modelPreset:");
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

describe("local skills & extensions discovery", () => {
  test("discoverLocalSkills finds project and user SKILL.md files including nested namespaces", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-local-skills-"));
    try {
      const home = join(root, "home");
      const agentDir = join(home, ".omp", "agent");
      const cwd = join(root, "repo");
      mkdirSync(join(cwd, ".omp", "skills", "pdf"), { recursive: true });
      mkdirSync(join(cwd, ".claude", "skills", "team", "deploy"), { recursive: true });
      mkdirSync(join(agentDir, "skills", "notes"), { recursive: true });

      writeFileSync(
        join(cwd, ".omp", "skills", "pdf", "SKILL.md"),
        "---\nname: pdf-tools\ndescription: Extract text and tables from PDFs\n---\n\nUse pdftotext.\n",
      );
      writeFileSync(
        join(cwd, ".claude", "skills", "team", "deploy", "SKILL.md"),
        "---\ndescription: Deploy service\n---\n\nRun deploy.\n",
      );
      writeFileSync(
        join(agentDir, "skills", "notes", "SKILL.md"),
        "# Notes skill\nNo frontmatter.\n",
      );

      const found = discoverLocalSkills(cwd, { agentDir, home });
      expect(found.map((s) => ({ name: s.name, scope: s.scope, desc: s.description }))).toEqual([
        { name: "pdf-tools", scope: "project", desc: "Extract text and tables from PDFs" },
        { name: "deploy", scope: "project", desc: "Deploy service" },
        { name: "notes", scope: "user", desc: undefined },
      ]);
      const preview = formatSkillPreview(found[0], false);
      expect(preview).toContain("Extract text and tables from PDFs");
      expect(preview).toContain("Use pdftotext.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("discoverExtensions loads extensions, skills, mcp, commands, rules, hooks, tools, context, and disabled states", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-ext-status-"));
    try {
      const home = join(root, "home");
      const agentDir = join(home, ".omp", "agent");
      const cwd = join(root, "repo");
      mkdirSync(join(agentDir, "extensions"), { recursive: true });
      mkdirSync(join(cwd, ".omp", "commands"), { recursive: true });
      mkdirSync(join(cwd, ".omp", "rules"), { recursive: true });
      mkdirSync(join(cwd, ".omp", "hooks"), { recursive: true });
      mkdirSync(join(cwd, ".omp", "tools"), { recursive: true });
      mkdirSync(join(cwd, ".omp", "skills", "lint-fix"), { recursive: true });

      writeFileSync(
        join(agentDir, "config.yml"),
        "disabledExtensions:\n  - rule:strict-style\n  - mcp:disabled-by-cfg\n",
      );
      writeFileSync(join(cwd, ".omp/config.yml"), "enabledExtensions:\n  - rule:strict-style\n");
      writeFileSync(join(agentDir, "extensions", "my-ext.ts"), "export default function () {}\n");
      writeFileSync(join(agentDir, "AGENTS.md"), "# User instructions\n");
      writeFileSync(join(cwd, "AGENTS.md"), "# Repo instructions\n");
      writeFileSync(join(cwd, ".omp", "commands", "release.md"), "---\ndescription: Cut a release\n---\nDo release.\n");
      writeFileSync(join(cwd, ".omp", "rules", "strict-style.md"), "# Strict Style\nAlways format.\n");
      writeFileSync(join(cwd, ".omp", "hooks", "pre-edit.sh"), "#!/bin/sh\n");
      writeFileSync(join(cwd, ".omp", "tools", "custom-check.ts"), "export const tool = {};\n");
      writeFileSync(join(cwd, ".omp", "skills", "lint-fix", "SKILL.md"), "---\nname: lint-fix\ndescription: Fix lint\n---\nRun lint.\n");
      writeFileSync(
        join(cwd, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            github: { command: "npx", args: ["-y", "mcp-github"] },
            docs: { url: "https://example.com/sse", enabled: false },
            "disabled-by-cfg": { url: "https://example.com/mcp" },
            "disabled-list": { command: "node" },
          },
          disabledServers: ["disabled-list"],
        }),
      );

      const disabled = loadDisabledExtensions(cwd, { agentDir, home });
      expect(disabled.has("rule:strict-style")).toBe(false);
      expect(disabled.has("mcp:disabled-by-cfg")).toBe(true);

      const items = discoverExtensions(cwd, { agentDir, home, includeCli: false });
      const byName = new Map(items.map((item) => [`${item.kind}:${item.scope}:${item.name}`, item]));

      expect(byName.get("extension:user:my-ext")?.state).toBe("active");
      expect(byName.get("mcp:project:github")).toMatchObject({ state: "active", trigger: "stdio" });
      expect(byName.get("mcp:project:docs")).toMatchObject({ state: "disabled", trigger: "sse" });
      expect(byName.get("mcp:project:disabled-by-cfg")).toMatchObject({ state: "disabled", trigger: "http" });
      expect(byName.get("mcp:project:disabled-list")?.state).toBe("disabled");
      expect(byName.get("skill:project:lint-fix")).toMatchObject({ state: "active", trigger: "/skill:lint-fix" });
      expect(byName.get("command:project:release")).toMatchObject({ state: "active", trigger: "/release", description: "Cut a release" });
      expect(byName.get("rule:project:strict-style")?.state).toBe("active");
      expect(byName.get("hook:project:pre-edit")?.state).toBe("active");
      expect(byName.get("tool:project:custom-check")?.state).toBe("active");
      expect(byName.get("context:project:AGENTS.md")?.state).toBe("active");
      expect(byName.get("context:user:AGENTS.md")?.state).toBe("active");

      const rowText = formatExtensionRow(byName.get("mcp:project:github")!, 9, 15, false);
      expect(rowText).toContain("mcp");
      expect(rowText).toContain("github");
      expect(rowText).toContain("active");
      expect(rowText).toContain("stdio");

      const preview = formatExtensionPreview(byName.get("command:project:release")!, false);
      expect(preview).toContain("Cut a release");
      expect(preview).toContain("Do release.");

      const summary = formatExtensionsSummary(items, false);
      expect(summary).toContain("9 active · 3 disabled");
      expect(summary).toContain("Use :info".toLowerCase().replace("use", "use"));
      expect(summary).toContain(":tui /status");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("extensions CLI lists and filters discovered items headlessly", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-ext-cli-"));
    try {
      const home = join(root, "home");
      const agentDir = join(home, ".omp", "agent");
      const cwd = join(root, "repo");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(join(cwd, ".omp", "commands"), { recursive: true });
      writeFileSync(join(cwd, ".omp", "commands", "deploy.md"), "# Deploy app\n");
      writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { search: { url: "https://example.com/mcp" } } }));

      const res = spawnSync(process.execPath, [picker, "extensions", "--cwd", cwd, "--", "mcp"], {
        encoding: "utf8",
        env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir, NO_COLOR: "1" },
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("search");
      expect(res.stdout).not.toContain("deploy");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("findCandidateDirs includes parent dir and resolveDirectoryPickerOutput accepts any typed path or ctrl-p", () => {
    const root = mkdtempSync(join(tmpdir(), "omp-zsh-move-pick-"));
    try {
      const home = join(root, "home");
      const ws = join(home, "workspace");
      const projA = join(ws, "proj-a");
      const projB = join(ws, "proj-b");
      const other = join(home, "other-dir");
      mkdirSync(join(projA, "src"), { recursive: true });
      mkdirSync(projB, { recursive: true });
      mkdirSync(other, { recursive: true });

      const candidates = findCandidateDirs(projA, home);
      expect(candidates).toContain(ws); // parent dir
      expect(candidates).toContain(projB); // sibling dir
      expect(candidates).toContain(join(projA, "src")); // child dir

      const entries = candidates.map((path) => ({ path }));

      // Explicit ~/other-dir wins even if fzf also had a fuzzy-highlighted line
      expect(
        resolveDirectoryPickerOutput(`~/other-dir\n\n0\t${projB}\n`, entries, projA, home),
      ).toEqual({ kind: "picked", path: other });

      // Explicit relative ../proj-b resolves to existing directory
      expect(
        resolveDirectoryPickerOutput("../proj-b\n\n", entries, projA, home),
      ).toEqual({ kind: "picked", path: projB });

      // Fuzzy-picked candidate index works normally
      const idx = entries.findIndex((e) => e.path === projB);
      expect(
        resolveDirectoryPickerOutput(`proj-b\n\n${idx}\t${projB}\n`, entries, projA, home),
      ).toEqual({ kind: "picked", path: projB });

      // Ctrl-P signals custom path prompt
      expect(
        resolveDirectoryPickerOutput("\nctrl-p\n", entries, projA, home),
      ).toEqual({ kind: "custom" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
