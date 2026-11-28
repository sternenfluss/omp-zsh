#!/usr/bin/env bun
import { closeSync, existsSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  THINKING_LEVELS,
  filterModels,
  formatModelDisplay,
  isThinkingLevel,
  loadModels,
  splitModelSpec,
} from "./models.ts";
import {
  appendResetBoundary,
  checkSessionLease,
  copyToClipboard,
  deleteSessionFiles,
  dumpSessionTranscript,
  extractCopyItems,
  extractSessionIdFromFile,
  findSessionFile,
  formatSessionDisplay,
  listSessions,
  readConfigDefaultModel,
  readConfigDefaultModelFromFile,
  readSessionModel,
  readSessionSummary,
  reconcileTuiExitState,
  renderSessionPreview,
  resolveConfigPath,
  setSessionPinned,
  updateConfigDefaultModel,
  type CopyKind,
  type SessionSummary,
} from "./session.ts";
import type { TuiExitState } from "./term-context-ext.ts";

const RESET = "\x1b[0m";
const DIM = "\x1b[2;38;5;245m";
const RED = "\x1b[31m";

const SELF_PATH = fileURLToPath(import.meta.url);

function shQuote(val: string): string {
  return `'${val.replace(/'/g, "'\\''")}'`;
}

function writeVars(stateFile: string | undefined, vars: Record<string, string | undefined>): void {
  if (!stateFile) return;
  const lines: string[] = [];
  for (const [k, v] of Object.entries(vars)) {
    if (v !== undefined) {
      lines.push(`${k}=${shQuote(v)}`);
    }
  }
  writeFileSync(stateFile, lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
}

function parseFlags(argv: string[]): { flags: Record<string, string | boolean>; positional: string[] } {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (
      a === "--all" ||
      a === "-a" ||
      a === "--fzf-lines" ||
      a === "--any" ||
      a === "--no-color" ||
      a === "--force" ||
      a === "-f" ||
      a === "--yes" ||
      a === "-y" ||
      a === "--project" ||
      a === "-p" ||
      a === "--in-session" ||
      a === "--bc-fresh" ||
      a === "--was-tui"
    ) {
      const norm =
        a === "-a"
          ? "--all"
          : a === "-f"
            ? "--force"
            : a === "-y"
              ? "--yes"
              : a === "-p"
                ? "--project"
                : a;
      flags[norm] = true;
    } else if (
      (a === "--active" ||
        a === "--active-file" ||
        a === "--query" ||
        a === "--state-file" ||
        a === "--tui-exit-file" ||
        a === "--bc-file" ||
        a === "--override" ||
        a === "--cwd" ||
        a === "--limit") &&
      i + 1 < argv.length
    ) {
      flags[a] = argv[++i];
    } else if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

function runFzf(lines: string[], extraArgs: string[]): { code: number; stdout: string } {
  const fzfPath = Bun.which("fzf");
  if (!fzfPath) {
    return { code: 127, stdout: "" };
  }
  const proc = Bun.spawnSync([fzfPath, ...extraArgs], {
    stdin: new TextEncoder().encode(lines.join("\n") + (lines.length ? "\n" : "")),
    stdout: "pipe",
    stderr: "inherit",
  });
  return {
    code: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
  };
}

function pickThinkingLevel(modelKey: string): string | null {
  const options = ["(default)", ...THINKING_LEVELS];
  const res = runFzf(options, [
    "--height=14",
    "--layout=reverse",
    "--border=rounded",
    `--prompt=effort (${modelKey})> `,
    "--header=Select thinking effort level (Esc to cancel)",
  ]);
  if (res.code !== 0) return null;
  const choice = res.stdout.trim();
  if (!choice) return null;
  return choice === "(default)" ? "" : choice;
}

function cmdModelsList(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const includeAll = Boolean(flags["--all"]);
  const fzfLines = Boolean(flags["--fzf-lines"]);
  const active = strFlag(flags, "--active") || "";
  const query = strFlag(flags, "--query") ?? positional.join(" ");
  const useColor = fzfLines || (!flags["--no-color"] && Boolean(process.stdout.isTTY));

  let models = loadModels({ includeAll, activeModel: active });
  if (query.trim()) {
    models = filterModels(models, query);
  }

  if (models.length === 0) {
    if (!fzfLines) {
      process.stderr.write(`${DIM}No models matched${query ? ` "${query}"` : ""}.${RESET}\n`);
    }
    return 0;
  }

  for (const m of models) {
    const display = formatModelDisplay(m, active, useColor);
    if (fzfLines) {
      process.stdout.write(`${m.key}\t${display}\n`);
    } else {
      process.stdout.write(`${display}\n`);
    }
  }
  return 0;
}

function cmdModelsPick(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const includeAll = Boolean(flags["--all"]);
  const active = strFlag(flags, "--active") || readConfigDefaultModel() || "";
  const query = strFlag(flags, "--query") ?? positional.join(" ");
  const stateFile = strFlag(flags, "--state-file");

  if (!Bun.which("fzf") || !process.stderr.isTTY) {
    return cmdModelsList(argv);
  }

  const models = loadModels({ includeAll, activeModel: active });
  const lines = models.map((m) => `${m.key}\t${formatModelDisplay(m, active, true)}`);

  const reloadAll = `bun ${shQuote(SELF_PATH)} models-list --all --fzf-lines --active ${shQuote(active)}`;
  const reloadCfg = `bun ${shQuote(SELF_PATH)} models-list --fzf-lines --active ${shQuote(active)}`;

  const fzfArgs = [
    "--ansi",
    "--delimiter=\t",
    "--with-nth=2..",
    "--layout=reverse",
    "--height=65%",
    "--border=rounded",
    `--prompt=${includeAll ? "all models> " : "model> "}`,
    `--header=Active: ${active || "default"}  |  Enter: select  Ctrl-T: +effort  Ctrl-A: all  Ctrl-R: configured  Ctrl-X: reset`,
    "--expect=ctrl-t,ctrl-x",
    `--bind=ctrl-a:reload(${reloadAll})+change-prompt(all models> )`,
    `--bind=ctrl-r:reload(${reloadCfg})+change-prompt(model> )`,
  ];
  if (query.trim()) {
    fzfArgs.push("--query", query.trim());
  }

  const res = runFzf(lines, fzfArgs);
  if (res.code !== 0) {
    // User pressed Esc / Ctrl-C
    return 0;
  }

  const outLines = res.stdout.replace(/\r?\n$/, "").split("\n");
  const key = (outLines[0] ?? "").trim();
  const selectedLine = outLines[1] ?? "";

  if (key === "ctrl-x") {
    writeVars(stateFile, { OMP_ZSH_ACTION: "reset" });
    return 0;
  }

  const tab = selectedLine.indexOf("\t");
  const selectedKey = (tab === -1 ? selectedLine : selectedLine.slice(0, tab)).trim();
  if (!selectedKey) return 0;

  let finalSpec = selectedKey;
  if (key === "ctrl-t") {
    const effort = pickThinkingLevel(selectedKey);
    if (effort === null) return 0; // cancelled effort selection
    if (effort) {
      finalSpec = `${selectedKey}:${effort}`;
    }
  }

  writeVars(stateFile, {
    OMP_ZSH_ACTION: "set",
    OMP_ZSH_MODEL_OVERRIDE: finalSpec,
  });
  return 0;
}

function cmdModelsResolve(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const spec = positional.join(" ").trim();
  const active = strFlag(flags, "--active") || readConfigDefaultModel() || "";
  const stateFile = strFlag(flags, "--state-file");

  if (!spec) {
    return cmdModelsPick(argv);
  }

  // Shorthand effort switch: `:/model :high`, `:/model :off`, etc.
  if (spec.startsWith(":")) {
    const effort = spec.slice(1).trim();
    if (!isThinkingLevel(effort)) {
      process.stderr.write(
        `${RED}Invalid thinking level "${effort}". Valid: ${THINKING_LEVELS.join(", ")}${RESET}\n`,
      );
      return 1;
    }
    const base = splitModelSpec(active.replace(/^●\s*/, "")).model;
    if (!base) {
      process.stderr.write(`${RED}Cannot set effort "${effort}": no active or default model found.${RESET}\n`);
      return 1;
    }
    writeVars(stateFile, {
      OMP_ZSH_ACTION: "set",
      OMP_ZSH_MODEL_OVERRIDE: `${base}:${effort}`,
    });
    return 0;
  }

  // Direct provider/model[:effort] specification
  if (spec.includes("/")) {
    writeVars(stateFile, {
      OMP_ZSH_ACTION: "set",
      OMP_ZSH_MODEL_OVERRIDE: spec,
    });
    return 0;
  }

  // Search configured models for unambiguous match or interactive disambiguation
  const configured = loadModels({ includeAll: false, activeModel: active });
  const exact = configured.find((m) => m.id.toLowerCase() === spec.toLowerCase());
  if (exact) {
    writeVars(stateFile, {
      OMP_ZSH_ACTION: "set",
      OMP_ZSH_MODEL_OVERRIDE: exact.key,
    });
    return 0;
  }

  const matches = filterModels(configured, spec);
  if (matches.length === 1) {
    writeVars(stateFile, {
      OMP_ZSH_ACTION: "set",
      OMP_ZSH_MODEL_OVERRIDE: matches[0].key,
    });
    return 0;
  }

  if (matches.length > 1) {
    if (Bun.which("fzf") && process.stderr.isTTY) {
      return cmdModelsPick([
        "--active",
        active,
        "--query",
        spec,
        ...(stateFile ? ["--state-file", stateFile] : []),
      ]);
    }
    process.stderr.write(`${DIM}Multiple models match "${spec}":${RESET}\n`);
    for (const m of matches.slice(0, 15)) {
      process.stderr.write(`  ${formatModelDisplay(m, active, Boolean(process.stderr.isTTY))}\n`);
    }
    return 1;
  }

  // 0 matches in configured models: still allow passing omp's native fuzzy spec
  writeVars(stateFile, {
    OMP_ZSH_ACTION: "set",
    OMP_ZSH_MODEL_OVERRIDE: spec,
  });
  return 0;
}

function pickModelSpecInteractive(opts: {
  includeAll: boolean;
  active: string;
  query: string;
  promptPrefix: string;
  header: string;
  allowReset: boolean;
}): { action: "select"; spec: string } | { action: "reset" } | { action: "cancel" } | { action: "no_fzf" } {
  if (!Bun.which("fzf") || !process.stderr.isTTY) {
    return { action: "no_fzf" };
  }

  const models = loadModels({ includeAll: opts.includeAll, activeModel: opts.active });
  const lines = models.map((m) => `${m.key}\t${formatModelDisplay(m, opts.active, true)}`);

  const reloadAll = `bun ${shQuote(SELF_PATH)} models-list --all --fzf-lines --active ${shQuote(opts.active)}`;
  const reloadCfg = `bun ${shQuote(SELF_PATH)} models-list --fzf-lines --active ${shQuote(opts.active)}`;

  const expectKeys = opts.allowReset ? "ctrl-t,ctrl-x" : "ctrl-t";
  const fzfArgs = [
    "--ansi",
    "--delimiter=\t",
    "--with-nth=2..",
    "--layout=reverse",
    "--height=65%",
    "--border=rounded",
    `--prompt=${opts.includeAll ? `${opts.promptPrefix} (all)> ` : `${opts.promptPrefix}> `}`,
    `--header=${opts.header}`,
    `--expect=${expectKeys}`,
    `--bind=ctrl-a:reload(${reloadAll})+change-prompt(${opts.promptPrefix} (all)> )`,
    `--bind=ctrl-r:reload(${reloadCfg})+change-prompt(${opts.promptPrefix}> )`,
  ];
  if (opts.query.trim()) {
    fzfArgs.push("--query", opts.query.trim());
  }

  const res = runFzf(lines, fzfArgs);
  if (res.code !== 0) {
    return { action: "cancel" };
  }

  const outLines = res.stdout.replace(/\r?\n$/, "").split("\n");
  const key = (outLines[0] ?? "").trim();
  const selectedLine = outLines[1] ?? "";

  if (opts.allowReset && key === "ctrl-x") {
    return { action: "reset" };
  }

  const tab = selectedLine.indexOf("\t");
  const selectedKey = (tab === -1 ? selectedLine : selectedLine.slice(0, tab)).trim();
  if (!selectedKey) return { action: "cancel" };

  let finalSpec = selectedKey;
  if (key === "ctrl-t") {
    const effort = pickThinkingLevel(selectedKey);
    if (effort === null) return { action: "cancel" };
    if (effort) {
      finalSpec = `${selectedKey}:${effort}`;
    }
  }

  return { action: "select", spec: finalSpec };
}

function cmdModelsChange(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const isProject = Boolean(flags["--project"]);
  const includeAll = Boolean(flags["--all"]);
  const inSession = Boolean(flags["--in-session"]);
  const cwd = strFlag(flags, "--cwd") || process.cwd();
  const stateFile = strFlag(flags, "--state-file");
  const queryFlag = strFlag(flags, "--query");

  const globalPath = resolveConfigPath("global", cwd);
  const projectPath = resolveConfigPath("project", cwd);
  const targetPath = isProject ? projectPath : globalPath;
  const scopeLabel = isProject ? "project" : "global";

  const globalDefault = readConfigDefaultModelFromFile(globalPath);
  const projectDefault = readConfigDefaultModelFromFile(projectPath);
  const active =
    strFlag(flags, "--active") ||
    (isProject ? projectDefault || globalDefault : globalDefault) ||
    readConfigDefaultModel(cwd) ||
    "";

  const first = (positional[0] ?? "").trim().toLowerCase();
  const spec = (queryFlag ?? positional.join(" ")).trim();

  // `:cm list` / `:cm ls` — inspect persisted global & project defaults
  if (!queryFlag && positional.length === 1 && (first === "list" || first === "ls")) {
    process.stdout.write(`global:  ${globalDefault || "<unset>"}  ${DIM}(${globalPath})${RESET}\n`);
    process.stdout.write(`project: ${projectDefault || "<unset>"}  ${DIM}(${projectPath})${RESET}\n`);
    if (active) {
      process.stdout.write(`active:  ${active}\n`);
    }
    return 0;
  }

  // `:cm --project reset` — remove project default override so it falls back to global
  if (!queryFlag && positional.length === 1 && (first === "reset" || first === "default")) {
    if (!isProject) {
      process.stderr.write(
        `${RED}Use ':cm --project reset' to remove a project default, or ':model reset' to clear the shell override.${RESET}\n`,
      );
      return 1;
    }
    const res = updateConfigDefaultModel(projectPath, null);
    writeVars(stateFile, {
      OMP_ZSH_ACTION: "cm_reset_project",
      OMP_ZSH_CM_PATH: res.path,
      OMP_ZSH_CM_CHANGED: res.changed ? "1" : "0",
      OMP_ZSH_SET_OVERRIDE: inSession ? undefined : "1",
      OMP_ZSH_NEXT_OVERRIDE: inSession ? undefined : "",
    });
    return 0;
  }

  const saveChoice = (chosenSpec: string): number => {
    const res = updateConfigDefaultModel(targetPath, chosenSpec);
    const shadowedByProject = !isProject && projectDefault ? projectDefault : undefined;
    writeVars(stateFile, {
      OMP_ZSH_ACTION: "cm_saved",
      OMP_ZSH_CM_SCOPE: scopeLabel,
      OMP_ZSH_CM_MODEL: chosenSpec,
      OMP_ZSH_CM_PATH: res.path,
      OMP_ZSH_CM_SHADOWED: shadowedByProject,
      OMP_ZSH_SET_OVERRIDE: "1",
      OMP_ZSH_NEXT_OVERRIDE: inSession ? chosenSpec : "",
    });
    return 0;
  };

  const runInteractivePick = (initialQuery: string): number => {
    const header = isProject
      ? `Save PROJECT default (${projectPath})  |  Enter: save  Ctrl-T: +effort  Ctrl-A: all  Ctrl-R: configured  Ctrl-X: unset`
      : `Save GLOBAL default (${globalPath})  |  Enter: save  Ctrl-T: +effort  Ctrl-A: all  Ctrl-R: configured`;
    const picked = pickModelSpecInteractive({
      includeAll,
      active,
      query: initialQuery,
      promptPrefix: isProject ? "default (project)" : "default (global)",
      header,
      allowReset: isProject,
    });
    if (picked.action === "no_fzf") {
      if (process.stderr.isTTY && !Bun.which("fzf")) {
        process.stderr.write(
          `${RED}fzf is required for interactive pickers. Install fzf (https://github.com/junegunn/fzf) or pass a model spec directly.${RESET}\n`,
        );
      } else {
        process.stderr.write(
          `${DIM}Usage: :changemodel [--project] <provider/model[:effort]|:effort>${RESET}\n`,
        );
      }
      return 1;
    }
    if (picked.action === "cancel") return 0;
    if (picked.action === "reset") {
      const res = updateConfigDefaultModel(projectPath, null);
      writeVars(stateFile, {
        OMP_ZSH_ACTION: "cm_reset_project",
        OMP_ZSH_CM_PATH: res.path,
        OMP_ZSH_CM_CHANGED: res.changed ? "1" : "0",
        OMP_ZSH_SET_OVERRIDE: inSession ? undefined : "1",
        OMP_ZSH_NEXT_OVERRIDE: inSession ? undefined : "",
      });
      return 0;
    }
    return saveChoice(picked.spec);
  };

  if (!spec || queryFlag !== undefined) {
    return runInteractivePick(spec);
  }

  // Effort shorthand: `:cm :high` or `:cm --project :medium`
  if (spec.startsWith(":")) {
    const effort = spec.slice(1).trim();
    if (!isThinkingLevel(effort)) {
      process.stderr.write(
        `${RED}Invalid thinking level "${effort}". Valid: ${THINKING_LEVELS.join(", ")}${RESET}\n`,
      );
      return 1;
    }
    const base = splitModelSpec(active.replace(/^●\s*/, "")).model;
    if (!base) {
      process.stderr.write(`${RED}Cannot set effort "${effort}": no active or default model found.${RESET}\n`);
      return 1;
    }
    return saveChoice(`${base}:${effort}`);
  }

  // Direct provider/model[:effort] specification
  if (spec.includes("/")) {
    return saveChoice(spec);
  }

  // Search configured models for exact/unique match or interactive disambiguation
  const configured = loadModels({ includeAll, activeModel: active });
  const exact = configured.find((m) => m.id.toLowerCase() === spec.toLowerCase());
  if (exact) {
    return saveChoice(exact.key);
  }

  const matches = filterModels(configured, spec);
  if (matches.length === 1) {
    return saveChoice(matches[0].key);
  }

  if (matches.length > 1) {
    if (Bun.which("fzf") && process.stderr.isTTY) {
      return runInteractivePick(spec);
    }
    process.stderr.write(`${DIM}Multiple models match "${spec}":${RESET}\n`);
    for (const m of matches.slice(0, 15)) {
      process.stderr.write(`  ${formatModelDisplay(m, active, Boolean(process.stderr.isTTY))}\n`);
    }
    return 1;
  }

  // 0 matches in configured models: allow saving omp's native model spec directly
  return saveChoice(spec);
}

function cmdSessionsList(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const fzfLines = Boolean(flags["--fzf-lines"]);
  const cwd = strFlag(flags, "--cwd");
  const active = strFlag(flags, "--active") || "";
  const query = strFlag(flags, "--query") ?? positional.join(" ");
  const limitRaw = strFlag(flags, "--limit");
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : fzfLines ? 200 : 25;
  const useColor = fzfLines || (!flags["--no-color"] && Boolean(process.stdout.isTTY));

  const sessions = listSessions({
    cwd,
    query,
    limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
  });

  if (sessions.length === 0) {
    if (!fzfLines) {
      process.stderr.write(
        `${DIM}No sessions found${cwd ? ` in ${cwd}` : ""}${query ? ` matching "${query}"` : ""}.${RESET}\n`,
      );
    }
    return 0;
  }

  for (const s of sessions) {
    const display = formatSessionDisplay(s, active, useColor);
    if (fzfLines) {
      process.stdout.write(`${s.file}\t${display}\n`);
    } else {
      process.stdout.write(`${display}\n`);
    }
  }
  return 0;
}

function cmdSessionsPick(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const cwd = strFlag(flags, "--cwd");
  const active = strFlag(flags, "--active") || "";
  const activeFile = strFlag(flags, "--active-file") || "";
  const query = strFlag(flags, "--query") ?? positional.join(" ");
  const stateFile = strFlag(flags, "--state-file");
  if (!Bun.which("fzf") || !process.stderr.isTTY) {
    return cmdSessionsList(argv);
  }

  const sessions = listSessions({ cwd, limit: 200 });
  if (sessions.length === 0 && !cwd) {
    process.stderr.write(`${DIM}No omp sessions found.${RESET}\n`);
    return 0;
  }

  const lines = sessions.map((s) => `${s.file}\t${formatSessionDisplay(s, active, true)}`);
  const currentDir = cwd || process.cwd();
  const reloadLocal = `bun ${shQuote(SELF_PATH)} sessions-list --cwd ${shQuote(currentDir)} --fzf-lines --active ${shQuote(active)}`;
  const reloadAll = `bun ${shQuote(SELF_PATH)} sessions-list --fzf-lines --active ${shQuote(active)}`;
  const previewCmd = `bun ${shQuote(SELF_PATH)} session-preview {1}`;

  const fzfArgs = [
    "--ansi",
    "--delimiter=\t",
    "--with-nth=2..",
    "--layout=reverse",
    "--height=75%",
    "--border=rounded",
    `--prompt=${cwd ? "session (cwd)> " : "session> "}`,
    "--header=Enter: attach  Ctrl-O: TUI  Ctrl-D: delete  Ctrl-L: this dir  Ctrl-A: all dirs  Ctrl-N: new",
    "--expect=ctrl-o,ctrl-n,ctrl-d",
    `--preview=${previewCmd}`,
    "--preview-window=down:45%:wrap:border-top",
    `--bind=ctrl-l:reload(${reloadLocal})+change-prompt(session (cwd)> )`,
    `--bind=ctrl-a:reload(${reloadAll})+change-prompt(session> )`,
  ];
  if (query.trim()) {
    fzfArgs.push("--query", query.trim());
  }

  const res = runFzf(lines, fzfArgs);
  if (res.code !== 0) {
    return 0;
  }

  const outLines = res.stdout.replace(/\r?\n$/, "").split("\n");
  const key = (outLines[0] ?? "").trim();
  const selectedLine = outLines[1] ?? "";

  if (key === "ctrl-n") {
    writeVars(stateFile, { OMP_ZSH_ACTION: "new" });
    return 0;
  }

  const tab = selectedLine.indexOf("\t");
  const file = (tab === -1 ? selectedLine : selectedLine.slice(0, tab)).trim();
  if (!file) return 0;
  if (key === "ctrl-d") {
    return executeSessionDelete(file, {
      active,
      activeFile,
      stateFile,
      force: false,
      yes: false,
    });
  }

  const summary = readSessionSummary(file);
  const id = summary?.id || extractSessionIdFromFile(file);
  if (!id) {
    process.stderr.write(`${RED}Could not read session ID from ${file}${RESET}\n`);
    return 1;
  }

  writeVars(stateFile, {
    OMP_ZSH_ACTION: key === "ctrl-o" ? "tui" : "attach",
    OMP_ZSH_SESSION_ID: id,
    OMP_ZSH_SESSION_FILE: file,
    OMP_ZSH_MODEL: summary?.model || readSessionModel(file) || "",
    OMP_ZSH_SESSION_TITLE: summary?.title || "",
  });
  return 0;
}

function cmdSessionsResolve(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const query = positional.join(" ").trim();
  const active = strFlag(flags, "--active") || "";
  const stateFile = strFlag(flags, "--state-file");

  if (!query) {
    return cmdSessionsPick(argv);
  }

  // 1. Direct session ID prefix or path match
  const direct = findSessionFile(query);
  if (direct) {
    const summary = readSessionSummary(direct);
    const id = summary?.id || extractSessionIdFromFile(direct);
    if (id) {
      writeVars(stateFile, {
        OMP_ZSH_ACTION: "attach",
        OMP_ZSH_SESSION_ID: id,
        OMP_ZSH_SESSION_FILE: direct,
        OMP_ZSH_MODEL: summary?.model || readSessionModel(direct) || "",
        OMP_ZSH_SESSION_TITLE: summary?.title || "",
      });
      return 0;
    }
  }

  // 2. Search across session titles/cwds/models/ids
  const matches = listSessions({ query, limit: 50 });
  if (matches.length === 1) {
    const m = matches[0];
    writeVars(stateFile, {
      OMP_ZSH_ACTION: "attach",
      OMP_ZSH_SESSION_ID: m.id,
      OMP_ZSH_SESSION_FILE: m.file,
      OMP_ZSH_MODEL: m.model || "",
      OMP_ZSH_SESSION_TITLE: m.title,
    });
    return 0;
  }

  if (matches.length > 1) {
    if (Bun.which("fzf") && process.stderr.isTTY) {
      return cmdSessionsPick([
        "--active",
        active,
        "--query",
        query,
        ...(stateFile ? ["--state-file", stateFile] : []),
      ]);
    }
    process.stderr.write(`${DIM}Multiple sessions match "${query}":${RESET}\n`);
    for (const s of matches.slice(0, 15)) {
      process.stderr.write(`  ${formatSessionDisplay(s, active, Boolean(process.stderr.isTTY))}\n`);
    }
    return 1;
  }

  process.stderr.write(`${RED}Session not found: ${query}${RESET}\n`);
  return 1;
}

function cmdSessionContinue(argv: string[]): number {
  const { flags } = parseFlags(argv);
  const cwd = flags["--any"] ? undefined : strFlag(flags, "--cwd") || process.cwd();
  const stateFile = strFlag(flags, "--state-file");

  let sessions = cwd ? listSessions({ cwd, limit: 1 }) : [];
  let fellBack = false;
  if (sessions.length === 0) {
    sessions = listSessions({ limit: 1 });
    fellBack = Boolean(cwd);
  }
  if (sessions.length === 0) {
    process.stderr.write(`${RED}No existing omp sessions found.${RESET}\n`);
    return 1;
  }

  const s = sessions[0];
  writeVars(stateFile, {
    OMP_ZSH_ACTION: "attach",
    OMP_ZSH_SESSION_ID: s.id,
    OMP_ZSH_SESSION_FILE: s.file,
    OMP_ZSH_MODEL: s.model || "",
    OMP_ZSH_SESSION_TITLE: s.title,
    OMP_ZSH_SESSION_FALLBACK: fellBack ? "1" : "0",
  });
  return 0;
}

function confirmDeletePrompt(
  summary: SessionSummary | null,
  id: string,
  file: string,
  isActive: boolean,
): boolean {
  const shortId = (summary?.shortId || id.slice(0, 8) || "session").trim();
  const tag = isActive ? "ACTIVE session" : "session";
  const preview = renderSessionPreview(file, 4).trimEnd();
  if (preview) {
    process.stderr.write(`\n${preview}\n\n`);
  }
  process.stderr.write(`Delete ${tag} ${shortId}? [y/N] `);
  let fd: number | null = null;
  try {
    fd = openSync("/dev/tty", "r");
    const buf = Buffer.alloc(1);
    const bytes: number[] = [];
    while (true) {
      const n = readSync(fd, buf, 0, 1, null);
      if (n <= 0) break;
      if (buf[0] === 0x0a) break;
      if (buf[0] !== 0x0d) bytes.push(buf[0]);
    }
    const ans = Buffer.from(bytes).toString("utf8").trim().toLowerCase();
    return ans === "y" || ans === "yes";
  } catch {
    process.stderr.write("\n");
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function pickSessionFileForDelete(active: string, query: string): string | null {
  if (!Bun.which("fzf") || !process.stderr.isTTY) return null;
  const sessions = listSessions({ limit: 200 });
  if (sessions.length === 0) {
    process.stderr.write(`${DIM}No omp sessions found.${RESET}\n`);
    return null;
  }
  const lines = sessions.map((s) => `${s.file}\t${formatSessionDisplay(s, active, true)}`);
  const previewCmd = `bun ${shQuote(SELF_PATH)} session-preview {1}`;
  const fzfArgs = [
    "--ansi",
    "--delimiter=\t",
    "--with-nth=2..",
    "--layout=reverse",
    "--height=75%",
    "--border=rounded",
    "--prompt=delete session> ",
    "--header=Enter: delete selected session  Esc: cancel",
    `--preview=${previewCmd}`,
    "--preview-window=down:45%:wrap:border-top",
  ];
  if (query.trim()) {
    fzfArgs.push("--query", query.trim());
  }
  const res = runFzf(lines, fzfArgs);
  if (res.code !== 0) return null;
  const selectedLine = res.stdout.replace(/\r?\n$/, "").split("\n")[0] ?? "";
  const tab = selectedLine.indexOf("\t");
  const file = (tab === -1 ? selectedLine : selectedLine.slice(0, tab)).trim();
  return file || null;
}

function executeSessionDelete(
  file: string,
  opts: { active: string; activeFile: string; stateFile?: string; force: boolean; yes: boolean },
): number {
  const summary = readSessionSummary(file);
  const id = summary?.id || extractSessionIdFromFile(file) || "";
  const shortId = summary?.shortId || id.slice(0, 8) || "session";
  const title = summary?.title || "";
  const isActive = Boolean((opts.active && id === opts.active) || (opts.activeFile && file === opts.activeFile));

  if (!opts.force && id) {
    const lease = checkSessionLease(id);
    if (lease === "held") {
      process.stderr.write(
        `${RED}Session ${shortId} is currently open in a running omp process. Close it first (or pass --force).${RESET}\n`,
      );
      return 1;
    }
  }

  if (!opts.force && !opts.yes) {
    if (!process.stderr.isTTY) {
      process.stderr.write(
        `${RED}Refusing to delete session ${shortId} without TTY confirmation (pass --force or --yes).${RESET}\n`,
      );
      return 1;
    }
    if (!confirmDeletePrompt(summary, id, file, isActive)) {
      process.stderr.write(`${DIM}Cancelled.${RESET}\n`);
      return 0;
    }
  }

  const res = deleteSessionFiles(file, { force: opts.force });
  if (!res.deleted) {
    process.stderr.write(`${RED}Failed to delete session ${shortId}: ${res.error || res.reason}${RESET}\n`);
    return 1;
  }

  writeVars(opts.stateFile, {
    OMP_ZSH_ACTION: isActive ? "deleted_active" : "deleted",
    OMP_ZSH_DELETED_ID: shortId,
    OMP_ZSH_DELETED_TITLE: title,
  });
  return 0;
}

function cmdSessionDelete(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const active = strFlag(flags, "--active") || "";
  const activeFile = strFlag(flags, "--active-file") || "";
  const stateFile = strFlag(flags, "--state-file");
  const force = Boolean(flags["--force"]);
  const yes = Boolean(flags["--yes"]);
  const target = positional.join(" ").trim();

  let targetFile: string | null = null;

  if (target) {
    const direct = findSessionFile(target);
    if (direct) {
      targetFile = direct;
    } else {
      const matches = listSessions({ query: target, limit: 50 });
      if (matches.length === 1) {
        targetFile = matches[0].file;
      } else if (matches.length > 1) {
        if (Bun.which("fzf") && process.stderr.isTTY) {
          targetFile = pickSessionFileForDelete(active, target);
          if (!targetFile) return 0;
        } else {
          process.stderr.write(`${DIM}Multiple sessions match "${target}":${RESET}\n`);
          for (const s of matches.slice(0, 15)) {
            process.stderr.write(`  ${formatSessionDisplay(s, active, Boolean(process.stderr.isTTY))}\n`);
          }
          return 1;
        }
      } else {
        process.stderr.write(`${RED}Session not found: ${target}${RESET}\n`);
        return 1;
      }
    }
  } else if (activeFile || active) {
    const resolved = activeFile && existsSync(activeFile) ? activeFile : active ? findSessionFile(active) : null;
    if (!resolved) {
      writeVars(stateFile, {
        OMP_ZSH_ACTION: "cleared",
        OMP_ZSH_DELETED_ID: (active || "").slice(0, 8),
      });
      return 0;
    }
    targetFile = resolved;
  } else {
    if (Bun.which("fzf") && process.stderr.isTTY) {
      targetFile = pickSessionFileForDelete(active, "");
      if (!targetFile) return 0;
    } else {
      process.stderr.write(`${RED}No active session to delete. Pass a session ID or run interactively.${RESET}\n`);
      return 1;
    }
  }

  return executeSessionDelete(targetFile, { active, activeFile, stateFile, force, yes });
}

function cmdSessionInspect(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const file = positional[0];
  const active = strFlag(flags, "--active") || "";
  const stateFile = strFlag(flags, "--state-file");
  if (!file || !existsSync(file)) return 1;

  const summary = readSessionSummary(file);
  const id = summary?.id || extractSessionIdFromFile(file);
  if (!id) return 1;

  const model = summary?.model || readSessionModel(file) || "";
  writeVars(stateFile, {
    OMP_ZSH_ACTION: id === active ? "inherit_same" : "inherit",
    OMP_ZSH_SESSION_ID: id,
    OMP_ZSH_SESSION_FILE: file,
    OMP_ZSH_MODEL: model,
    OMP_ZSH_SESSION_TITLE: summary?.title || "",
  });
  return 0;
}

function cmdTuiSync(argv: string[]): number {
  const { flags } = parseFlags(argv);
  const tuiExitFile = strFlag(flags, "--tui-exit-file");
  const activeSessionId = strFlag(flags, "--active") || "";
  const activeSessionFile = strFlag(flags, "--active-file") || "";
  const beforeOverride = strFlag(flags, "--override") || "";
  const changedBreadcrumbFile = strFlag(flags, "--bc-file");
  const changedBreadcrumbFresh = Boolean(flags["--bc-fresh"]);
  const wasTui = Boolean(flags["--was-tui"]);
  const stateFile = strFlag(flags, "--state-file");

  let exitState: TuiExitState | null = null;
  if (tuiExitFile && existsSync(tuiExitFile)) {
    try {
      const parsed = JSON.parse(readFileSync(tuiExitFile, "utf8")) as Partial<TuiExitState>;
      if (parsed && typeof parsed === "object") {
        exitState = {
          sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : "",
          sessionFile: typeof parsed.sessionFile === "string" ? parsed.sessionFile : "",
          model: typeof parsed.model === "string" ? parsed.model : "",
          thinking: typeof parsed.thinking === "string" ? parsed.thinking : "",
          modelSpec: typeof parsed.modelSpec === "string" ? parsed.modelSpec : "",
          startModel: typeof parsed.startModel === "string" ? parsed.startModel : "",
          startThinking: typeof parsed.startThinking === "string" ? parsed.startThinking : "",
          startModelSpec: typeof parsed.startModelSpec === "string" ? parsed.startModelSpec : "",
          startCaptured: Boolean(parsed.startCaptured),
          modelChanged: Boolean(parsed.modelChanged),
        };
      }
    } catch {
      exitState = null;
    }
  }

  const result = reconcileTuiExitState({
    exitState,
    activeSessionId,
    activeSessionFile,
    beforeOverride,
    changedBreadcrumbFile,
    changedBreadcrumbFresh,
    wasTui,
  });

  if (result.action === "noop") {
    return 0;
  }

  writeVars(stateFile, {
    OMP_ZSH_ACTION: result.action,
    OMP_ZSH_SESSION_ID: result.sessionId,
    OMP_ZSH_SESSION_FILE: result.sessionFile,
    OMP_ZSH_MODEL: result.model,
    OMP_ZSH_SESSION_TITLE: result.title,
    OMP_ZSH_SET_OVERRIDE: result.setOverride ? "1" : undefined,
    OMP_ZSH_NEXT_OVERRIDE: result.setOverride ? (result.nextOverride ?? "") : undefined,
  });
  return 0;
}

function cmdSessionPreview(argv: string[]): number {
  const file = argv[0];
  if (!file) return 1;
  process.stdout.write(renderSessionPreview(file));
  return 0;
}

function cmdEffort(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const active = strFlag(flags, "--active") || "";
  const stateFile = strFlag(flags, "--state-file");
  const rawArg = positional.join(" ").trim().toLowerCase();

  const { model: activeBase, thinking: activeThinking } = splitModelSpec(active.replace(/^●\s*/, ""));
  const baseModel = activeBase || readConfigDefaultModel() || "";

  if (!rawArg) {
    process.stdout.write(
      `effort: ${activeThinking || "<default>"}${baseModel ? ` (${baseModel})` : ""}\n`,
    );
    process.stdout.write(`${DIM}valid:  ${THINKING_LEVELS.join(", ")}${RESET}\n`);
    return 0;
  }

  if (rawArg === "reset" || rawArg === "default") {
    writeVars(stateFile, { OMP_ZSH_ACTION: "reset" });
    return 0;
  }

  if (rawArg === "pick") {
    if (!baseModel) {
      process.stderr.write(`${RED}No active or default model found. Pick a model with :model first.${RESET}\n`);
      return 1;
    }
    if (!Bun.which("fzf") || !process.stderr.isTTY) {
      process.stderr.write(`${DIM}Usage: :effort <${THINKING_LEVELS.join("|")}|reset>${RESET}\n`);
      return 1;
    }
    const chosen = pickThinkingLevel(baseModel);
    if (chosen === null) return 0;
    writeVars(stateFile, {
      OMP_ZSH_ACTION: "set",
      OMP_ZSH_MODEL_OVERRIDE: chosen ? `${baseModel}:${chosen}` : baseModel,
    });
    return 0;
  }

  const level = rawArg.startsWith(":") ? rawArg.slice(1) : rawArg;
  if (!isThinkingLevel(level)) {
    process.stderr.write(
      `${RED}Invalid thinking level "${rawArg}". Expected: ${THINKING_LEVELS.join(", ")}, or reset.${RESET}\n`,
    );
    return 1;
  }

  if (!baseModel) {
    process.stderr.write(
      `${RED}No active or default model found. Use :model <provider/model>:${level}.${RESET}\n`,
    );
    return 1;
  }

  writeVars(stateFile, {
    OMP_ZSH_ACTION: "set",
    OMP_ZSH_MODEL_OVERRIDE: `${baseModel}:${level}`,
  });
  return 0;
}

function cmdSessionClear(argv: string[]): number {
  const { flags } = parseFlags(argv);
  const active = strFlag(flags, "--active") || "";
  const activeFile = strFlag(flags, "--active-file") || "";
  const force = Boolean(flags["--force"]);

  const file = activeFile && existsSync(activeFile) ? activeFile : active ? findSessionFile(active) : null;
  if (!file || !existsSync(file)) {
    process.stderr.write(`${RED}No active persisted session to clear.${RESET}\n`);
    return 1;
  }
  const id = extractSessionIdFromFile(file) || active;
  if (!force && id) {
    const lease = checkSessionLease(id);
    if (lease === "held") {
      process.stderr.write(
        `${RED}Session ${id.slice(0, 8)} is currently open in a running omp process. Close it or pass -f.${RESET}\n`,
      );
      return 1;
    }
  }
  appendResetBoundary(file);
  process.stdout.write(`${DIM}Cleared live context for session ${id.slice(0, 8)} (history preserved on disk).${RESET}\n`);
  return 0;
}

function cmdSessionCopy(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const active = strFlag(flags, "--active") || "";
  const activeFile = strFlag(flags, "--active-file") || "";
  const kindRaw = (positional[0] || "text").toLowerCase();
  const validKinds: Record<string, CopyKind> = {
    text: "text",
    reply: "text",
    code: "code",
    cmd: "cmd",
    command: "cmd",
    link: "link",
    url: "link",
    local: "local",
  };
  const kind = validKinds[kindRaw];
  if (!kind) {
    process.stderr.write(`${RED}Usage: :copy [code|cmd|link|local]${RESET}\n`);
    return 1;
  }

  const file = activeFile && existsSync(activeFile) ? activeFile : active ? findSessionFile(active) : null;
  if (!file || !existsSync(file)) {
    process.stderr.write(`${RED}No active session to copy from.${RESET}\n`);
    return 1;
  }

  const items = extractCopyItems(file, kind);
  if (items.length === 0) {
    process.stderr.write(`${DIM}No ${kind} entries found in current session.${RESET}\n`);
    return 1;
  }

  let chosen = items[0];
  if (items.length > 1 && Bun.which("fzf") && process.stderr.isTTY) {
    const lines = items.map((it, idx) => `${idx}\t${it.label}`);
    const res = runFzf(lines, [
      "--delimiter=\t",
      "--with-nth=2..",
      "--layout=reverse",
      "--height=60%",
      "--border=rounded",
      `--prompt=copy (${kind})> `,
      "--header=Enter: copy to clipboard  Esc: cancel",
    ]);
    if (res.code !== 0 || !res.stdout.trim()) return 0;
    const idx = Number.parseInt(res.stdout.trim().split("\t")[0] || "0", 10);
    if (Number.isInteger(idx) && items[idx]) chosen = items[idx];
  }

  const cp = copyToClipboard(chosen.value);
  if (!cp.ok) {
    process.stderr.write(`${RED}${cp.error}${RESET}\n`);
    return 1;
  }
  process.stdout.write(
    `${DIM}Copied ${kind} (${chosen.value.length} chars) via ${cp.tool}.${RESET}\n`,
  );
  return 0;
}

function cmdSessionDump(argv: string[]): number {
  const { flags, positional } = parseFlags(argv);
  const active = strFlag(flags, "--active") || "";
  const activeFile = strFlag(flags, "--active-file") || "";
  const includeAll = Boolean(flags["--all"]) || positional.includes("all");

  const file = activeFile && existsSync(activeFile) ? activeFile : active ? findSessionFile(active) : null;
  if (!file || !existsSync(file)) {
    process.stderr.write(`${RED}No active session to dump.${RESET}\n`);
    return 1;
  }
  process.stdout.write(dumpSessionTranscript(file, includeAll));
  return 0;
}

function cmdSessionPin(argv: string[], pinned: boolean): number {
  const { flags, positional } = parseFlags(argv);
  const active = strFlag(flags, "--active") || "";
  const target = positional.join(" ").trim();

  let id = "";
  let title = "";
  if (target) {
    const direct = findSessionFile(target);
    if (direct) {
      const summary = readSessionSummary(direct);
      id = summary?.id || extractSessionIdFromFile(direct) || "";
      title = summary?.title || "";
    } else {
      const matches = listSessions({ query: target, limit: 10 });
      if (matches.length === 1) {
        id = matches[0].id;
        title = matches[0].title;
      } else if (matches.length > 1) {
        process.stderr.write(`${DIM}Multiple sessions match "${target}":${RESET}\n`);
        for (const m of matches) {
          process.stderr.write(`  ${formatSessionDisplay(m, active, Boolean(process.stderr.isTTY))}\n`);
        }
        return 1;
      } else {
        process.stderr.write(`${RED}No session found matching "${target}".${RESET}\n`);
        return 1;
      }
    }
  } else if (active) {
    id = active;
    const f = findSessionFile(active);
    if (f) title = readSessionSummary(f)?.title || "";
  } else {
    process.stderr.write(`${RED}No active session. Pass a session ID/query or attach one first.${RESET}\n`);
    return 1;
  }

  const res = setSessionPinned(id, pinned);
  const label = title ? `${id.slice(0, 8)} (${title})` : id.slice(0, 8);
  if (pinned) {
    process.stdout.write(
      `${DIM}${res.changed ? "Pinned" : "Already pinned"} session ${label}.${RESET}\n`,
    );
  } else {
    process.stdout.write(
      `${DIM}${res.changed ? "Unpinned" : "Not pinned"} session ${label}.${RESET}\n`,
    );
  }
  return 0;
}

function main(): number {
  const [sub, ...rest] = process.argv.slice(2);
  switch (sub) {
    case "models-list":
      return cmdModelsList(rest);
    case "models-pick":
      return cmdModelsPick(rest);
    case "models-resolve":
      return cmdModelsResolve(rest);
    case "models-change":
      return cmdModelsChange(rest);
    case "sessions-list":
      return cmdSessionsList(rest);
    case "sessions-pick":
      return cmdSessionsPick(rest);
    case "sessions-resolve":
      return cmdSessionsResolve(rest);
    case "session-continue":
      return cmdSessionContinue(rest);
    case "session-delete":
      return cmdSessionDelete(rest);
    case "session-inspect":
      return cmdSessionInspect(rest);
    case "tui-sync":
      return cmdTuiSync(rest);
    case "session-preview":
      return cmdSessionPreview(rest);
    case "effort":
      return cmdEffort(rest);
    case "session-clear":
      return cmdSessionClear(rest);
    case "session-copy":
      return cmdSessionCopy(rest);
    case "session-dump":
      return cmdSessionDump(rest);
    case "session-pin":
      return cmdSessionPin(rest, true);
    case "session-unpin":
      return cmdSessionPin(rest, false);
    default:
      process.stderr.write(`${RED}Unknown cli command: ${sub ?? "(none)"}${RESET}\n`);
      return 1;
  }
}

process.exit(main());
