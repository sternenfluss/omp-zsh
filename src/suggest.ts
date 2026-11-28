#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { splitModelSpec } from "./models.ts";
import { getAgentDir } from "./session.ts";

const RESET = "\x1b[0m";
const DIM_GREY = "\x1b[2;38;5;245m";
const RED = "\x1b[31m";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface ResolveSmolModelOptions {
  explicit?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  agentDir?: string;
}

export interface BuildSuggestOmpArgsOptions {
  model?: string | null;
  cwd?: string;
  shell?: string;
  platform?: string;
}

export interface SuggestCliArgs {
  model?: string;
  cwd?: string;
  description: string;
}

export function readSmolModelFromFile(configPath: string): string | null {
  if (!existsSync(configPath)) return null;
  let content: string;
  try {
    content = readFileSync(configPath, "utf8");
  } catch {
    return null;
  }
  let inModelRoles = false;
  for (const rawLine of content.split(/\r?\n/)) {
    if (/^modelRoles:\s*(?:#.*)?$/.test(rawLine)) {
      inModelRoles = true;
      continue;
    }
    if (inModelRoles && /^\S/.test(rawLine)) {
      inModelRoles = false;
    }
    if (inModelRoles) {
      const m = rawLine.match(/^\s+smol:\s*(.+?)\s*$/);
      if (m) {
        const cleaned = m[1]
          .replace(/\s+#.*$/, "")
          .replace(/^["']|["']$/g, "")
          .trim();
        if (cleaned) return cleaned;
      }
    }
  }
  return null;
}

export function resolveSmolModel(opts: ResolveSmolModelOptions = {}): string | null {
  const explicit = opts.explicit?.trim();
  if (explicit) return explicit;

  const env = opts.env ?? process.env;
  const fromEnv = env.PI_SMOL_MODEL?.trim();
  if (fromEnv) return fromEnv;

  const cwd = opts.cwd ?? process.cwd();
  const agentDir = opts.agentDir ?? getAgentDir();
  const candidates = [
    join(cwd, ".omp", "config.yml"),
    join(cwd, ".omp", "config.yaml"),
    join(agentDir, "config.yml"),
    join(agentDir, "config.yaml"),
  ];
  for (const configPath of candidates) {
    const found = readSmolModelFromFile(configPath);
    if (found) return found;
  }
  return null;
}

export function cleanSuggestedCommand(raw: string): string {
  let text = raw.replace(/\r\n?/g, "\n").trim();
  if (!text) return "";

  if (/^```[a-zA-Z0-9_+-]*\s*(?:\n|$)/.test(text)) {
    text = text.replace(/^```[a-zA-Z0-9_+-]*\s*(?:\n|$)/, "").replace(/\n?```\s*$/, "");
  } else if (!text.includes("<<")) {
    const fenced = text.match(/^```[a-zA-Z0-9_+-]*\s*\n([\s\S]*?)\n```$/m);
    if (fenced) {
      text = fenced[1];
    }
  }

  const lines = text.split("\n");
  while (lines.length > 0 && lines[0].trim() === "") {
    lines.shift();
  }
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
    lines.pop();
  }
  if (lines.length === 0) return "";

  lines[0] = lines[0].replace(/^\s*(?:[$%]\s+)?/, "");
  lines[lines.length - 1] = lines[lines.length - 1].trimEnd();

  return lines.join("\n").trim();
}

export function buildSuggestOmpArgs(
  description: string,
  opts: BuildSuggestOmpArgsOptions = {},
): string[] {
  const shell = opts.shell || "zsh";
  const platform = opts.platform || process.platform;
  const cwd = opts.cwd || process.cwd();

  const rawModel = opts.model?.trim();
  const parsedModel = rawModel ? splitModelSpec(rawModel) : null;
  const thinking = parsedModel?.thinking ?? "off";

  const systemPrompt = `You are a shell command generator. Output ONLY a single runnable ${shell} command matching the user's request. No markdown, no code fences, no backticks, no leading prompt symbol ($ or %), no explanation, no commentary.`;

  const args: string[] = [
    "omp",
    "-p",
    "--no-session",
    "--no-tools",
    "--no-extensions",
    "--no-skills",
    "--no-rules",
    "--no-context-files",
    "--thinking",
    thinking,
    "--system-prompt",
    systemPrompt,
  ];

  if (parsedModel?.model) {
    args.push("--model", parsedModel.model);
  }

  const userPrompt = `Shell: ${shell}\nOS: ${platform}\nCWD: ${cwd}\nTask: ${description.trim()}`;
  args.push("--", userPrompt);

  return args;
}

export function parseSuggestArgs(argv: string[]): SuggestCliArgs {
  const result: SuggestCliArgs = { description: "" };
  const positional: string[] = [];
  let afterDash = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (afterDash) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDash = true;
    } else if (arg === "--model" && i + 1 < argv.length) {
      result.model = argv[++i];
    } else if (arg === "--cwd" && i + 1 < argv.length) {
      result.cwd = argv[++i];
    } else {
      positional.push(arg);
    }
  }

  result.description = positional.join(" ").trim();
  return result;
}

class SuggestSpinner {
  private readonly enabled: boolean;
  private timer: NodeJS.Timeout | undefined;
  private frame = 0;
  private active = false;

  constructor(enabled: boolean) {
    this.enabled = enabled;
  }

  start(label: string): void {
    if (!this.enabled) return;
    this.active = true;
    this.render(label);
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.frame = (this.frame + 1) % SPINNER_FRAMES.length;
        this.render(label);
      }, 80);
    }
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.enabled && this.active) {
      process.stderr.write("\r\x1b[2K");
    }
    this.active = false;
  }

  private render(label: string): void {
    process.stderr.write(`\r\x1b[2K${DIM_GREY}${SPINNER_FRAMES[this.frame]} ${label}${RESET}`);
  }
}

async function runCli(): Promise<number> {
  const args = parseSuggestArgs(process.argv.slice(2));
  if (!args.description) {
    process.stderr.write(
      `${RED}Usage: suggest.ts [--model <spec>] [--cwd <dir>] -- <description>${RESET}\n`,
    );
    return 1;
  }

  const cwd = args.cwd || process.cwd();
  const model = resolveSmolModel({ explicit: args.model, cwd });
  const ompArgs = buildSuggestOmpArgs(args.description, { model, cwd });

  const spinner = new SuggestSpinner(Boolean(process.stderr.isTTY));
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe"> | null = null;

  const onSigInt = () => {
    spinner.stop();
    try {
      proc?.kill("SIGINT");
    } catch {
      // ignore
    }
    process.exit(130);
  };
  process.on("SIGINT", onSigInt);

  spinner.start("Suggesting command...");
  try {
    proc = Bun.spawn(ompArgs, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      cwd: existsSync(cwd) ? cwd : undefined,
    });

    const [stdoutText, stderrText, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    spinner.stop();

    if (exitCode !== 0) {
      const msg = stderrText.trim() || `omp exited with status ${exitCode}`;
      process.stderr.write(`${RED}${msg}${RESET}\n`);
      return exitCode || 1;
    }

    const cleaned = cleanSuggestedCommand(stdoutText);
    if (!cleaned) {
      process.stderr.write(`${RED}No command suggested.${RESET}\n`);
      return 1;
    }

    process.stdout.write(`${cleaned}\n`);
    return 0;
  } catch (err) {
    spinner.stop();
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${RED}${message}${RESET}\n`);
    return 1;
  } finally {
    spinner.stop();
    process.off("SIGINT", onSigInt);
  }
}

if (import.meta.main) {
  runCli().then((code) => process.exit(code));
}
