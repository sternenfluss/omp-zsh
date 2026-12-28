import { BUILTIN_META_COMMANDS, DEFAULT_BUILTIN_AGENTS, discoverAgents, findAgentByName } from "../agents.ts";
import { getAgentDir } from "../session.ts";
import { splitModelSpec } from "../models.ts";
import { resolveNextRoute } from "./routing.ts";
import { nativeKeywords, readKeywordSettings, reviewKeywords, type KeywordMatch } from "./magic-keywords.ts";
import { policyFor, readOnly, resolveActor } from "./prepare-turn.ts";
import { commandKind, parseWorkflowOptions } from "./workflow-options.ts";

/** Cached only for one preview editor. Enter always resolves a fresh context. */
export function draftContext(cwd = process.cwd(), env = process.env) {
  const dir = getAgentDir(env);
  const route = resolveNextRoute({ cwd, env, explicitModel: env.OMP_ZSH_MODEL_OVERRIDE });
  return {
    agents: discoverAgents(cwd, dir), settings: readKeywordSettings(dir, cwd),
    policy: policyFor(env.OMP_ZSH_MAGIC_KEYWORDS), sticky: env.OMP_ZSH_AGENT || "",
    gate: env.OMP_ZSH_INTENT_GATE === "1", model: env.OMP_ZSH_MODEL_OVERRIDE, sessionModel: env.OMP_ZSH_MODEL,
    routeModel: route?.thinking ? `${route.model}:${route.thinking}` : route?.model,
  };
}
type Context = ReturnType<typeof draftContext>;
const direct = new Set(["", "ask", "sage", "build", "plan", "p", "architect", "arch", "1", "once", "oneshot", "0", "tmp", "temp", "ephemeral", "new", "reset", "n", "ulw", "ultrawork"]);
const delivery = new Set(["steer", "st", "queue", "q", "follow-up", "tan", "btw", ";"]);
const planningTools = DEFAULT_BUILTIN_AGENTS.find(a => a.name === "plan")!.tools;
const askingTools = DEFAULT_BUILTIN_AGENTS.find(a => a.name === "ask")!.tools;

// Zsh supplies both the original spelling and its (Q)-unquoted value. Map only
// positional arguments back to the draft, never checks, flags, IDs or slugs.
export interface Argument { raw: string; value: string }
interface Span { from: number; to: number; tone: string; palette?: string }
export interface DraftReview {
  action: "send" | "confirm" | "edit" | "blocked";
  hint: string;
  spans: Span[];
  authorize?: string;
  key?: string;
}

function project(draft: string, start: number, args: Argument[], indices: number[], actionIndex?: number) {
  let text = "";
  let commandSpan: Span | undefined;
  const offsets: number[] = [];
  let cursor = start;
  const included = new Set(indices);
  for (const [i, arg] of args.entries()) {
    const at = draft.indexOf(arg.raw, cursor);
    if (at < 0) throw new Error("Check the quoted arguments in this draft.");
    const newline = included.has(i - 1) && draft.slice(cursor, at).includes("\n");
    cursor = at + arg.raw.length;
    if (i === actionIndex) {
      const from = Array.from(draft.slice(0, at)).length;
      commandSpan = { from, to: from + Array.from(arg.raw).length, tone: "command" };
    }
    if (!included.has(i)) continue;
    if (text) { offsets.push(-1); text += newline ? "\n" : " "; }
    let raw = 0;
    for (let n = 0; n < arg.value.length; n++) {
      raw = arg.raw.indexOf(arg.value[n]!, raw);
      offsets.push(raw < 0 ? -1 : at + raw++);
    }
    text += arg.value;
  }
  return { text, offsets, commandSpan };
}

function planIndices(args: string[]): number[] {
  const indices: number[] = [];
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    if (!literal && args[i] === "--") { literal = true; continue; }
    if (!literal && ["-m", "--model", "--into", "--prewalk-into", "--plan-yolo-into"].includes(args[i]!)) { i++; continue; }
    if (!literal && ["--yolo", "--plan-yolo", "--prewalk"].includes(args[i]!)) continue;
    indices.push(i);
  }
  return indices;
}

export function inspectDraft(draft: string, args: Argument[], ctx: Context, confirmed: string[] = []): DraftReview {
  const pass: DraftReview = { action: "send", hint: "", spans: [] };
  if (!draft.startsWith(":") || /^:(?:[:!?+]|\s+\/)/.test(draft)) return pass;
  const cmd = /^:([>;]|[^\s]*)/.exec(draft)?.[1] ?? "";
  const start = 1 + cmd.length;
  const plan = cmd === "plan" || cmd === "p";
  const architect = cmd === "architect" || cmd === "arch";
  const values = args.map(a => a.value);
  if (plan && values[0]?.toLowerCase() === "native") {
    return { ...pass, hint: "Native OMP planning · resident session", spans: [{ from: 1, to: start, tone: "command", palette: "plan" }] };
  }
  const askAt = values.indexOf("--ask");
  const separator = values.indexOf("--");
  if (cmd === "review" || ((cmd === "diff" || cmd === "d") && askAt >= 0 && (separator < 0 || askAt < separator))) {
    return { ...pass, hint: "Git review · one turn", spans: [{ from: 1, to: start, tone: "command", palette: "review" }] };
  }
  const isWorkflow = commandKind(cmd, values[0]);
  const ulw = cmd === "ulw" || cmd === "ultrawork";
  const promptCommand = direct.has(cmd);
  if (!isWorkflow && !promptCommand && !delivery.has(cmd) && BUILTIN_META_COMMANDS.has(cmd)) return pass;
  let text = draft.slice(start).trimStart();
  let offset = draft.length - text.length;
  let offsets: number[] | undefined;
  let alias: string | undefined;
  let actor = "";
  let tools: string[] | undefined;
  let preview = "";
  let plugin = false;
  let actorModel: string | undefined;
  let commandSpan: Span | undefined;
  let commandPalette = plan ? "plan" : cmd;
  if (isWorkflow) {
    const parsed = parseWorkflowOptions(cmd, values);
    if (cmd !== "hyperplan") commandPalette = parsed.kind ?? cmd;
    preview = parsed.preview;
    const actionIndex = parsed.backgroundIndex ?? (plan ? 0 : undefined);
    ({ text, offsets, commandSpan } = project(draft, start, args, parsed.promptIndices, actionIndex));
    if (parsed.ship || parsed.makePr || (parsed.verifyGate === false && parsed.kind === "ulw-execute")) {
      commandSpan = { from: 1, to: start, tone: "caution" };
    }
  } else if (delivery.has(cmd)) {
    if (cmd === "tan") {
      const op = values[0]?.toLowerCase();
      if (!op || ["list", "ls", "show", "inject", "cancel", "tui"].includes(op)) return pass;
      const skip = op === "spawn" ? 1 : op === "steer" ? 2 : 0;
      ({ text, offsets } = project(draft, start, args, values.map((_, i) => i).slice(skip)));
      preview = op === "steer" ? "worker steer" : "independent worker";
    } else if (cmd === "btw" || cmd === ";") {
      if (/^(?:list|ls|show|view|select|use|new|\+|@|--?\w)(?:\s|$)/.test(text)) return pass;
      preview = "side question";
    } else preview = /^(?:queue|q|follow-up)$/.test(cmd) ? "after turn" : "steer now";
  } else {
    plugin = true;
    if (plan || architect) {
      ({ text, offsets } = project(draft, start, args, planIndices(values)));
      const automatic = architect && values.some(v => ["--yolo", "--plan-yolo", "--prewalk"].includes(v));
      tools = automatic ? undefined : planningTools;
      preview = automatic ? "automatic implementation" : "read-only plan";
    } else if (cmd === "ask" || cmd === "sage") {
      tools = askingTools;
      preview = "read-only Q&A";
    } else if (cmd !== "build") {
      if (!promptCommand && !findAgentByName(ctx.agents, cmd) && !nativeKeywords.some(k => k.word === cmd)) return pass;
      const resolved = resolveActor(promptCommand ? "" : cmd, ctx.sticky, ctx.agents);
      alias = resolved.alias;
      tools = resolved.actor?.tools;
      actor = resolved.actor?.name ?? "";
      actorModel = resolved.actor?.overrideModel ?? resolved.actor?.model;
      if (resolved.actor?.thinkingLevel) actorModel = `${actorModel ?? ""}:${resolved.actor.thinkingLevel}`;
      if (alias) {
        if (!text) return { ...pass, action: "blocked", hint: `Usage: :${alias} <prompt>` };
        text = draft.slice(1);
        offset = 1;
      }
      if (ulw && readOnly(tools)) return { ...pass, action: "blocked", hint: "Ultrawork needs a writable agent. Switch with :build first." };
      if (ulw) preview = "rigorous turn";
      else if (actor) preview = `${actor} · ${!promptCommand ? (text ? "one turn" : "sticky") : "active agent"}`;
    }
  }

  const restricted = readOnly(tools);
  const result = reviewKeywords(text, {
    policy: ctx.policy, settings: ctx.settings, tools, alias, confirmed,
    pluginEnabled: ctx.gate, allowPlugin: plugin && !restricted, explicitUltrawork: ulw,
    hasExplicitEffort: !!splitModelSpec(ctx.model || actorModel || ctx.routeModel || ctx.sessionModel || "").thinking,
  });
  const matches = result.matches;
  if (alias && !matches.some(m => m.word === alias && m.availability !== "unavailable")) {
    return { ...pass, action: "blocked", hint: `:${alias} unavailable: check keyword settings or the active agent's tools.` };
  }
  const ambiguous = matches.filter(m => m.status === "ambiguous");
  const spans: Span[] = [];
  // ZLE indexes Unicode characters, not display cells or UTF-16 code units.
  let units = 0, chars = 0;
  function zleIndex(pos: number) {
    while (units < pos) { units += draft.codePointAt(units)! > 0xffff ? 2 : 1; chars++; }
    return chars;
  }
  if (cmd && !alias && preview && (text || isWorkflow)) {
    const span = commandSpan ?? { from: 1, to: start, tone: "command" };
    span.palette = commandPalette;
    spans.push(span);
  }
  for (const m of matches) {
    if (m.status === "unavailable") continue;
    const from = offsets ? offsets[m.from] : offset + m.from;
    const last = offsets ? offsets[m.to - 1] : offset + m.to - 1;
    if (from === undefined || from < 0 || last === undefined || last < from) continue;
    let tone = m.word;
    if (m.status === "ambiguous") tone = "warn";
    else if (m.kind === "plugin") tone = "plugin";
    else if (isWorkflow || delivery.has(cmd)) tone = "possible";
    const span: Span = { from: zleIndex(from), to: zleIndex(last + 1), tone };
    // The gate groups synonyms by effect. Color the actual words the user typed.
    if (tone === "plugin") span.palette = text.slice(m.from, m.to).toLowerCase().replace(/\s+/g, "-");
    spans.push(span);
  }
  const canChoose = (m: KeywordMatch) => m.kind === "native" && (!!cmd || !!findAgentByName(ctx.agents, m.word));
  const authorize = ctx.policy === "explicit" ? ambiguous.find(canChoose)?.word : undefined;
  const effects = new Set((ambiguous.length ? ambiguous : matches).map(m =>
    m.status === "unavailable" ? `${m.word} unavailable` : `${m.word}: ${m.availability === "unknown" ? "may " : ""}${m.effect}`));
  const hint = [preview, ...effects, ...result.warnings].filter(Boolean).join(" · ");
  // Confirmation is local to this revision, policy and actor. Never persist it.
  const key = Bun.hash(JSON.stringify([draft, ctx.policy, ctx.settings, actor, tools, ctx.sticky, ctx.model, preview, ctx.gate])).toString(16);
  return { action: result.decision, hint, spans, authorize, key };
}

// The editor sends raw text and pairs of shell words and their unquoted values.
// Neither command spelling nor prompt content is ever evaluated as shell source.
export function reviewFrame(fields: string[], ctx: Context): DraftReview {
  const [confirmed, draft, ...parts] = fields;
  const args: Argument[] = [];
  for (let i = 0; i < parts.length; i += 2) args.push({raw: parts[i]!, value: parts[i + 1]!});
  try {
    return inspectDraft(draft!, args, ctx, confirmed ? confirmed.split(",") : []);
  } catch (error) {
    return { action: "blocked", spans: [], hint: error instanceof Error ? error.message : String(error) };
  }
}

export function safeHint(text: string) {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 220);
}

if (import.meta.main) {
  const ctx = draftContext();
  if (process.argv[2] === "aliases") {
    for (const k of nativeKeywords) {
      if (findAgentByName(ctx.agents, k.word) || ctx.settings?.enabled === false || ctx.settings?.[k.id] === false) continue;
      console.log(`${k.word}\t${k.effect}${k.requires.length ? ` (requires ${k.requires.join(" + ")})` : ""}`);
    }
  } else {
    const reply = reviewFrame((await Bun.stdin.text()).split("\0"), ctx);
    const edits = reply.spans.filter(s => s.tone === "warn").map(s => `${s.from}:${s.to}`).join(",");
    process.stdout.write([reply.action, reply.key, reply.authorize, edits, safeHint(reply.hint), "end"].join("\0"));
  }
}
