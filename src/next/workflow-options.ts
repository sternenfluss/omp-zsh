import { NOTEPAD_KINDS, slugifyPlanName } from "./orch-state.ts";

type Workflow = "goal" | "ralph" | "ulw-execute" | "boulder" | "verify" | "ulw-plan" |
  "show" | "edit" | "list" | "save" | "approve" | "review" | "stop";

const commands: Record<string, Workflow> = {
  goal: "goal", ">": "goal", ralph: "ralph", loop: "ralph",
  "ulw-execute": "ulw-execute", uexec: "ulw-execute", "start-work": "ulw-execute",
  boulder: "boulder", bd: "boulder", verify: "verify", vg: "verify",
  "ulw-plan": "ulw-plan", uplan: "ulw-plan", hyperplan: "ulw-plan",
};
const plans: Record<string, Workflow> = {
  deep: "ulw-plan", execute: "ulw-execute", exec: "ulw-execute",
  show: "show", edit: "edit", list: "list", ls: "list", save: "save", approve: "approve", review: "review",
};

// The same names and arities drive completion, prompt selection and both transports.
// On :goal, a Ralph-only option selects Ralph rather than becoming part of the objective.
const options = [
  ["--bg --background", "goal ralph ulw-execute", "flag", "Run in the background"],
  ["--budget --token-budget -b", "goal", "value", "Goal token budget (e.g. 20k)"],
  ["--yes -y", "goal", "flag", "Drop goal without prompting"],
  ["--help -h", "goal verify", "flag", "Show usage"],
  ["--loop", "ralph", "flag", "Use the Ralph loop"],
  ["--promise --completion-promise", "ralph", "value", "Require completion promise"],
  ["--max --max-iterations", "ralph ulw-execute", "value", "Maximum iterations"],
  ["--verify-gate --verify", "ralph ulw-execute", "flag", "Require verification"],
  ["--no-verify-gate --no-verify", "ralph ulw-execute", "flag", "Disable verification"],
  ["--qa", "ralph ulw-execute verify", "flag", "Include QA in verification"],
  ["--check -c", "ralph ulw-execute verify", "value", "Run a local check (repeatable)"],
  ["--worktree", "ulw-execute", "optional", "Use a worktree (optional =path)"],
  ["--make-pr", "ulw-execute", "flag", "Request pull request creation"],
  ["--ship", "ulw-execute", "flag", "Request publishing"],
  ["--plan", "verify", "value", "Plan slug to verify"],
  ["--slug", "ulw-plan ulw-execute show edit save approve review", "value", "Plan slug"],
  ["--fast", "ulw-plan", "flag", "Skip gap analysis"],
  ["--no-review", "ulw-plan", "flag", "Skip contract review"],
  ["--max-reviews", "ulw-plan", "value", "Maximum review rounds"],
  ["--plain", "list", "flag", "Print plans without the picker"],
  ["--model -m", "goal ralph ulw-execute ulw-plan review verify", "value", "Override model"],
  ["--json", "ralph ulw-execute boulder verify", "flag", "Output JSON"],
] as const;
const flags = new Map<string, { name: string; owners: string[]; arity: string; description: string }>();
for (const [names, owners, arity, description] of options) {
  const [name, ...aliases] = names.split(" ");
  const option = { name: name!, owners: owners.split(" "), arity, description };
  flags.set(name!, option);
  for (const alias of aliases) flags.set(alias, option);
}

export function commandKind(command: string, subcommand?: string): Workflow | undefined {
  const plan = command === "plan" || command === "p";
  const table = plan ? plans : commands;
  const key = plan ? subcommand?.toLowerCase() ?? "" : command;
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function allowed(owners: string[], kind: Workflow): boolean {
  if (kind === "goal" && owners.includes("ralph")) return true;
  return owners.includes(kind);
}

export function workflowCompletions(command: string, subcommand?: string): string[] {
  let kind = commandKind(command, subcommand);
  if (!kind) return [];
  if (kind === "boulder" && subcommand?.toLowerCase() === "resume") kind = "ulw-execute";
  const rows: string[] = [];
  for (const [name, option] of flags) {
    if (command === "hyperplan" && (name === "--fast" || name === "--no-review")) continue;
    if (allowed(option.owners, kind)) rows.push(`${name}\t${option.description}`);
  }
  return rows;
}

/** Exact, positive whole-token counts. Decimal suffixes may not round the requested cap. */
export function parseTokenBudget(raw: string): number | null {
  const match = /^(\d+(?:[,_]\d+)*)(?:\.(\d+))?([km])?$/i.exec(raw.trim());
  if (!match) return null;
  const scale = match[3]?.toLowerCase() === "m" ? 6 : match[3] ? 3 : 0;
  const fraction = (match[2] || "").replace(/0+$/, "");
  if (fraction.length > scale) return null;
  const value = Number(match[1]!.replace(/[,_]/g, "") + fraction.padEnd(scale, "0"));
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function positiveInteger(name: string, value: string): number {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${name} requires a positive integer.`);
  }
  return n;
}

interface WorkflowOptions {
  kind?: Workflow;
  promptIndices: number[];
  preview: string;
  pos: string[];
  background: boolean;
  backgroundIndex?: number;
  goalOp?: "create" | "get" | "pause" | "resume" | "drop" | "help";
  objective?: string;
  tokenBudget?: number;
  yes?: boolean;
  help?: boolean;
  model?: string;
  planSlug?: string;
  completionPromise?: string;
  maxIterations?: number;
  verifyGate?: boolean;
  includeQa?: boolean;
  checkCommands: string[];
  worktreePath?: string | boolean;
  makePr?: boolean;
  ship?: boolean;
  fast?: boolean;
  noReview?: boolean;
  maxReviews?: number;
  plain?: boolean;
  jsonOut?: boolean;
}

interface Launcher {
  cwd: string;
  sessionId?: string;
  sessionFile?: string;
  stateFile?: string;
}

/** Shared with the executors and daemon so direct calls cannot silently skip a requested check. */
export function resolveLoopGate(kind: "ralph" | "ulw-execute", opts: {
  maxIterations?: number;
  verifyGate?: boolean;
  includeQa?: boolean;
  checkCommands?: string[];
}): boolean {
  if (opts.maxIterations !== undefined && (!Number.isSafeInteger(opts.maxIterations) || opts.maxIterations < 1)) {
    throw new Error("--max requires a positive integer.");
  }
  if (opts.includeQa || opts.checkCommands?.length) {
    if (opts.verifyGate === false) throw new Error("--no-verify conflicts with --qa or --check.");
    return true;
  }
  return opts.verifyGate ?? (kind === "ulw-execute" || process.env.OMP_ZSH_VERIFY_GATE === "1");
}

function resolveGoal(out: WorkflowOptions, indices: number[], literalStart: number): void {
  const { pos } = out;
  const first = indices[0]! < literalStart ? pos[0]?.toLowerCase() : undefined;
  if (out.help || first === "help") out.goalOp = "help";
  else if (!pos.length || (pos.length === 1 && (first === "get" || first === "status" || first === "show"))) out.goalOp = "get";
  else if (pos.length === 1 && (first === "pause" || first === "resume")) out.goalOp = first;
  else if (pos.length === 1 && (first === "clear" || first === "drop" || first === "cancel")) out.goalOp = "drop";
  else {
    out.goalOp = "create";
    if (first === "start" || first === "create") {
      pos.shift();
      indices.shift();
    }
    out.objective = pos.join(" ").trim();
    if (!out.objective) throw new Error("Usage: :goal [--budget 50k] <objective>");
    out.promptIndices = indices;
  }
  if (out.tokenBudget && out.goalOp !== "create") throw new Error("--budget requires a new goal objective.");
  if (out.yes && out.goalOp !== "drop") throw new Error("--yes applies only to :goal drop.");
}

function parse(kind: Workflow | undefined, args: string[], start: number, launcher?: Launcher): WorkflowOptions {
  const out: WorkflowOptions = { kind, background: false, pos: [], promptIndices: [], preview: "", checkCommands: [] };
  if (!kind) return out;
  const indices: number[] = [];
  const { pos } = out;
  let literalStart = args.length;
  let worktreeCandidate = -1;
  let gateOn = false;
  let gateOff = false;
  let budgetText: string | undefined;
  let executionFlag: string | undefined;
  for (let i = start; i < args.length; i++) {
    const arg = args[i]!;
    if (i >= literalStart || !arg.startsWith("-") || arg === "-") {
      pos.push(arg);
      indices.push(i);
      continue;
    }
    if (arg === "--") {
      literalStart = i + 1;
      continue;
    }
    // Only direct executor CLIs accept launcher metadata. Shell input was already
    // validated without these options, before snapshots, lease changes or RPC.
    if (launcher && (arg === "--cwd" || arg === "--session" || arg === "--session-file" || arg === "--state-file")) {
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${arg}.`);
      if (arg === "--cwd") launcher.cwd = value;
      else if (arg === "--session") launcher.sessionId = value || undefined;
      else if (arg === "--session-file") launcher.sessionFile = value || undefined;
      else launcher.stateFile = value || undefined;
      continue;
    }
    const eq = arg.indexOf("=");
    const spelling = eq < 0 ? arg : arg.slice(0, eq);
    const option = flags.get(spelling);
    if (!option || !(allowed(option.owners, kind) || (kind === "boulder" && option.owners.includes("ulw-execute")))) {
      throw new Error(`Unknown option ${spelling} for ${kind}. Use -- before literal text.`);
    }
    if (kind === "goal" && !option.owners.includes("goal") && option.name !== "--json") out.kind = "ralph";
    if (kind === "boulder" && !option.owners.includes("boulder")) executionFlag = spelling;
    let value = "";
    if (option.arity === "flag") {
      if (eq !== -1) throw new Error(`${spelling} does not take a value.`);
    } else if (eq !== -1 || option.arity === "value") {
      value = eq !== -1 ? arg.slice(eq + 1) : args[++i] || "";
      if (!value.trim() || (eq === -1 && value.startsWith("-"))) {
        throw new Error(`Missing value for ${spelling}. Use ${spelling}=VALUE for a value starting with '-'.`);
      }
    }
    switch (option.name) {
      case "--bg":
        out.background = true;
        out.backgroundIndex ??= i;
        break;
      case "--help": out.help = true; break;
      case "--yes": out.yes = true; break;
      case "--budget": {
        const budget = parseTokenBudget(value);
        if (!budget) throw new Error(`Invalid token budget: ${value} (expected a positive token count, e.g. 50k).`);
        out.tokenBudget = budget;
        budgetText = value.trim();
        break;
      }
      case "--promise": out.completionPromise = value; break;
      case "--max": out.maxIterations = positiveInteger(spelling, value); break;
      case "--verify-gate": gateOn = true; break;
      case "--no-verify-gate": gateOff = true; break;
      case "--qa": out.includeQa = true; break;
      case "--check": out.checkCommands.push(value); break;
      case "--worktree":
        if (out.worktreePath) throw new Error("Specify --worktree only once.");
        out.worktreePath = value || true;
        if (!value) worktreeCandidate = i + 1;
        break;
      case "--make-pr": out.makePr = true; break;
      case "--ship": out.ship = out.makePr = true; break;
      case "--plan": case "--slug":
        if (out.planSlug) throw new Error("Specify one plan slug.");
        out.planSlug = value;
        break;
      case "--fast": out.fast = true; break;
      case "--no-review": out.noReview = true; break;
      case "--max-reviews": out.maxReviews = positiveInteger(spelling, value); break;
      case "--plain": out.plain = true; break;
      case "--model": out.model = value; break;
      case "--json": out.jsonOut = true; break;
    }
  }

  if (kind === "boulder") {
    const action = pos[0]?.toLowerCase() || "status";
    if (action === "resume") {
      out.kind = "ulw-execute";
      pos.shift();
      indices.shift();
    } else {
      if (executionFlag) throw new Error(`${executionFlag} requires :boulder resume.`);
      if (action === "audit" || action === "ledger") {
        if (pos[1] !== undefined) positiveInteger("Ledger limit", pos[1]);
        if (pos.length > 2) throw new Error("Usage: :boulder ledger [N]");
      } else if (action === "notes" || action === "notepad") {
        if (pos.length > 3 || (pos[2] !== undefined && !NOTEPAD_KINDS.some(k => k === pos[2]))) {
          throw new Error("Usage: :boulder notepad [slug] [kind]");
        }
      } else if (pos.length > 1 || !["status", "show", "pause", "stop", "clear"].includes(action)) {
        throw new Error("Usage: :boulder [status|resume|pause|stop|notepad [slug] [kind]|ledger [N]|clear]");
      }
    }
  }
  if (out.kind === "ralph" && out.tokenBudget) throw new Error("A native --budget cannot be combined with Ralph loop options.");
  if (out.kind === "ralph" && (out.help || out.yes)) throw new Error("Goal controls cannot be combined with Ralph loop options.");
  if (out.kind === "goal" && out.jsonOut && !out.background) throw new Error("--json requires --bg for a native goal.");
  if (out.noReview && out.maxReviews) throw new Error("--max-reviews cannot be combined with --no-review.");
  if (gateOff && gateOn) throw new Error("--no-verify conflicts with --verify-gate.");
  if (out.kind === "ralph" || out.kind === "ulw-execute") {
    if (gateOff || gateOn) out.verifyGate = gateOn;
    out.verifyGate = resolveLoopGate(out.kind, out);
  }
  if (out.kind === "ulw-execute" && worktreeCandidate >= 0) {
    const at = indices.indexOf(worktreeCandidate);
    // --worktree parser denotes the plan, not an implicit switch to the active
    // plan. A path, a second positional argument or --worktree=DIR disambiguates.
    if (at >= 0 && (out.planSlug || pos.length > 1 || /[/\\]|^\.{1,2}$/.test(pos[at]!))) {
      if (!pos[at]!.trim()) throw new Error("Empty worktree path.");
      out.worktreePath = pos[at];
      pos.splice(at, 1);
    }
  }
  if (out.kind === "ulw-execute" || kind === "show" || kind === "edit" || kind === "approve" || kind === "review") {
    if (pos.length > 1 || (out.planSlug && pos.length)) throw new Error("Specify one plan slug.");
    out.planSlug ??= pos[0];
  }
  if (out.planSlug !== undefined) {
    if (!/[a-z0-9]/i.test(out.planSlug) || /[/\\]/.test(out.planSlug)) throw new Error("Invalid plan slug.");
    out.planSlug = slugifyPlanName(out.planSlug);
  }
  if (kind === "list" && pos.length) throw new Error("Usage: :plan list [--plain]");

  const prefix = out.background ? "Background · " : "";
  if (out.kind === "goal") {
    resolveGoal(out, indices, literalStart);
    if (out.goalOp === "create") out.preview = `${prefix}Goal${budgetText ? ` · ${budgetText} tokens` : ""}`;
  } else if (out.kind === "ralph" || kind === "ulw-plan" || (kind === "verify" && !out.help)) {
    out.objective = pos.join(" ").trim();
    if (!out.objective && kind !== "verify") throw new Error(`Usage: :${out.kind} [options] <${kind === "ulw-plan" ? "topic" : "task"}>`);
    out.promptIndices = indices;
    if (kind === "ulw-plan") out.preview = "Plan · draft" + (out.noReview ? " · no review" : " · review");
    if (kind === "verify") out.preview = "Verify changes";
  }
  if (out.kind === "ralph" || out.kind === "ulw-execute") {
    const engine = out.kind === "ralph" ? `Ralph · max ${out.maxIterations ?? 5}` :
      `Boulder · ${out.planSlug || "active plan"}${out.maxIterations ? ` · max ${out.maxIterations}` : ""}`;
    out.preview = `${prefix}${engine} · gate ${out.verifyGate ? "on" : "off"}`;
    if (out.worktreePath) out.preview += ` · worktree${out.worktreePath === true ? "" : ` ${out.worktreePath}`}`;
    if (out.makePr) out.preview += out.ship ? " · publish requested" : " · PR requested";
  }
  return out;
}

/** Parsed Zsh words (no launcher separator); indices are into the original args. */
export function parseWorkflowOptions(command: string, args: string[]): WorkflowOptions {
  const parsed = parse(commandKind(command, args[0]), args, command === "plan" || command === "p" ? 1 : 0);
  if (command === "hyperplan") {
    if (parsed.fast || parsed.noReview) throw new Error(":hyperplan requires both gap analysis and contract review.");
    parsed.preview = "Hyperplan · 5 critics · cross-critique · review";
  }
  return parsed;
}

export function workflowPromptIndices(command: string, args: string[]): number[] {
  return parseWorkflowOptions(command, args).promptIndices;
}

/** Direct foreground CLIs also accept session metadata. Their -- is always the user's. */
export function parseWorkflowCli(command: string, args: string[]): WorkflowOptions & Launcher {
  const launcher: Launcher = { cwd: process.cwd() };
  const kind = command === "stop" ? "stop" : commandKind(command) ?? commandKind("plan", command);
  try {
    if (!kind) throw new Error(`Unknown workflow: ${command}`);
    const options = parse(kind, args, 0, launcher);
    if (options.background) throw new Error("Use the daemon client for a background workflow.");
    return Object.assign(options, launcher);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  }
}

if (import.meta.main) {
  const [action, command, ...args] = process.argv.slice(2);
  if (action === "complete") {
    for (const row of workflowCompletions(command!, args[0])) process.stdout.write(row + "\n");
  } else {
    try {
      const result = parseWorkflowOptions(command!, args);
      if (action !== "route" || !result.kind) throw new Error("Expected a workflow command.");
      const control = result.kind === "goal" && result.goalOp !== "create" && result.goalOp !== "resume";
      const route = `${result.background ? "bg-" : ""}${result.kind}${control && !result.background ? "-control" : ""}`;
      process.stdout.write(`${route}:${result.promptIndices.join(":")}`);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
      process.exit(1);
    }
  }
}
