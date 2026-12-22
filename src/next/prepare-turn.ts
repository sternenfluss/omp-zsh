import { compileAgentRunnerArgs, discoverAgents, findAgentByName, isPrimaryCapable, type AgentEntry } from "../agents.ts";
import { getAgentDir } from "../session.ts";
import { splitModelSpec } from "../models.ts";
import { evaluateIntentGate } from "./intent-gate.ts";
import { nativeKeywords, readKeywordSettings, reviewKeywords, type KeywordPolicy } from "./magic-keywords.ts";
import { resolveNextRoute } from "./routing.ts";

export function policyFor(raw: string | undefined): KeywordPolicy {
  return raw === "native" || raw === "explicit" ? raw : "smart";
}

export function readOnly(tools?: readonly string[]): boolean {
  return !!tools?.length && !tools.some(tool => ["edit", "write", "bash", "task", "eval", "*"].includes(tool));
}

/** Existing names (including disabled profiles) take precedence over magic aliases. */
export function resolveActor(command: string, sticky: string, agents: AgentEntry[]) {
  const named = command && findAgentByName(agents, command);
  const alias = !named && nativeKeywords.some(k => k.word === command) ? command : undefined;
  const name = alias || !command ? sticky : command;
  const actor = named || (name && name !== "build" ? findAgentByName(agents, name) : undefined);
  if (name && name !== "build" && !actor) throw new Error(`Unknown agent or command: :${name}`);
  if (actor && (actor.disabled || !isPrimaryCapable(actor))) {
    throw new Error(`Agent '${actor.name}' is ${actor.disabled ? "disabled" : "subagent-only"}.`);
  }
  return { actor, alias };
}

// The runner and daemon both consume scalar flags. Merge the directive into the
// profile's existing instruction instead of replacing it with a second flag.
function addDirective(args: string[], directive: string) {
  const index = args.findIndex(a => a === "--system-prompt" || a === "--append-system-prompt");
  if (index < 0) args.push("--append-system-prompt", directive);
  else args[index + 1] += `\n\n${directive}`;
}

export function prepareTurn(prompt: string, command: string, explicitUltrawork: boolean, extra: string[], env = process.env) {
  const cwd = process.cwd();
  const agentDir = getAgentDir(env);
  const sticky = env.OMP_ZSH_AGENT ?? "";
  const { actor, alias } = resolveActor(command, sticky, command || sticky ? discoverAgents(cwd, agentDir) : []);
  const profile = actor && compileAgentRunnerArgs(actor, {
    cwd, agentDir,
    hasModelOverride: !!env.OMP_ZSH_MODEL_OVERRIDE || extra.includes("--model"),
    hasServiceTierOverride: !!env.OMP_ZSH_SERVICE_TIER,
    hasApprovalOverride: !!env.OMP_ZSH_APPROVAL_MODE,
  });
  const args = profile ? [...profile.runnerArgs, ...extra] : extra;
  const explicitModel = args.includes("--model") ? args[args.lastIndexOf("--model") + 1] : env.OMP_ZSH_MODEL_OVERRIDE;
  const route = resolveNextRoute({ explicitModel, cwd, env });
  if (route) {
    args.push("--model", route.model);
    if (route.thinking && !args.includes("--thinking")) args.push("--thinking", route.thinking);
    for (const fallback of route.fallbackModels) args.push("--fallback-model", fallback);
  }
  const tools = args.includes("--tools") ? args[args.indexOf("--tools") + 1]?.split(",") : undefined;
  const restricted = readOnly(tools);
  if (explicitUltrawork && restricted) throw new Error("Ultrawork needs a writable agent. Switch with :build first.");
  const settings = readKeywordSettings(agentDir, cwd);
  if (alias) {
    if (!prompt.trim()) throw new Error(`Usage: :${alias} <prompt>`);
    const aliasMatch = reviewKeywords(alias, { policy: "native", alias, tools, settings }).matches[0];
    if (!aliasMatch || aliasMatch.availability === "unavailable") {
      throw new Error(`:${alias} is unavailable: ${aliasMatch?.reason ?? "check keyword settings and agent tools"}.`);
    }
    prompt = `${alias} ${prompt}`;
  }
  const model = route?.model || explicitModel;
  const hasExplicitEffort = args.includes("--thinking") || !!splitModelSpec(model || env.OMP_ZSH_MODEL || "").thinking;
  const result = evaluateIntentGate(prompt, {
    cwd,
    settings,
    intentGateEnabled: env.OMP_ZSH_INTENT_GATE === "1" && !restricted,
    explicitUltrawork,
    hasExplicitEffort,
    policy: policyFor(env.OMP_ZSH_MAGIC_KEYWORDS),
    confirmedPlugin: env._OMP_ZSH_CONFIRMED_PLUGIN === "1",
  });
  if (result.appendSystemPrompt) addDirective(args, result.appendSystemPrompt);
  // --thinking is independent of the chosen model, including an agent role or
  // a model inherited from the session. Never rewrite the selector to add a hint.
  if (result.effortBump) args.push("--thinking", result.effortBump);
  return { actor, alias, model, result, args };
}

if (import.meta.main) {
  const [command, mode, ...extra] = process.argv.slice(2);
  try {
    const prompt = await Bun.stdin.text();
    const turn = prepareTurn(prompt, command ?? "", mode === "ulw", extra);
    const { actor, model, result, args } = turn;
    // NUL framing keeps the prompt, model names and profile instructions data,
    // even when they contain newlines, shell substitutions or trailing spaces.
    process.stdout.write(["turn", actor?.name, model, result.prompt === prompt ? "" : result.prompt,
      result.ultrawork ? "ulw" : "", result.effortBump, ...args, "end"].join("\0"));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
