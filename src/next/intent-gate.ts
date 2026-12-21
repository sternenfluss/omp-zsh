#!/usr/bin/env bun
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { getAgentDir } from "../session.ts";
import {
  type KeywordPolicy,
  type KeywordSettings,
  maskNonProse,
  readKeywordSettings,
  reviewKeywords,
} from "./magic-keywords.ts";
import { readBoulderState, readNotepadDigest } from "./orch-state.ts";

export interface ExpandedLineRangeRef {
  token: string;
  path: string;
  start: number;
  end: number;
  lines: number;
  truncated: boolean;
}

export interface IntentGateResult {
  prompt: string;
  ultrawork: boolean;
  effortBump?: "high";
  planHint: boolean;
  matchedKeywords: string[];
  expandedRefs: ExpandedLineRangeRef[];
  appendSystemPrompt?: string;
}

const DEFAULT_MAX_REFS = 8;
const DEFAULT_MAX_LINES_PER_REF = 250;
const DEFAULT_MAX_BYTES_PER_REF = 16 * 1024;
const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Expands OpenCode-style `@path#start-end` / `@path#Lstart-Lend` / `@path#Lstart`
 * file line-range references into bounded `<file_excerpt>` blocks appended to the prompt.
 */
export function expandLineRangeRefs(
  prompt: string,
  cwd: string = process.cwd(),
  opts: {
    maxRefs?: number;
    maxLinesPerRef?: number;
    maxBytesPerRef?: number;
  } = {},
): { prompt: string; expandedRefs: ExpandedLineRangeRef[] } {
  const maxRefs = opts.maxRefs ?? DEFAULT_MAX_REFS;
  const maxLinesPerRef = opts.maxLinesPerRef ?? DEFAULT_MAX_LINES_PER_REF;
  const maxBytesPerRef = opts.maxBytesPerRef ?? DEFAULT_MAX_BYTES_PER_REF;

  if (!prompt.includes("@") || !prompt.includes("#")) return { prompt, expandedRefs: [] };
  const scanText = maskNonProse(prompt);
  // Match `@path#20-45`, `@path#L20-L45`, `@path#20`, `@"path with space.ts"#10-30`
  const refRe = /(?:^|[\s([,])@(?:"([^"\n]+)"|([A-Za-z0-9._/~+-]+(?:\.[A-Za-z0-9._-]+)*))#(L?\d+)(?:-(L?\d+))?(?=$|[\s.,;:!?)}\]])/g;

  const seen = new Set<string>();
  const expandedRefs: ExpandedLineRangeRef[] = [];
  const blocks: string[] = [];

  let m: RegExpExecArray | null;
  while ((m = refRe.exec(scanText)) !== null && expandedRefs.length < maxRefs) {
    const rawPath = (m[1] || m[2] || "").trim();
    if (!rawPath || rawPath.includes("://")) continue;
    const startNum = Number.parseInt(m[3]!.replace(/^L/i, ""), 10);
    const endRaw = m[4] ? Number.parseInt(m[4]!.replace(/^L/i, ""), 10) : startNum;
    if (!Number.isFinite(startNum) || startNum < 1) continue;
    const start = Math.min(startNum, Math.max(1, endRaw));
    const requestedEnd = Math.max(startNum, endRaw);

    const resolvedPath = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
    if (!existsSync(resolvedPath)) continue;
    let st;
    try {
      st = statSync(resolvedPath);
      if (!st.isFile() || st.size > MAX_SOURCE_FILE_BYTES) continue;
    } catch {
      continue;
    }

    const dedupeKey = `${resolvedPath}:${start}-${requestedEnd}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    let rawContent: string;
    try {
      rawContent = readFileSync(resolvedPath, "utf8");
    } catch {
      continue;
    }
    if (rawContent.includes("\0")) continue;

    const allLines = rawContent.replace(/\r\n/g, "\n").split("\n");
    const clampedStart = Math.min(start, Math.max(1, allLines.length));
    const maxEnd = Math.min(allLines.length, clampedStart + maxLinesPerRef - 1);
    const clampedEnd = Math.min(requestedEnd, maxEnd);
    let truncated = requestedEnd > maxEnd;

    const numbered: string[] = [];
    let byteCount = 0;
    let actualEnd = clampedStart - 1;
    for (let ln = clampedStart; ln <= clampedEnd; ln++) {
      const formatted = `${ln}: ${allLines[ln - 1] ?? ""}`;
      const b = Buffer.byteLength(`${formatted}\n`, "utf8");
      if (byteCount + b > maxBytesPerRef && numbered.length > 0) {
        truncated = true;
        break;
      }
      numbered.push(formatted);
      byteCount += b;
      actualEnd = ln;
    }

    if (numbered.length === 0) continue;
    const displayPath = relative(cwd, resolvedPath) || rawPath;
    const token = m[0].trim();
    expandedRefs.push({
      token,
      path: displayPath,
      start: clampedStart,
      end: actualEnd,
      lines: numbered.length,
      truncated,
    });
    const truncAttr = truncated ? ' truncated="true"' : "";
    blocks.push(
      `<file_excerpt path="${displayPath.replace(/"/g, "&quot;")}" lines="${clampedStart}-${actualEnd}"${truncAttr}>\n${numbered.join("\n")}\n</file_excerpt>`,
    );
  }

  if (blocks.length === 0) {
    return { prompt, expandedRefs: [] };
  }
  return {
    prompt: `${prompt}\n\n${blocks.join("\n\n")}`,
    expandedRefs,
  };
}

/**
 * Builds the OmO-inspired Ultrawork discipline directive injected via `--append-system-prompt`.
 */
export function buildUltraworkDirective(cwd: string = process.cwd(), activePlanSlug?: string): string {
  const lines = [
    "[ULTRAWORK MODE ACTIVE]",
    "Execute end-to-end with high rigor and zero half-measures:",
    "1. Explore in parallel before editing: map exact files, symbols, callers, and invariants first.",
    "2. Track non-trivial steps with the todo tool and keep status accurate as you complete work.",
    "3. Implement root-cause fixes cleanly with no stubs, placeholders, or silent scope narrowing.",
    "4. Verify every change after your last edit with real commands/tests and report observed results.",
    "5. Do not stop partway; finish all requested work before yielding.",
  ];

  const boulder = readBoulderState(cwd);
  const slug = activePlanSlug || boulder?.activePlan;
  if (boulder && boulder.status !== "completed" && boulder.status !== "stopped") {
    lines.push(
      `\nActive Boulder Plan: ${boulder.activePlan} (${boulder.completedCount}/${boulder.totalCount} done, file: ${boulder.planPath}).`,
    );
  }
  if (slug) {
    const digest = readNotepadDigest(cwd, slug, 2048);
    if (digest) {
      lines.push(`\nAccumulated Plan Notepads (.omp-zsh/notepads/${slug}/):\n${digest}`);
    }
  }
  return lines.join("\n");
}

/**
 * Deterministic <1ms IntentGate analyzer (OmO `keyword-detector` + `think-mode`
 * + OpenCode `@path#start-end` reference expansion).
 */
export function evaluateIntentGate(
  prompt: string,
  opts: {
    cwd?: string;
    intentGateEnabled?: boolean;
    policy?: KeywordPolicy;
    allowPlugin?: boolean;
    confirmedPlugin?: boolean;
    settings?: KeywordSettings | null;
    explicitUltrawork?: boolean;
    hasExplicitEffort?: boolean;
    expandRefs?: boolean;
  } = {},
): IntentGateResult {
  const cwd = opts.cwd || process.cwd();
  const matchedKeywords: string[] = [];
  const { ultrawork, effortBump, matches } = reviewKeywords(prompt, {
    policy: opts.policy ?? "native",
    pluginEnabled: opts.intentGateEnabled,
    explicitUltrawork: opts.explicitUltrawork,
    allowPlugin: opts.allowPlugin,
    hasExplicitEffort: opts.hasExplicitEffort,
    confirmedPlugin: opts.confirmedPlugin,
    settings: opts.settings,
  });
  if (ultrawork) matchedKeywords.push("ulw");
  if (matches.some(m => m.word === "think-hard" && m.status === "intentional")) matchedKeywords.push("think-hard");
  // An inert suggestion only. Plan names are never execution modifiers.
  const planHint = opts.allowPlugin !== false && !!opts.intentGateEnabled && /^\s*(?:ulw-plan\b|plan:)/i.test(prompt);
  if (planHint) matchedKeywords.push("plan-hint");

  const expanded =
    opts.expandRefs === false
      ? { prompt, expandedRefs: [] }
      : expandLineRangeRefs(prompt, cwd);

  const appendSystemPrompt = ultrawork ? buildUltraworkDirective(cwd) : undefined;

  return {
    prompt: expanded.prompt,
    ultrawork,
    effortBump,
    planHint,
    matchedKeywords,
    expandedRefs: expanded.expandedRefs,
    appendSystemPrompt,
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const sub = argv[0] || "evaluate";
  if (sub === "evaluate") {
    let cwd = process.cwd();
    let enabled = false;
    let agentDir = getAgentDir();
    let policy: KeywordPolicy = "native";
    let confirmedPlugin = false;
    let allowPlugin = true;
    let ultrawork = false;
    let hasExplicitEffort = false;
    let promptFile = "";
    let outPromptFile = "";
    let outSysFile = "";
    let format = "json";
    const pos: string[] = [];
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === "--") {
        pos.push(...argv.slice(i + 1));
        break;
      } else if (a === "--cwd" && i + 1 < argv.length) {
        cwd = argv[++i]!;
      } else if (a === "--agent-dir" && i + 1 < argv.length) {
        agentDir = argv[++i]!;
      } else if (a === "--policy") {
        const value = argv[++i];
        if (value !== "smart" && value !== "explicit" && value !== "native") {
          process.stderr.write("--policy requires native, smart or explicit\n");
          process.exit(1);
        }
        policy = value;
      } else if (a === "--confirmed-plugin") {
        confirmedPlugin = true;
      } else if (a === "--no-plugin") {
        allowPlugin = false;
      } else if (a === "--enabled") {
        enabled = true;
      } else if (a === "--ultrawork") {
        ultrawork = true;
      } else if (a === "--has-effort") {
        hasExplicitEffort = true;
      } else if (a === "--prompt-file" && i + 1 < argv.length) {
        promptFile = argv[++i]!;
      } else if (a === "--out-prompt-file" && i + 1 < argv.length) {
        outPromptFile = argv[++i]!;
      } else if (a === "--out-sys-file" && i + 1 < argv.length) {
        outSysFile = argv[++i]!;
      } else if (a === "--format" && i + 1 < argv.length) {
        format = argv[++i]!;
      } else {
        pos.push(a);
      }
    }
    const rawPrompt = promptFile ? readFileSync(promptFile, "utf8") : pos.join(" ");
    const res = evaluateIntentGate(rawPrompt, {
      cwd,
      intentGateEnabled: enabled,
      policy,
      confirmedPlugin,
      allowPlugin,
      settings: allowPlugin && (enabled || ultrawork) && !hasExplicitEffort && /chillax|ultrathink/.test(rawPrompt)
        ? readKeywordSettings(agentDir, cwd) : undefined,
      explicitUltrawork: ultrawork,
      hasExplicitEffort,
      expandRefs: true,
    });
    if (outPromptFile) writeFileSync(outPromptFile, res.prompt, "utf8");
    if (outSysFile && res.appendSystemPrompt) writeFileSync(outSysFile, res.appendSystemPrompt, "utf8");
    if (format === "sh") {
      const sq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
      process.stdout.write(`_IG_ULTRAWORK=${res.ultrawork ? 1 : 0}\n`);
      process.stdout.write(`_IG_EFFORT=${sq(res.effortBump || "")}\n`);
      process.stdout.write(`_IG_REFS=${res.expandedRefs.length}\n`);
      process.stdout.write(`_IG_HAS_SYS=${res.appendSystemPrompt ? 1 : 0}\n`);
      process.stdout.write(`_IG_KEYWORDS=${sq(res.matchedKeywords.join(","))}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    }
  } else {
    process.stderr.write(
      "Usage: intent-gate.ts evaluate [--cwd DIR] [--agent-dir DIR] [--policy native|smart|explicit] [--enabled] [--ultrawork] [--confirmed-plugin] [--no-plugin] [--has-effort] [--prompt-file FILE] [--out-prompt-file FILE] [--out-sys-file FILE] [--format json|sh] [-- PROMPT]\n",
    );
    process.exit(1);
  }
}
