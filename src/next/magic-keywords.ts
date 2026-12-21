import { existsSync, readFileSync } from "node:fs";
import { resolveConfigPath } from "../session.ts";

// omp 19.8.6 packages/coding-agent/src/modes/magic-keywords.ts. Effects are
// descriptions, never instructions to inject in place of omp's own notices.
export const nativeKeywords = [
  { word: "ultrathink", id: "ultrathink", effect: "request maximum automatic reasoning effort", requires: [] },
  { word: "chillax", id: "chillax", effect: "lower reasoning effort", requires: [] },
  { word: "orchestrate", id: "orchestrate", effect: "request multi-agent delegation", requires: ["task"] },
  { word: "workflowz", id: "workflow", effect: "request a structured multi-agent workflow", requires: ["task", "eval"] },
  { word: "jevify", id: "jevify", effect: "request bulk classification via judge()", requires: ["eval"] },
] as const;

type NativeKeyword = (typeof nativeKeywords)[number];
export type KeywordSettings = Partial<Record<"enabled" | NativeKeyword["id"], boolean>>;
export type KeywordPolicy = "native" | "smart" | "explicit";

export interface KeywordOptions {
  policy: KeywordPolicy;
  /** Bare alias, already expanded to the first word in the supplied prompt. */
  alias?: string;
  /** A missing or unreadable setting source is unknown; {} means omp defaults. */
  settings?: KeywordSettings | null;
  /** Omit for unknown capabilities. An empty array means no tools. */
  tools?: readonly string[];
  pluginEnabled?: boolean;
  allowPlugin?: boolean;
  explicitUltrawork?: boolean;
  hasExplicitEffort?: boolean;
  /** Native words individually authorized for this draft and destination. */
  confirmed?: readonly string[];
  /** Only a deliberate second acceptance of the same smart draft. */
  confirmedPlugin?: boolean;
}

export interface KeywordMatch {
  /** UTF-16 [from, to) in the original text, including repeated mentions. */
  from: number;
  to: number;
  word: string;
  kind: "native" | "plugin";
  status: "intentional" | "ambiguous" | "unavailable";
  availability: "available" | "unknown" | "unavailable";
  effect: string;
  reason?: string;
}

export interface KeywordReview {
  matches: KeywordMatch[];
  decision: "send" | "confirm" | "edit";
  warnings: string[];
  ultrawork: boolean;
  effortBump?: "high";
}

const settingKeys = ["enabled", ...nativeKeywords.map(row => row.id)] as const;

/** Read just the switches, without running omp, migrating files, or touching unrelated keys. */
export function readKeywordSettings(agentDir: string, cwd: string): KeywordSettings | null {
  const settings: KeywordSettings = {};
  for (const scope of ["global", "project"] as const) {
    const path = resolveConfigPath(scope, cwd, agentDir);
    if (!existsSync(path)) continue;
    let doc: unknown;
    try {
      doc = Bun.YAML.parse(readFileSync(path, "utf8"));
    } catch {
      return null; // Unreadable settings cannot justify either skipping the guard or promising activation.
    }
    if (doc == null) continue;
    if (typeof doc !== "object" || Array.isArray(doc)) return null;
    const section = (doc as Record<string, unknown>).magicKeywords;
    if (section == null) continue;
    if (typeof section !== "object" || Array.isArray(section)) return null;
    for (const key of settingKeys) {
      const value = (section as Record<string, unknown>)[key];
      if (typeof value === "boolean") settings[key] = value;
      else if (value !== undefined) delete settings[key]; // Invalid overrides fall back to the schema default.
    }
  }
  return settings;
}

// Keep offsets (including surrogate pairs) and line boundaries intact for ZLE.
function blank(span: string): string {
  return span.replace(/[^\n]+/g, line => " ".repeat(line.length));
}

/** omp's openingFence / closesFence: at most three spaces, same marker and at least the opening length. */
function maskFences(text: string): string {
  let cursor = 0;
  let output = "";
  let open = "";
  for (const line of text.matchAll(/(?:^|\n) {0,3}([`~]{3,})([^\n]*)/g)) {
    const marker = line[1]!;
    const tail = line[2]!;
    if (!open) {
      if (marker[0] === "`" && tail.includes("`")) continue;
      const start = line.index + (line[0][0] === "\n" ? 1 : 0);
      output += text.slice(cursor, start);
      cursor = start;
      open = marker;
    } else if (marker[0] === open[0] && marker.length >= open.length && !tail.trim()) {
      const end = line.index + line[0].length;
      output += blank(text.slice(cursor, end));
      cursor = end;
      open = "";
    }
  }
  return output + (open ? blank(text.slice(cursor)) : text.slice(cursor));
}

// Quoted values may contain angle brackets. A stray '<' before '>' is prose.
const tag = /<(\/?)([A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9-])(?:[^<>"']|"[^"]*"|'[^']*')*>/g;

/**
 * Match omp 19.8.6 modes/view-model/prompt/markdown-prose.ts. Index closing
 * positions before choosing spans in source order, so unbalanced tags and
 * backtick runs in a large paste don't force repeated scans to the end.
 */
export function maskNonProse(text: string): string {
  if (/[`~]{3}/.test(text)) text = maskFences(text);
  if (!text.includes("`") && !text.includes("<")) return text;

  const ends = new Map<number, number>();
  const ticks = new Map<number, number>();
  for (const run of text.matchAll(/`+/g)) {
    const len = run[0].length;
    const previous = ticks.get(len);
    if (previous !== undefined) ends.set(previous, run.index + len);
    ticks.set(len, run.index);
  }
  const opening = new Map<string, number[]>();
  for (const match of text.matchAll(tag)) {
    const name = match[2]!.toLowerCase();
    const stack = opening.get(name);
    if (match[1]) {
      const start = stack?.pop();
      if (start !== undefined) ends.set(start, match.index + match[0].length);
    } else if (!match[0].endsWith("/>")) {
      if (stack) stack.push(match.index);
      else opening.set(name, [match.index]);
    }
  }

  const marker = new RegExp("`+|<!--|" + tag.source, "g");
  let cursor = 0;
  let output = "";
  let match: RegExpExecArray | null;
  while ((match = marker.exec(text))) {
    let end = ends.get(match.index);
    if (match[0] === "<!--") {
      const close = text.indexOf("-->", marker.lastIndex);
      end = close === -1 ? text.length : close + 3;
    } else if (end === undefined && match[0][0] === "`") {
      continue; // Unmatched inline delimiters are prose, unlike an unclosed fence.
    }
    marker.lastIndex = end ?? marker.lastIndex;
    output += text.slice(cursor, match.index) + blank(text.slice(match.index, marker.lastIndex));
    cursor = marker.lastIndex;
  }
  return output + text.slice(cursor);
}

/** IntentGate additionally masks quoted literals and its historical mid-line triple fences. */
export function stripQuotedAndFenced(text: string, prose: string = maskNonProse(text)): string {
  let cursor = 0;
  let output = "";
  for (const fence of text.matchAll(/(```|~~~)[\s\S]*?\1/g)) {
    if (prose[fence.index] === " ") continue;
    output += prose.slice(cursor, fence.index) + blank(fence[0]);
    cursor = fence.index + fence[0].length;
  }
  // An apostrophe in a contraction must not consume the next opening quote.
  const quoted = /"(?:\\.|[^"\\\n])*"|(?<![\p{L}\p{N}])'(?:\\.|[^'\\\n]|(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}]))*'/gu;
  return (output + prose.slice(cursor)).replace(quoted, blank);
}

const byWord = new Map<string, NativeKeyword>(nativeKeywords.map(row => [row.word, row]));

// session/magic-keywords.ts: sentence dots are OK; path segments, extensions,
// Unicode letters/digits, namespace references and immediate calls are not.
function prosePattern(body: string, flags: string): RegExp {
  return new RegExp(String.raw`(?<![\p{L}\p{N}_./\\-])(?<!::)(?:${body})(?![\p{L}\p{N}_/\\-])(?!\.[\p{L}\p{N}_-])(?!\()`, flags);
}

const nativePattern = prosePattern(nativeKeywords.map(row => row.word).join("|"), "gu");
const pluginPattern = prosePattern(String.raw`ulw|ultrawork|think\s+hard|deep\s+think|megathink`, "giu");

function nativeMatch(keyword: NativeKeyword, from: number, options: KeywordOptions): KeywordMatch {
  const { settings, tools } = options;
  const { word, id, effect, requires } = keyword;
  let reason: string | undefined;
  if (settings?.enabled === false) reason = "magicKeywords.enabled is disabled";
  else if (settings?.[id] === false) reason = `magicKeywords.${id} is disabled`;
  else if (tools && requires.length) {
    const missing = requires.filter(tool => !tools.includes(tool));
    if (missing.length) reason = `requires ${missing.join(" and ")}`;
  }
  const unknown = settings == null || (!tools && requires.length > 0);
  return {
    word, from, to: from + word.length, kind: "native", effect, reason,
    availability: reason ? "unavailable" : unknown ? "unknown" : "available",
    status: reason ? "unavailable" : "ambiguous",
  };
}

/** Only exact lower-case tokens separated from the next word by whitespace count. */
function leadingWords(text: string, matches: KeywordMatch[]): Set<string> {
  const words = new Set<string>();
  const whitespace = /\s+/y;
  let next = text.search(/\S/);
  for (const match of matches) {
    if (match.from !== next || /[A-Z]/.test(text.slice(match.from, match.to))) break;
    whitespace.lastIndex = match.to;
    if (match.to < text.length && !whitespace.test(text)) break;
    words.add(match.word);
    next = whitespace.lastIndex;
  }
  return words;
}

/** Resolve user-authored text only. Never inject notices, edit the prompt or grant tools here. */
export function reviewKeywords(text: string, options: KeywordOptions): KeywordReview {
  const matches: KeywordMatch[] = [];
  const warnings: string[] = [];
  const hasNative = nativeKeywords.some(row => text.includes(row.word));
  const prose = hasNative || options.pluginEnabled ? maskNonProse(text) : text;
  let chillax = false;
  let ultrathink = false;
  if (hasNative) {
    for (const hit of prose.matchAll(nativePattern)) {
      const match = nativeMatch(byWord.get(hit[0])!, hit.index, options);
      matches.push(match);
      if (match.status === "unavailable") continue;
      if (match.word === "chillax") chillax = true;
      if (match.word === "ultrathink") ultrathink = true;
    }
  }
  if (chillax && ultrathink) warnings.push("chillax wins automatic effort over ultrathink; both notices may appear.");
  if (chillax) warnings.push("chillax may leave a pinned effort level lowered until changed.");

  const allowPlugin = options.allowPlugin !== false;
  const canBump = !options.hasExplicitEffort && !chillax && !ultrathink;
  let ultrawork = allowPlugin && !!options.explicitUltrawork;
  if (options.pluginEnabled) {
    const nativeCount = matches.length;
    const clean = stripQuotedAndFenced(text, prose);
    for (const hit of clean.matchAll(pluginPattern)) {
      const from = hit.index;
      const to = from + hit[0].length;
      if (text.slice(from, to) !== hit[0]) continue; // Do not bridge masked spans in multi-word triggers.
      const ulw = /^u/i.test(hit[0]);
      let reason: string | undefined;
      if (!allowPlugin) reason = "plugin modifiers are unavailable for this target";
      else if (!ulw && !canBump) reason = options.hasExplicitEffort ? "effort is pinned" : "omp controls effort";
      else if (options.policy === "explicit" && !(ulw && ultrawork)) reason = ulw ? "use :ulw" : "select effort explicitly";
      matches.push({
        word: ulw ? "ulw" : "think-hard", from, to, kind: "plugin", reason,
        effect: ulw ? "request one Ultrawork turn" : "request high reasoning effort",
        availability: reason ? "unavailable" : "available",
        status: reason ? "unavailable" : "ambiguous",
      });
    }
    if (nativeCount && matches.length !== nativeCount) matches.sort((a, b) => a.from - b.from);
  }

  const leading = options.policy === "smart" && matches.length ? leadingWords(text, matches) : undefined;
  let high = false;
  let decision: KeywordReview["decision"] = "send";
  for (const match of matches) {
    if (match.status === "unavailable") continue;
    const approved = match.kind === "native"
      ? match.word === options.alias || options.confirmed?.includes(match.word)
      : (match.word === "ulw" && ultrawork) || (options.policy === "smart" && options.confirmedPlugin);
    if (options.policy === "native" || approved || leading?.has(match.word)) {
      match.status = "intentional";
      if (match.word === "ulw") ultrawork = true;
      if (match.word === "think-hard") high = true;
    } else {
      decision = options.policy === "smart" ? "confirm" : "edit";
    }
  }
  return { matches, decision, warnings, ultrawork, effortBump: canBump && (high || ultrawork) ? "high" : undefined };
}
