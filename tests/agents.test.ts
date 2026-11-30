import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  compileAgentRunnerArgs,
  discoverAgents,
  discoverCustomCommands,
  discoverPersistedSubagents,
  findAgentByName,
  formatAgentPreview,
  formatPsPreview,
  formatSubagentPreview,
  getCycleOrder,
  nextCycleAgent,
  parseAgentMarkdown,
  parsePsJson,
  scaffoldAgentFile,
  updateTaskAgentOverride,
} from "../src/agents.ts";
import { extractPromptImages } from "../src/rpc-ui.ts";
import { buildRunnerOmpCmd, parseArgs } from "../src/runner.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase-2 agent registry, compiler, overrides, :ps, and persisted :hub", () => {
  test("parseAgentMarkdown parses standard omp + omp-zsh extension frontmatter and rejects reserved names", () => {
    const parsed = parseAgentMarkdown(
      `---
name: Architect
description: Designs implementation plans without editing project files
tools: [read, grep, glob, find, lsp, todo]
spawns: [scout]
model: "@plan"
thinking-level: high
prewalk: false
advisor: true
autoloadSkills: [architecture, rust]
mode: primary
prompt-mode: append
approval-mode: write
service-tier: priority
badge: "🏛"
aliases: [arch-custom]
---

Produce concise architectural plans with invariants.
`,
      "project",
      "/repo/.omp/agents/architect.md",
    );

    expect(parsed).not.toBeNull();
    expect(parsed!.name).toBe("architect");
    expect(parsed!.mode).toBe("primary");
    expect(parsed!.source).toBe("project");
    expect(parsed!.tools).toEqual(["read", "grep", "glob", "find", "lsp", "todo"]);
    expect(parsed!.spawns).toEqual(["scout"]);
    expect(parsed!.model).toBe("@plan");
    expect(parsed!.thinkingLevel).toBe("high");
    expect(parsed!.prewalk).toBe(false);
    expect(parsed!.advisor).toBe(true);
    expect(parsed!.autoloadSkills).toEqual(["architecture", "rust"]);
    expect(parsed!.promptMode).toBe("append");
    expect(parsed!.approvalMode).toBe("write");
    expect(parsed!.serviceTier).toBe("priority");
    expect(parsed!.badge).toBe("🏛");
    expect(parsed!.aliases).toEqual(["arch-custom"]);
    expect(parsed!.systemPrompt).toBe("Produce concise architectural plans with invariants.");

    // Reserved sentinel names rejected (matching omp parseAgentFields)
    expect(
      parseAgentMarkdown("---\nname: main\ndescription: invalid\n---\nbody", "project"),
    ).toBeNull();
    expect(
      parseAgentMarkdown("---\nname: sub\ndescription: invalid\n---\nbody", "user"),
    ).toBeNull();
    expect(parseAgentMarkdown("no frontmatter here", "project")).toBeNull();
  });

  test("discoverAgents applies precedence project > user > plugin > bundled/builtin and merges config overrides", () => {
    const root = makeTempDir("omp-zsh-agents-disc-");
    const agentDir = join(root, "agent-dir");
    const repoDir = join(root, "repo");
    const subDir = join(repoDir, "packages", "app");
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    mkdirSync(join(repoDir, ".omp", "agents"), { recursive: true });
    mkdirSync(subDir, { recursive: true });
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    mkdirSync(join(agentDir, "plugins", "node_modules", "ext-one", "agents"), { recursive: true });

    // Plugin agent
    writeFileSync(
      join(agentDir, "plugins", "node_modules", "ext-one", "agents", "helper.md"),
      "---\nname: helper\ndescription: From plugin\nmode: all\n---\nPlugin prompt\n",
    );
    // User agent overrides plugin + adds user-only agent
    writeFileSync(
      join(agentDir, "agents", "helper.md"),
      "---\nname: helper\ndescription: From user\nmode: primary\nmodel: openai/gpt-5.2\n---\nUser prompt\n",
    );
    writeFileSync(
      join(agentDir, "agents", "mentor.md"),
      "---\nname: mentor\ndescription: User mentor\n---\nTeach clearly.\n",
    );
    // Project agent overrides user agent and built-in plan
    writeFileSync(
      join(repoDir, ".omp", "agents", "helper.md"),
      "---\nname: helper\ndescription: From project\nmode: primary\nmodel: anthropic/claude-opus-4-6\n---\nProject prompt\n",
    );
    writeFileSync(
      join(agentDir, "config.yml"),
      `modelRoles:\n  plan: anthropic/claude-opus-4-6\n  smol: openai/gpt-5-mini\ntask:\n  agentModelOverrides:\n    mentor: google/gemini-2.5-pro\n  agentPrewalk:\n    mentor: true\n  agentAdvisor:\n    mentor: true\n`,
    );

    const discovered = discoverAgents(subDir, agentDir);
    const helper = findAgentByName(discovered, "helper");
    expect(helper?.source).toBe("project");
    expect(helper?.description).toBe("From project");
    expect(helper?.model).toBe("anthropic/claude-opus-4-6");

    const mentor = findAgentByName(discovered, "mentor");
    expect(mentor?.source).toBe("user");
    expect(mentor?.mode).toBe("primary");
    expect(mentor?.overrideModel).toBe("google/gemini-2.5-pro");
    expect(mentor?.overridePrewalk).toBe(true);
    expect(mentor?.overrideAdvisor).toBe(true);

    // Cycle order puts build first, followed by primary agents (excludes subagents/all)
    const cycle = getCycleOrder(discovered).map((a) => a.name);
    expect(cycle[0]).toBe("build");
    expect(cycle).toContain("plan");
    expect(cycle).toContain("ask");
    expect(cycle).toContain("helper");
    expect(cycle).toContain("mentor");
    expect(cycle).not.toContain("task");
    expect(cycle).not.toContain("sonic");

    expect(nextCycleAgent(discovered, "")?.name).toBe("plan");
    expect(nextCycleAgent(discovered, cycle[cycle.length - 1])?.name).toBe("build");
  });

  test("compileAgentRunnerArgs compiles @role models, thinking, prompt-mode, prewalk, advisor, skills, and respects overrides", () => {
    const root = makeTempDir("omp-zsh-agents-comp-");
    const agentDir = join(root, "agent-dir");
    const repoDir = join(root, "repo");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(repoDir, ".omp", "agents"), { recursive: true });
    writeFileSync(
      join(agentDir, "config.yml"),
      "modelRoles:\n  default: openai/gpt-5.2\n  plan: anthropic/claude-opus-4-6\n",
    );
    writeFileSync(
      join(repoDir, ".omp", "agents", "strict.md"),
      `---
name: strict
description: Strict reviewer
mode: primary
model: "@plan"
thinking-level: high
tools: [read, grep, lsp]
autoloadSkills: [audit]
prewalk: openai/gpt-5-mini
advisor: true
approval-mode: always-ask
service-tier: priority
prompt-mode: replace
badge: "🔒"
---

Replace system prompt body.
`,
    );

    const agents = discoverAgents(repoDir, agentDir);
    const strict = findAgentByName(agents, "strict")!;
    const compiled = compileAgentRunnerArgs(strict, { cwd: repoDir, agentDir });
    expect(compiled.badge).toBe("🔒");
    expect(compiled.resolvedModel).toBe("anthropic/claude-opus-4-6:high");
    expect(compiled.runnerArgs).toEqual([
      "--model",
      "anthropic/claude-opus-4-6:high",
      "--tools",
      "read,grep,lsp",
      "--skills",
      "audit",
      "--system-prompt",
      "Replace system prompt body.",
      "--prewalk-into",
      "openai/gpt-5-mini",
      "--advisor",
      "--approval-mode",
      "always-ask",
      "--service-tier",
      "priority",
    ]);

    // Verify runner.ts parses & forwards all compiled flags into omp command
    const parsed = parseArgs([...compiled.runnerArgs, "--", "audit auth"]);
    const cmd = buildRunnerOmpCmd(parsed, {});
    expect(cmd).toContain("--model");
    expect(cmd).toContain("anthropic/claude-opus-4-6");
    expect(cmd).toContain("--thinking");
    expect(cmd).toContain("high");
    expect(cmd).toContain("--tools");
    expect(cmd).toContain("read,grep,lsp");
    expect(cmd).toContain("--skills");
    expect(cmd).toContain("audit");
    expect(cmd).toContain("--system-prompt");
    expect(cmd).toContain("Replace system prompt body.");
    expect(cmd).toContain("--prewalk-into");
    expect(cmd).toContain("openai/gpt-5-mini");
    expect(cmd).toContain("--advisor");
    expect(cmd).toContain("--approval-mode");
    expect(cmd).toContain("always-ask");
    expect(cmd).toContain("--service-tier");
    expect(cmd).toContain("priority");

    // Shell overrides suppress agent's default model/tier/approval
    const overridden = compileAgentRunnerArgs(strict, {
      cwd: repoDir,
      agentDir,
      hasModelOverride: true,
      hasServiceTierOverride: true,
      hasApprovalOverride: true,
    });
    expect(overridden.runnerArgs).not.toContain("--model");
    expect(overridden.runnerArgs).not.toContain("--service-tier");
    expect(overridden.runnerArgs).not.toContain("--approval-mode");
  });

  test("updateTaskAgentOverride preserves unrelated config.yml keys and updates task.agent* maps cleanly", () => {
    const dir = makeTempDir("omp-zsh-agents-cfg-");
    const cfgPath = join(dir, "config.yml");
    writeFileSync(
      cfgPath,
      `modelRoles:\n  default: openai/gpt-5.2\ntask:\n  maxConcurrency: 16\n`,
    );

    updateTaskAgentOverride("scout", "agentModelOverrides", "openai/gpt-5-mini", dir);
    updateTaskAgentOverride("scout", "agentPrewalk", true, dir);
    updateTaskAgentOverride("reviewer", "agentAdvisor", true, dir);

    const content = readFileSync(cfgPath, "utf8");
    expect(content).toContain("default: openai/gpt-5.2");
    expect(content).toContain("maxConcurrency: 16");

    const agents = discoverAgents(dir, dir);
    expect(findAgentByName(agents, "scout")?.overrideModel).toBe("openai/gpt-5-mini");
    expect(findAgentByName(agents, "scout")?.overridePrewalk).toBe(true);
    expect(findAgentByName(agents, "reviewer")?.overrideAdvisor).toBe(true);

    // Clear override
    updateTaskAgentOverride("scout", "agentModelOverrides", null, dir);
    const refreshed = discoverAgents(dir, dir);
    expect(findAgentByName(refreshed, "scout")?.overrideModel).toBeUndefined();
    expect(findAgentByName(refreshed, "scout")?.overridePrewalk).toBe(true);
  });

  test("scaffoldAgentFile creates valid parseable template and rejects reserved names", () => {
    const dir = makeTempDir("omp-zsh-agents-scaff-");
    const { filePath, created } = scaffoldAgentFile("My Helper", "project", dir, dir);
    expect(created).toBe(true);
    expect(existsSync(filePath)).toBe(true);
    const parsed = parseAgentMarkdown(readFileSync(filePath, "utf8"), "project", filePath);
    expect(parsed?.name).toBe("my-helper");
    expect(parsed?.mode).toBe("primary");
    expect(formatAgentPreview(
      { ...parsed!, disabled: false },
      "my-helper",
      dir,
      dir,
    )).toContain("[active]");

    expect(() => scaffoldAgentFile("main", "project", dir, dir)).toThrow();
    expect(() => scaffoldAgentFile("sub", "project", dir, dir)).toThrow();
  });

  test("parsePsJson and formatPsPreview parse omp ps --json reports", () => {
    const sample = JSON.stringify({
      daemon: { pid: 1234, build: "19.3.0" },
      reports: [
        {
          scope: { kind: "project", dir: "/tmp/proj" },
          units: [
            {
              id: "unit-1",
              kind: "proc",
              key: "web",
              label: "Dev server",
              state: "ready",
              pids: [4321],
              restartCount: 1,
              outputBytes: 256,
              leases: 2,
              command: "bun run dev",
              cwd: "/tmp/proj",
            },
          ],
        },
      ],
    });
    const parsed = parsePsJson(sample);
    expect(parsed.daemon?.pid).toBe(1234);
    expect(parsed.units).toHaveLength(1);
    expect(parsed.units[0].key).toBe("web");
    const preview = formatPsPreview(parsed.units[0], "listening on :3000\n");
    expect(preview).toContain("Dev server");
    expect(preview).toContain("listening on :3000");
  });

  test("discoverPersistedSubagents scans nested subagent JSONLs and renders transcript previews", () => {
    const dir = makeTempDir("omp-zsh-agents-hub-");
    const rootSess = join(dir, "2026-11-30_abc123.jsonl");
    const subDir = join(dir, "2026-11-30_abc123", "subagents");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(rootSess, JSON.stringify({ type: "session", id: "abc123" }) + "\n");

    const childFile = join(subDir, "ScoutAuth.jsonl");
    writeFileSync(
      childFile,
      [
        JSON.stringify({ type: "session", id: "sub-1", agent: "scout" }),
        JSON.stringify({ type: "model_change", model: "openai/gpt-5-mini" }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: [{ type: "text", text: "Find auth middleware" }] },
        }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            model: "openai/gpt-5-mini",
            usage: { totalTokens: 1500, cost: { total: 0.004 } },
            content: [
              { type: "toolCall", name: "grep", arguments: {} },
              { type: "text", text: "Found auth middleware in src/auth.ts:12." },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const found = discoverPersistedSubagents(rootSess);
    expect(found).toHaveLength(1);
    expect(found[0].agentType).toBe("scout");
    expect(found[0].model).toBe("openai/gpt-5-mini");
    expect(found[0].requests).toBe(1);
    expect(found[0].toolsUsed).toBe(1);
    expect(found[0].tokens).toBe(1500);
    expect(found[0].firstUserPrompt).toBe("Find auth middleware");

    const preview = formatSubagentPreview(childFile);
    expect(preview).toContain("ScoutAuth");
    expect(preview).toContain("Find auth middleware");
    expect(preview).toContain("src/auth.ts:12");
  });

  test("bin/omp-starship-model renders OMP_ZSH_AGENT badge when non-default and hides for build", () => {
    const dir = makeTempDir("omp-zsh-agents-star-");
    const starshipBin = resolve(import.meta.dir, "../bin/omp-starship-model");
    writeFileSync(join(dir, "config.yml"), "modelRoles:\n  default: openai/gpt-5.2\n");

    const baseEnv = {
      ...process.env,
      PI_CODING_AGENT_DIR: dir,
      NO_COLOR: "1",
      OMP_ZSH_SESSION_ID: "",
      OMP_ZSH_SESSION_FILE: "",
      OMP_ZSH_MODEL: "",
      OMP_ZSH_MODEL_OVERRIDE: "",
    };

    const resBuild = Bun.spawnSync(["sh", starshipBin], {
      cwd: dir,
      env: { ...baseEnv, OMP_ZSH_AGENT: "" },
      stdout: "pipe",
    });
    expect(resBuild.stdout.toString().trim()).toBe("π openai/gpt-5.2");

    const resPlan = Bun.spawnSync(["sh", starshipBin], {
      cwd: dir,
      env: { ...baseEnv, OMP_ZSH_AGENT: "plan", OMP_ZSH_AGENT_BADGE: "📐" },
      stdout: "pipe",
    });
    expect(resPlan.stdout.toString().trim()).toBe("π [📐 plan] openai/gpt-5.2");

    // Color mode emits yellow-bold agent badge
    const resColor = Bun.spawnSync(["sh", starshipBin], {
      cwd: dir,
      env: { ...baseEnv, NO_COLOR: "", OMP_ZSH_AGENT: "scout", OMP_ZSH_AGENT_BADGE: "🧭" },
      stdout: "pipe",
    });
    expect(resColor.stdout.toString()).toContain("\x1b[1;33m🧭 scout\x1b[0m");
  });

  test("Zsh plugin wires :agent switching, cycle, :<agent> one-shot, sticky agent injection, and omp-agent syntax highlighting", () => {
    const dir = makeTempDir("omp-zsh-agents-zsh-");
    const repoDir = join(dir, "repo");
    const agentDir = join(dir, "agent-dir");
    const logFile = join(dir, "runner.log");
    mkdirSync(join(repoDir, ".omp", "agents"), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "config.yml"),
      "modelRoles:\n  default: openai/gpt-5.2\n  plan: anthropic/claude-opus-4-6\n  smol: openai/gpt-5-mini\n",
    );
    writeFileSync(
      join(repoDir, ".omp", "agents", "writer.md"),
      `---
name: writer
description: Technical docs writer
mode: primary
tools: [read, edit, write]
model: "@smol"
badge: "✍"
---

Write crisp technical docs.
`,
    );

    const pluginPath = resolve(import.meta.dir, "../omp-zsh.plugin.zsh");
    const script = `
export PI_CODING_AGENT_DIR=${JSON.stringify(agentDir)}
cd ${JSON.stringify(repoDir)}
source ${JSON.stringify(pluginPath)}

# Spy only on runner.ts calls while keeping real src/agents.ts
bun() {
  if [[ "$1" == */src/runner.ts ]]; then
    print -r -- "RUNNER:$*" >> ${JSON.stringify(logFile)}
    return 0
  fi
  command bun "$@"
}

# 1. Switch sticky agent to writer, verify env + :info + prompt compilation
_omp_zsh_dispatch ":agent writer"
print -r -- "AGENT_AFTER_WRITER=\${OMP_ZSH_AGENT}|\${OMP_ZSH_AGENT_BADGE}"
_omp_zsh_dispatch ": document the API"

# 2. Toggle back via ':agent -' -> build
_omp_zsh_dispatch ":agent -"
print -r -- "AGENT_AFTER_DASH=\${OMP_ZSH_AGENT}"

# 3. Cycle via ':agent cycle' (build -> plan)
_omp_zsh_dispatch ":agent cycle"
print -r -- "AGENT_AFTER_CYCLE=\${OMP_ZSH_AGENT}"

# 4. Reset to build, then run one-shot ':writer polish README'
_omp_zsh_dispatch ":agent reset"
_omp_zsh_dispatch ":writer polish README"
# Next normal turn should restore default coding model (openai/gpt-5.2)
_omp_zsh_dispatch ": implement feature"

# 5. Syntax highlighting for custom :writer and built-in :scout
typeset -gA ZSH_HIGHLIGHT_STYLES=(
  omp-prefix PREFIX
  omp-command CMD
  omp-agent AGENT
  omp-command-unknown UNK
  omp-subcommand SUB
  omp-flag FLAG
  omp-arg ARG
  omp-prompt PROMPT
  omp-file-ref FILE
  omp-inline-code CODE
  omp-model MODEL
)
check_hl() {
  BUFFER="$1"
  region_highlight=()
  _omp_zsh_highlight_paint
  local -a cleaned=("\${region_highlight[@]//, memo=zsh-syntax-highlighting/}")
  print -r -- "HL:$1 => \${(j:, :)cleaned}"
}
check_hl ":writer polish @README.md"
check_hl ":scout locate auth"
check_hl ":agent cycle"
check_hl ":agents ui"
`;

    const res = Bun.spawnSync(["zsh", "-fc", script], { stdout: "pipe", stderr: "pipe" });
    expect(res.exitCode).toBe(0);
    const out = res.stdout.toString();
    expect(out).toContain("AGENT_AFTER_WRITER=writer|✍");
    expect(out).toContain("AGENT_AFTER_DASH=");
    expect(out).toContain("AGENT_AFTER_CYCLE=plan");
    expect(out).toContain(
      "HL::writer polish @README.md => 0 1 PREFIX, 1 7 AGENT, 7 25 PROMPT, 15 25 FILE",
    );
    expect(out).toContain("HL::scout locate auth => 0 1 PREFIX, 1 6 AGENT, 6 18 PROMPT");
    expect(out).toContain("HL::agent cycle => 0 1 PREFIX, 1 6 CMD, 7 12 SUB");
    expect(out).toContain("HL::agents ui => 0 1 PREFIX, 1 7 CMD, 8 10 SUB");

    const runs = readFileSync(logFile, "utf8").trim().split("\n");
    expect(runs).toHaveLength(3);
    // Sticky writer turn injects model @smol -> openai/gpt-5-mini, tools, prompt
    expect(runs[0]).toContain("--model openai/gpt-5-mini");
    expect(runs[0]).toContain("--tools read,edit,write");
    expect(runs[0]).toContain("Write crisp technical docs.");
    expect(runs[0]).toEndWith("-- document the API");
    // One-shot :writer turn injects writer flags
    expect(runs[1]).toContain("--model openai/gpt-5-mini");
    expect(runs[1]).toContain("--tools read,edit,write");
    expect(runs[1]).toEndWith("-- polish README");
    // Next normal turn on build restores default coding model openai/gpt-5.2
    expect(runs[2]).toContain("--model openai/gpt-5.2");
    expect(runs[2]).not.toContain("--tools read,edit,write");
    expect(runs[2]).toEndWith("-- implement feature");
  });

  test("extractPromptImages handles quoted paths with spaces (@\"...\" and @'...')", () => {
    const dir = makeTempDir("omp-zsh-paste-img-");
    const img = join(dir, "my screenshot 1.png");
    writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const dq = extractPromptImages(`explain @"${img}" please`, dir);
    expect(dq.images).toHaveLength(1);
    expect(dq.images[0].mimeType).toBe("image/png");
    expect(dq.message).toBe(`explain [image: ${img}] please`);

    const sq = extractPromptImages(`explain @'${img}' please`, dir);
    expect(sq.images).toHaveLength(1);
    expect(sq.message).toBe(`explain [image: ${img}] please`);
  });

  test("discoverCustomCommands discovers .omp/commands/*.md with project precedence over user", () => {
    const dir = makeTempDir("omp-zsh-custom-cmds-");
    const repo = join(dir, "repo");
    const agentDir = join(dir, "agent");
    mkdirSync(join(repo, ".omp", "commands"), { recursive: true });
    mkdirSync(join(agentDir, "commands"), { recursive: true });

    writeFileSync(
      join(agentDir, "commands", "deploy.md"),
      "---\ndescription: Global deploy helper\n---\nDeploy globally.\n",
    );
    writeFileSync(
      join(agentDir, "commands", "notes.md"),
      "# Summarize release notes\nBody text.\n",
    );
    writeFileSync(
      join(repo, ".omp", "commands", "deploy.md"),
      "---\ndescription: Project-specific deploy\n---\nDeploy repo.\n",
    );

    const cmds = discoverCustomCommands(repo, agentDir);
    expect(cmds.map((c) => `${c.name}:${c.source}:${c.description}`)).toEqual([
      "deploy:project:Project-specific deploy",
      "notes:user:Summarize release notes",
    ]);
  });

  test("session-copy supports transcript (post-/clear) and all (full session)", () => {
    const dir = makeTempDir("omp-zsh-copy-all-");
    const sessFile = join(dir, "sess.jsonl");
    const fakeBin = join(dir, "bin");
    const clipOut = join(dir, "clipboard.txt");
    mkdirSync(fakeBin, { recursive: true });
    for (const tool of ["clip.exe", "xclip", "wl-copy", "pbcopy", "xsel"]) {
      writeFileSync(join(fakeBin, tool), `#!/bin/sh\ncat > ${JSON.stringify(clipOut)}\n`, { mode: 0o755 });
    }

    writeFileSync(
      sessFile,
      [
        JSON.stringify({ type: "session", version: 3, id: "cp-1", cwd: dir }),
        JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: [{ type: "text", text: "old question" }] } }),
        JSON.stringify({ type: "message", id: "m2", parentId: "m1", message: { role: "assistant", content: [{ type: "text", text: "old answer" }] } }),
        JSON.stringify({ type: "reset_boundary", id: "r1", parentId: "m2" }),
        JSON.stringify({ type: "message", id: "m3", parentId: "r1", message: { role: "user", content: [{ type: "text", text: "new question" }] } }),
        JSON.stringify({ type: "message", id: "m4", parentId: "m3", message: { role: "assistant", content: [{ type: "text", text: "new answer" }] } }),
      ].join("\n") + "\n",
    );

    const cliPath = resolve(import.meta.dir, "../src/cli.ts");
    const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, WSL_DISTRO_NAME: "" };

    const r1 = Bun.spawnSync(["bun", cliPath, "session-copy", "--active-file", sessFile, "--", "transcript"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r1.exitCode).toBe(0);
    const copied1 = readFileSync(clipOut, "utf8");
    expect(copied1).toContain("new question");
    expect(copied1).toContain("new answer");
    expect(copied1).not.toContain("old answer");

    const r2 = Bun.spawnSync(["bun", cliPath, "session-copy", "--active-file", sessFile, "--", "all"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r2.exitCode).toBe(0);
    const copied2 = readFileSync(clipOut, "utf8");
    expect(copied2).toContain("old answer");
    expect(copied2).toContain("new answer");
  });

  test("Zsh Backlog §1: :new <prompt>, bare :<agent> sticky switch, :c - / :sessions - toggle, bracketed-paste @file, and highlighting", () => {
    const dir = makeTempDir("omp-zsh-sec1-");
    const repoDir = join(dir, "repo");
    const agentDir = join(dir, "agent-dir");
    const sessDir = join(agentDir, "sessions", "--test--");
    const logFile = join(dir, "runner.log");
    mkdirSync(join(repoDir, ".omp", "agents"), { recursive: true });
    mkdirSync(join(repoDir, "src"), { recursive: true });
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(join(repoDir, "src", "app.ts"), "export const x = 1;\n");
    writeFileSync(join(repoDir, "my shot.png"), "fake-png");
    writeFileSync(join(agentDir, "config.yml"), "modelRoles:\n  default: openai/gpt-5.2\n");
    writeFileSync(
      join(repoDir, ".omp", "agents", "writer.md"),
      "---\nname: writer\ndescription: Docs writer\nmode: primary\nbadge: \"✍\"\n---\nWrite docs.\n",
    );

    const s1 = join(sessDir, "2026-11-30_sess1111.jsonl");
    const s2 = join(sessDir, "2026-11-30_sess2222.jsonl");
    writeFileSync(
      s1,
      [
        JSON.stringify({ type: "session", version: 3, id: "sess1111", cwd: repoDir }),
        JSON.stringify({ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "first session" }] } }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      s2,
      [
        JSON.stringify({ type: "session", version: 3, id: "sess2222", cwd: repoDir }),
        JSON.stringify({ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "second session" }] } }),
      ].join("\n") + "\n",
    );

    const pluginPath = resolve(import.meta.dir, "../omp-zsh.plugin.zsh");
    const script = `
export PI_CODING_AGENT_DIR=${JSON.stringify(agentDir)}
cd ${JSON.stringify(repoDir)}
source ${JSON.stringify(pluginPath)}

bun() {
  if [[ "$1" == */src/runner.ts ]]; then
    print -r -- "RUNNER:$*" >> ${JSON.stringify(logFile)}
    return 0
  fi
  command bun "$@"
}

_omp_zsh_dispatch ":resume sess1111"
print -r -- "S_AFTER_R1=\${OMP_ZSH_SESSION_ID}"
_omp_zsh_dispatch ":resume sess2222"
print -r -- "S_AFTER_R2=\${OMP_ZSH_SESSION_ID}|PREV=\${OMP_ZSH_PREV_SESSION_ID}"
_omp_zsh_dispatch ":c -"
print -r -- "S_AFTER_C_DASH=\${OMP_ZSH_SESSION_ID}|PREV=\${OMP_ZSH_PREV_SESSION_ID}"
_omp_zsh_dispatch ":sessions -"
print -r -- "S_AFTER_S_DASH=\${OMP_ZSH_SESSION_ID}|PREV=\${OMP_ZSH_PREV_SESSION_ID}"
_omp_zsh_dispatch ":new"
print -r -- "S_AFTER_NEW=\${OMP_ZSH_SESSION_ID}|PREV=\${OMP_ZSH_PREV_SESSION_ID}"
_omp_zsh_dispatch ":c -"
print -r -- "S_AFTER_RECOVER=\${OMP_ZSH_SESSION_ID}"

_omp_zsh_dispatch ":new fresh start task"
print -r -- "S_AFTER_NEW_PROMPT=\${OMP_ZSH_SESSION_ID}|PREV=\${OMP_ZSH_PREV_SESSION_ID}"

_omp_zsh_dispatch ":plan"
print -r -- "AG_PLAN=\${OMP_ZSH_AGENT}|\${OMP_ZSH_AGENT_BADGE}"
_omp_zsh_dispatch ":build quick edit"
print -r -- "AG_STILL_PLAN=\${OMP_ZSH_AGENT}"
_omp_zsh_dispatch ":ask"
print -r -- "AG_ASK=\${OMP_ZSH_AGENT}|\${OMP_ZSH_AGENT_BADGE}"
_omp_zsh_dispatch ":scout"
print -r -- "AG_SCOUT=\${OMP_ZSH_AGENT}|\${OMP_ZSH_AGENT_BADGE}"
_omp_zsh_dispatch ":writer"
print -r -- "AG_WRITER=\${OMP_ZSH_AGENT}|\${OMP_ZSH_AGENT_BADGE}"
_omp_zsh_dispatch ":build"
print -r -- "AG_BUILD=\${OMP_ZSH_AGENT}"

print -r -- "PASTE_PLAIN=$(_omp_zsh_format_paste_text "src/app.ts")"
print -r -- "PASTE_QUOTED=$(_omp_zsh_format_paste_text "'${join(repoDir, "my shot.png")}'")"
print -r -- "PASTE_FILEURI=$(_omp_zsh_format_paste_text "file://${join(repoDir, "src/app.ts")}")"
print -r -- "PASTE_PROSE=$(_omp_zsh_format_paste_text "hello world not a file")"
print -r -- "PASTE_URL=$(_omp_zsh_format_paste_text "https://example.com/a/b")"
print -r -- "PASTE_CODE=$(_omp_zsh_format_paste_text $'const a = 1;\\nconst b = 2;')"
print -r -- "PASTE_MULTIPATH=$(_omp_zsh_format_paste_text $'src/app.ts\\nmy shot.png')"

typeset -gA ZSH_HIGHLIGHT_STYLES=(
  omp-prefix PREFIX
  omp-command CMD
  omp-agent AGENT
  omp-command-unknown UNK
  omp-subcommand SUB
  omp-flag FLAG
  omp-arg ARG
  omp-prompt PROMPT
  omp-file-ref FILE
  omp-inline-code CODE
  omp-model MODEL
)
check_hl() {
  BUFFER="$1"
  region_highlight=()
  _omp_zsh_highlight_paint
  local -a cleaned=("\${region_highlight[@]//, memo=zsh-syntax-highlighting/}")
  print -r -- "HL:$1 => \${(j:, :)cleaned}"
}
check_hl ':new fix @src/app.ts'
check_hl ':c -'
check_hl ':sessions -'
check_hl ':copy transcript'
check_hl ':copy all'
check_hl ': check @"my shot.png" ok'
`;

    const res = Bun.spawnSync(["zsh", "-fc", script], { stdout: "pipe", stderr: "pipe" });
    expect(res.exitCode).toBe(0);
    const out = res.stdout.toString();

    expect(out).toContain("S_AFTER_R1=sess1111");
    expect(out).toContain("S_AFTER_R2=sess2222|PREV=sess1111");
    expect(out).toContain("S_AFTER_C_DASH=sess1111|PREV=sess2222");
    expect(out).toContain("S_AFTER_S_DASH=sess2222|PREV=sess1111");
    expect(out).toContain("S_AFTER_NEW=|PREV=sess2222");
    expect(out).toContain("S_AFTER_RECOVER=sess2222");
    expect(out).toContain("S_AFTER_NEW_PROMPT=|PREV=sess2222");

    expect(out).toContain("AG_PLAN=plan|📐");
    expect(out).toContain("AG_STILL_PLAN=plan");
    expect(out).toContain("AG_ASK=ask|💬");
    expect(out).toContain("AG_SCOUT=scout|🧭");
    expect(out).toContain("AG_WRITER=writer|✍");
    expect(out).toContain("AG_BUILD=");

    expect(out).toContain("PASTE_PLAIN=@src/app.ts");
    expect(out).toContain(`PASTE_QUOTED=@"${join(repoDir, "my shot.png")}"`);
    expect(out).toContain(`PASTE_FILEURI=@${join(repoDir, "src/app.ts")}`);
    expect(out).toContain("PASTE_PROSE=hello world not a file");
    expect(out).toContain("PASTE_URL=https://example.com/a/b");
    expect(out).toContain("PASTE_CODE=const a = 1;\nconst b = 2;");
    expect(out).toContain('PASTE_MULTIPATH=@src/app.ts @"my shot.png"');

    expect(out).toContain("HL::new fix @src/app.ts => 0 1 PREFIX, 1 4 CMD, 4 20 PROMPT, 9 20 FILE");
    expect(out).toContain("HL::c - => 0 1 PREFIX, 1 2 CMD, 3 4 SUB");
    expect(out).toContain("HL::sessions - => 0 1 PREFIX, 1 9 CMD, 10 11 SUB");
    expect(out).toContain("HL::copy transcript => 0 1 PREFIX, 1 5 CMD, 6 16 SUB");
    expect(out).toContain("HL::copy all => 0 1 PREFIX, 1 5 CMD, 6 9 SUB");
    expect(out).toContain('HL:: check @"my shot.png" ok => 0 1 PREFIX, 1 25 PROMPT, 8 22 FILE');

    const runs = readFileSync(logFile, "utf8").trim().split("\n");
    expect(runs).toHaveLength(2);
    expect(runs[0]).not.toContain("--session");
    expect(runs[0]).toEndWith("-- fresh start task");
    expect(runs[1]).not.toContain("--tools");
    expect(runs[1]).toEndWith("-- quick edit");
  });
});
