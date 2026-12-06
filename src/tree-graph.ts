import { existsSync, readFileSync } from "node:fs";
import { formatFzfHeader, getFzfPaneWidth, getPreviewWidth } from "./fzf.ts";
import { StreamingMarkdownRenderer, wrapAnsiLine } from "./markdown.ts";
import {
  normalizeParentSessionId,
  readSessionHeader,
  truncateText,
  type ParentSessionKind,
  type SessionHeaderInfo,
} from "./session.ts";
const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const ITALIC = "\x1b[3m";
const UNDERLINE = "\x1b[4m";
const GRAY = "\x1b[38;5;245m";
const LIGHT_GRAY = "\x1b[38;5;250m";
const BRIGHT_WHITE = "\x1b[97m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const BRIGHT_BLUE = "\x1b[94m";
const BRIGHT_MAGENTA = "\x1b[95m";
const CYAN = "\x1b[36m";
const BRIGHT_CYAN = "\x1b[96m";

const LANE_COLORS = [CYAN, YELLOW, BRIGHT_MAGENTA, BRIGHT_BLUE, GREEN, BRIGHT_CYAN] as const;

export type TreeViewMode = "family-compact" | "family-expanded" | "current-full";

export type GraphEntryKind =
  | "user"
  | "assistant"
  | "bash"
  | "summary"
  | "compact"
  | "clear"
  | "other"
  | "tip"
  | "run";

export interface ParsedEntry {
  id: string;
  parentId: string | null;
  type: string;
  timestamp?: string;
  kind: Exclude<GraphEntryKind, "tip" | "run">;
  roleLabel: string;
  summary: string;
  fullText: string;
  visibleByDefault: boolean;
  isUserMessage: boolean;
}

export interface ParsedSessionTree {
  id: string;
  shortId: string;
  file: string;
  cwd: string;
  title: string;
  model: string | null;
  timestamp?: string;
  mtimeMs: number;
  parentSessionId?: string;
  parentSessionKind?: ParentSessionKind;
  entries: ParsedEntry[];
  leafId: string | null;
  labels: Record<string, string>;
}

export interface ForkEdgeMeta {
  fromSessionId: string;
  toSessionId: string;
  kind: ParentSessionKind;
  branchPointEntryId?: string;
  /** Set when the direct parent session was deleted and lineage was stitched to an earlier shared-prefix ancestor. */
  viaMissingParentId?: string;
}

export interface UnifiedNode {
  key: string;
  entryId: string;
  ownerSessionId: string;
  memberSessionIds: string[];
  parentKey: string | null;
  childKeys: string[];
  kind: Exclude<GraphEntryKind, "run">;
  roleLabel: string;
  summary: string;
  fullText: string;
  timestamp?: string;
  label?: string;
  isUserMessage: boolean;
  visibleByDefault: boolean;
  isSyntheticTip?: boolean;
  forkMeta?: ForkEdgeMeta;
  leafForSessionIds: string[];
}

export interface SessionMetaSummary {
  id: string;
  shortId: string;
  tagId: string;
  file: string;
  cwd: string;
  title: string;
  model: string | null;
  timestamp?: string;
  mtimeMs: number;
  parentSessionId?: string;
  parentSessionKind?: ParentSessionKind;
  effectiveLeafKey: string | null;
  colorIdx: number;
}

export interface UnifiedTreeModel {
  activeSessionId: string;
  activeHeadKey: string | null;
  activePathKeys: string[];
  rootKeys: string[];
  nodesByKey: Record<string, UnifiedNode>;
  sessionsById: Record<string, SessionMetaSummary>;
  sessionOrder: string[];
  showAll: boolean;
}

export interface GraphRow {
  key: string;
  kind: GraphEntryKind;
  entryId: string;
  sessionId: string;
  sessionShortId: string;
  sessionTagId: string;
  inCurrentSession: boolean;
  isActive: boolean;
  onActivePath: boolean;
  isBranchPoint: boolean;
  isSessionTip: boolean;
  isSyntheticTip: boolean;
  isSessionStart: boolean;
  roleLabel: string;
  summary: string;
  fullText: string;
  timestamp?: string;
  label?: string;
  isUserMessage: boolean;
  forkMeta?: ForkEdgeMeta;
  lane: number;
  colorIdx: number;
  graphPlain: string;
  graphAnsi: string;
  graphWidth: number;
  /** Populated for collapsed run rows (`kind === "run"`). */
  runNodeKeys?: string[];
  turnCount?: number;
  entryCount?: number;
  /** Populated on expanded rows that came from a collapsible run so Tab can collapse back. */
  sourceRunId?: string;
  /** Child node keys in the underlying unified DAG (for preview branch list). */
  childKeys: string[];
}

export interface TreePickerState {
  mode: TreeViewMode;
  expandedRuns: string[];
  model: UnifiedTreeModel;
  rows: GraphRow[];
}

export interface ConversationLogEntry {
  index: number;
  key: string;
  entryId: string;
  sessionId: string;
  kind: GraphEntryKind;
  roleLabel: string;
  summary: string;
  fullText: string;
  searchableText: string;
  timestamp?: string;
  label?: string;
  isUserMessage: boolean;
  isActive: boolean;
}

export interface ConversationLogPickerState {
  showAll: boolean;
  reverse: boolean;
  compactModel: UnifiedTreeModel;
  rawModel: UnifiedTreeModel;
  entries: ConversationLogEntry[];
}

function laneColor(colorIdx: number): string {
  return LANE_COLORS[((colorIdx % LANE_COLORS.length) + LANE_COLORS.length) % LANE_COLORS.length]!;
}

function extractContentText(content: unknown): { text: string; toolNames: string[] } {
  if (typeof content === "string") return { text: content.trim(), toolNames: [] };
  if (!Array.isArray(content)) return { text: "", toolNames: [] };
  const parts: string[] = [];
  const toolNames: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item.trim()) parts.push(item.trim());
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
        parts.push(rec.text.trim());
      } else if (
        (rec.type === "toolCall" || rec.type === "tool_use") &&
        typeof rec.name === "string" &&
        rec.name
      ) {
        toolNames.push(rec.name);
      }
    }
  }
  return { text: parts.join("\n").trim(), toolNames };
}

export function classifyRawEntry(
  entry: Record<string, unknown>,
  label?: string,
): {
  visibleByDefault: boolean;
  kind: Exclude<GraphEntryKind, "tip" | "run">;
  roleLabel: string;
  summary: string;
  fullText: string;
  isUserMessage: boolean;
} {
  const type = typeof entry.type === "string" ? entry.type : "";
  if (type === "message") {
    const msg =
      entry.message && typeof entry.message === "object"
        ? (entry.message as Record<string, unknown>)
        : {};
    const role = typeof msg.role === "string" ? msg.role : "";
    if (role === "user") {
      const { text } = extractContentText(msg.content);
      const body = text || "(empty user message)";
      return {
        visibleByDefault: true,
        kind: "user",
        roleLabel: "user",
        summary: truncateText(body.replace(/\s+/g, " "), 240),
        fullText: body,
        isUserMessage: true,
      };
    }
    if (role === "assistant") {
      const { text, toolNames } = extractContentText(msg.content);
      const body =
        text || (toolNames.length ? `[tools: ${toolNames.join(", ")}]` : "(assistant turn)");
      return {
        visibleByDefault: true,
        kind: "assistant",
        roleLabel: "asst",
        summary: truncateText(body.replace(/\s+/g, " "), 240),
        fullText: body,
        isUserMessage: false,
      };
    }
    if (role === "bashExecution") {
      const cmd = typeof msg.command === "string" ? msg.command.trim() : "";
      const out = typeof msg.output === "string" ? msg.output.trim() : "";
      const body = [cmd ? `$ ${cmd}` : "", out].filter(Boolean).join("\n") || "(bash execution)";
      return {
        visibleByDefault: true,
        kind: "bash",
        roleLabel: "bash",
        summary: truncateText((cmd ? `$ ${cmd}` : "(bash)").replace(/\s+/g, " "), 240),
        fullText: body,
        isUserMessage: false,
      };
    }
    const toolName = typeof msg.toolName === "string" ? msg.toolName : role || "message";
    const { text } = extractContentText(msg.content);
    return {
      visibleByDefault: Boolean(label),
      kind: "other",
      roleLabel: toolName,
      summary: truncateText((text || toolName).replace(/\s+/g, " "), 200),
      fullText: text || JSON.stringify(entry, null, 2),
      isUserMessage: false,
    };
  }
  if (type === "branch_summary") {
    const body =
      typeof entry.summary === "string" && entry.summary.trim()
        ? entry.summary.trim()
        : "(branch summary)";
    return {
      visibleByDefault: true,
      kind: "summary",
      roleLabel: "summary",
      summary: truncateText(body.replace(/\s+/g, " "), 240),
      fullText: body,
      isUserMessage: false,
    };
  }
  if (type === "compaction") {
    const body =
      typeof entry.summary === "string" && entry.summary.trim()
        ? entry.summary.trim()
        : "(compacted context)";
    return {
      visibleByDefault: true,
      kind: "compact",
      roleLabel: "compact",
      summary: truncateText(body.replace(/\s+/g, " "), 240),
      fullText: body,
      isUserMessage: false,
    };
  }
  if (type === "reset_boundary") {
    return {
      visibleByDefault: true,
      kind: "clear",
      roleLabel: "clear",
      summary: "Context cleared (/clear)",
      fullText: "Context reset boundary (/clear)",
      isUserMessage: false,
    };
  }
  const labelText =
    type === "custom" && typeof entry.customType === "string"
      ? entry.customType
      : type || "entry";
  return {
    visibleByDefault: Boolean(label),
    kind: "other",
    roleLabel: labelText,
    summary: truncateText(labelText, 52),
    fullText: JSON.stringify(entry, null, 2),
    isUserMessage: false,
  };
}

/**
 * Parses a persisted session JSONL file into a `ParsedSessionTree` (entries, labels, leafId,
 * parentSession linkage, title, and model).
 */
export function parseSessionFileTree(
  sessionFile: string,
  headerHint?: SessionHeaderInfo,
): ParsedSessionTree | null {
  if (!existsSync(sessionFile)) return null;
  let content: string;
  try {
    content = readFileSync(sessionFile, "utf8");
  } catch {
    return null;
  }

  const hdr = headerHint ?? readSessionHeader(sessionFile);
  let id = hdr?.id ?? "";
  let cwd = hdr?.cwd ?? "";
  let timestamp = hdr?.timestamp;
  let parentSessionId = hdr?.parentSessionId;
  let parentSessionKind = hdr?.parentSessionKind;
  const mtimeMs = hdr?.mtimeMs ?? 0;

  let title = "";
  let firstUserPrompt = "";
  let model: string | null = null;
  let thinkingLevel: string | null = null;
  let assistantModel: string | null = null;
  const labels: Record<string, string> = {};
  const rawEntries: Array<Record<string, unknown>> = [];
  let leafId: string | null = null;
  let lastSelfSelectedId: string | null = null;

  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const type = typeof obj.type === "string" ? obj.type : "";
    if (type === "session") {
      if (typeof obj.id === "string" && obj.id) id = obj.id;
      if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
      if (typeof obj.timestamp === "string" && obj.timestamp) timestamp = obj.timestamp;
      const parent = normalizeParentSessionId(obj.parentSession, obj.forkTrigger);
      if (parent) {
        parentSessionId = parent.id;
        parentSessionKind = parent.kind;
      }
      continue;
    }
    if (type === "title") {
      if (typeof obj.title === "string" && obj.title.trim()) title = obj.title.trim();
      continue;
    }
    if (type === "title_change") {
      if (typeof obj.title === "string" && obj.title.trim()) title = obj.title.trim();
    } else if (type === "label") {
      const targetId = typeof obj.targetId === "string" ? obj.targetId : "";
      if (targetId) {
        const lbl = typeof obj.label === "string" ? obj.label.trim() : "";
        if (lbl) labels[targetId] = lbl;
        else delete labels[targetId];
      }
    }
    if (type === "model_change" && typeof obj.model === "string" && obj.model) {
      model = obj.model;
    } else if (type === "thinking_level_change") {
      thinkingLevel =
        typeof obj.thinkingLevel === "string" && obj.thinkingLevel.length > 0
          ? obj.thinkingLevel
          : null;
    } else if (type === "message" && obj.message && typeof obj.message === "object") {
      const msg = obj.message as Record<string, unknown>;
      if (msg.role === "user" && !firstUserPrompt) {
        const { text } = extractContentText(msg.content);
        if (text) firstUserPrompt = text;
      } else if (msg.role === "assistant" && typeof msg.model === "string" && msg.model) {
        assistantModel =
          typeof msg.provider === "string" && msg.provider
            ? `${msg.provider}/${msg.model}`
            : msg.model;
      }
    }

    if (typeof obj.id === "string" && obj.id) {
      rawEntries.push(obj);
      if (Object.hasOwn(obj, "activeLeafId")) {
        const active = typeof obj.activeLeafId === "string" && obj.activeLeafId ? obj.activeLeafId : null;
        leafId = active;
        if (active === obj.id) lastSelfSelectedId = obj.id;
      } else {
        leafId = obj.id;
        lastSelfSelectedId = obj.id;
      }
    }
  }

  if (!id) return null;
  if (leafId !== null && !rawEntries.some((raw) => raw.id === leafId)) {
    leafId = lastSelfSelectedId;
  }

  const entries: ParsedEntry[] = [];
  const seenIds = new Set<string>();
  for (const raw of rawEntries) {
    const eid = String(raw.id);
    if (seenIds.has(eid)) continue;
    seenIds.add(eid);
    const info = classifyRawEntry(raw, labels[eid]);
    entries.push({
      id: eid,
      parentId: typeof raw.parentId === "string" && raw.parentId ? raw.parentId : null,
      type: typeof raw.type === "string" ? raw.type : "",
      timestamp: typeof raw.timestamp === "string" ? raw.timestamp : undefined,
      kind: info.kind,
      roleLabel: info.roleLabel,
      summary: info.summary,
      fullText: info.fullText,
      visibleByDefault: info.visibleByDefault,
      isUserMessage: info.isUserMessage,
    });
  }

  const baseModel = model || assistantModel;
  const resolvedModel =
    baseModel && thinkingLevel && !baseModel.includes(":")
      ? `${baseModel}:${thinkingLevel}`
      : baseModel;
  const cleanTitle = (title || firstUserPrompt || "(empty session)").replace(/\s+/g, " ").trim();

  return {
    id,
    shortId: id.slice(0, 8),
    file: sessionFile,
    cwd,
    title: cleanTitle,
    model: resolvedModel,
    timestamp,
    mtimeMs,
    ...(parentSessionId ? { parentSessionId, parentSessionKind } : {}),
    entries,
    leafId,
    labels,
  };
}

interface RawRpcTreeNode {
  entry: Record<string, unknown>;
  children: RawRpcTreeNode[];
  label?: string;
}

function parseRpcTreeNode(raw: unknown): RawRpcTreeNode | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const entry =
    rec.entry && typeof rec.entry === "object" ? (rec.entry as Record<string, unknown>) : null;
  if (!entry || typeof entry.id !== "string" || !entry.id) return null;
  const rawChildren = Array.isArray(rec.children) ? rec.children : [];
  const children: RawRpcTreeNode[] = [];
  for (const child of rawChildren) {
    const parsed = parseRpcTreeNode(child);
    if (parsed) children.push(parsed);
  }
  const label = typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : undefined;
  return { entry, children, label };
}

/**
 * Overlays authoritative RPC `get_tree` data (entries, labels, active `leafId`) onto a
 * `ParsedSessionTree` (or builds one from scratch if the JSONL hasn't been flushed yet).
 */
export function overlayRpcTree(
  base: ParsedSessionTree | null,
  activeSessionId: string,
  rpcTreeData: unknown,
  fallbackMeta?: { file?: string; cwd?: string },
): ParsedSessionTree {
  const rec = rpcTreeData && typeof rpcTreeData === "object"
    ? (rpcTreeData as Record<string, unknown>)
    : {};
  const rawRoots = Array.isArray(rec.tree) ? rec.tree : [];
  const roots: RawRpcTreeNode[] = [];
  for (const r of rawRoots) {
    const parsed = parseRpcTreeNode(r);
    if (parsed) roots.push(parsed);
  }
  const rpcLeafId = typeof rec.leafId === "string" && rec.leafId ? rec.leafId : null;

  const entries: ParsedEntry[] = [];
  const labels: Record<string, string> = {};
  const seen = new Set<string>();
  let firstUserPrompt = "";

  function walk(nodes: RawRpcTreeNode[], parentId: string | null): void {
    for (const node of nodes) {
      const eid = String(node.entry.id);
      if (node.label) labels[eid] = node.label;
      if (!seen.has(eid)) {
        seen.add(eid);
        const info = classifyRawEntry(node.entry, node.label);
        if (info.isUserMessage && !firstUserPrompt) {
          firstUserPrompt = info.fullText;
        }
        const entryParent =
          typeof node.entry.parentId === "string" && node.entry.parentId
            ? node.entry.parentId
            : parentId;
        entries.push({
          id: eid,
          parentId: entryParent,
          type: typeof node.entry.type === "string" ? node.entry.type : "",
          timestamp: typeof node.entry.timestamp === "string" ? node.entry.timestamp : undefined,
          kind: info.kind,
          roleLabel: info.roleLabel,
          summary: info.summary,
          fullText: info.fullText,
          visibleByDefault: info.visibleByDefault,
          isUserMessage: info.isUserMessage,
        });
      }
      walk(node.children, eid);
    }
  }
  walk(roots, null);

  const id = base?.id || activeSessionId;
  const title =
    base?.title && base.title !== "(empty session)"
      ? base.title
      : (firstUserPrompt || "(empty session)").replace(/\s+/g, " ").trim();

  return {
    id,
    shortId: id.slice(0, 8),
    file: base?.file ?? fallbackMeta?.file ?? "",
    cwd: base?.cwd ?? fallbackMeta?.cwd ?? "",
    title,
    model: base?.model ?? null,
    timestamp: base?.timestamp,
    mtimeMs: base?.mtimeMs ?? Date.now(),
    ...(base?.parentSessionId
      ? { parentSessionId: base.parentSessionId, parentSessionKind: base.parentSessionKind }
      : {}),
    entries: entries.length > 0 ? entries : (base?.entries ?? []),
    leafId: rpcLeafId ?? base?.leafId ?? null,
    labels: Object.keys(labels).length > 0 || entries.length > 0 ? labels : (base?.labels ?? {}),
  };
}

interface FilteredSessionView {
  session: ParsedSessionTree;
  visibleEntries: ParsedEntry[];
  visibleParentById: Map<string, string | null>;
  effectiveLeafId: string | null;
  activePathIds: Set<string>;
}

function buildFilteredSessionView(
  session: ParsedSessionTree,
  showAll: boolean,
): FilteredSessionView {
  const entryById = new Map<string, ParsedEntry>();
  const childrenByParent = new Map<string | null, ParsedEntry[]>();

  for (const e of session.entries) {
    entryById.set(e.id, e);
  }
  for (const e of session.entries) {
    const pid = e.parentId && entryById.has(e.parentId) ? e.parentId : null;
    const list = childrenByParent.get(pid) ?? [];
    list.push(e);
    childrenByParent.set(pid, list);
  }

  const isVisible = (e: ParsedEntry): boolean =>
    showAll || e.visibleByDefault || Boolean(session.labels[e.id]);

  // Walk in topological parent-before-child order, collapsing hidden nodes
  const visibleEntries: ParsedEntry[] = [];
  const visibleParentById = new Map<string, string | null>();
  const visited = new Set<string>();

  function dfs(parentId: string | null, nearestVisibleAncestor: string | null): void {
    const kids = childrenByParent.get(parentId) ?? [];
    for (const child of kids) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      if (isVisible(child)) {
        visibleEntries.push(child);
        visibleParentById.set(child.id, nearestVisibleAncestor);
        dfs(child.id, child.id);
      } else {
        dfs(child.id, nearestVisibleAncestor);
      }
    }
  }
  dfs(null, null);

  // Safety pass for any cyclic/orphan entries not reached from root
  for (const e of session.entries) {
    if (!visited.has(e.id) && isVisible(e)) {
      visited.add(e.id);
      visibleEntries.push(e);
      visibleParentById.set(e.id, null);
    }
  }

  // Resolve effective visible leaf & active path
  let effectiveLeafId: string | null = null;
  const activePathIds = new Set<string>();
  let cursor = session.leafId;
  const guard = new Set<string>();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    const entry = entryById.get(cursor);
    if (!entry) break;
    if (isVisible(entry)) {
      if (!effectiveLeafId) effectiveLeafId = entry.id;
      activePathIds.add(entry.id);
    }
    cursor = entry.parentId;
  }
  if (!effectiveLeafId && visibleEntries.length > 0) {
    effectiveLeafId = visibleEntries[visibleEntries.length - 1]!.id;
    let c: string | null = effectiveLeafId;
    const g2 = new Set<string>();
    while (c && !g2.has(c)) {
      g2.add(c);
      activePathIds.add(c);
      c = visibleParentById.get(c) ?? null;
    }
  }

  return {
    session,
    visibleEntries,
    visibleParentById,
    effectiveLeafId,
    activePathIds,
  };
}

function topologicalSortSessions(sessions: ParsedSessionTree[]): ParsedSessionTree[] {
  const byId = new Map<string, ParsedSessionTree>();
  for (const s of sessions) byId.set(s.id, s);

  const depthMemo = new Map<string, number>();
  function getDepth(id: string, stack = new Set<string>()): number {
    if (depthMemo.has(id)) return depthMemo.get(id)!;
    if (stack.has(id)) return 0;
    stack.add(id);
    const s = byId.get(id);
    const d =
      s?.parentSessionId && byId.has(s.parentSessionId)
        ? 1 + getDepth(s.parentSessionId, stack)
        : 0;
    depthMemo.set(id, d);
    return d;
  }

  return [...sessions].sort((a, b) => {
    const da = getDepth(a.id);
    const db = getDepth(b.id);
    if (da !== db) return da - db;
    // True roots (no parentSessionId) sort before orphaned children whose direct parent was deleted
    const aOrphan = a.parentSessionId && !byId.has(a.parentSessionId) ? 1 : 0;
    const bOrphan = b.parentSessionId && !byId.has(b.parentSessionId) ? 1 : 0;
    if (aOrphan !== bOrphan) return aOrphan - bOrphan;
    const ta = a.timestamp ? Date.parse(a.timestamp) : a.mtimeMs;
    const tb = b.timestamp ? Date.parse(b.timestamp) : b.mtimeMs;
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Merges a family of sessions (root, forks, rewinds, grandchildren) AND their in-session
 * `navigate_tree` branches into one unified canonical DAG.
 *
 * Shared prefix entries copied by `fork` or `branch` (`/rewind`) are deduplicated onto
 * the parent's canonical nodes so the exact divergence turn becomes a single branch point.
 */
export function buildUnifiedTreeModel(
  sessions: ParsedSessionTree[],
  activeSessionId: string,
  opts: { showAll?: boolean } = {},
): UnifiedTreeModel {
  const showAll = Boolean(opts.showAll);
  const ordered = topologicalSortSessions(sessions);

  const nodesByKey: Record<string, UnifiedNode> = {};
  const rootKeys: string[] = [];
  const sessionsById: Record<string, SessionMetaSummary> = {};
  const sessionOrder: string[] = [];
  const sessionEntryToNodeKey = new Map<string, Map<string, string>>();
  const sessionViews = new Map<string, FilteredSessionView>();

  for (let i = 0; i < ordered.length; i++) {
    const s = ordered[i]!;
    sessionOrder.push(s.id);
    sessionsById[s.id] = {
      id: s.id,
      shortId: s.shortId,
      tagId: s.shortId,
      file: s.file,
      cwd: s.cwd,
      title: s.title,
      model: s.model,
      timestamp: s.timestamp,
      mtimeMs: s.mtimeMs,
      ...(s.parentSessionId
        ? { parentSessionId: s.parentSessionId, parentSessionKind: s.parentSessionKind }
        : {}),
      effectiveLeafKey: null,
      colorIdx: i % LANE_COLORS.length,
    };
    sessionViews.set(s.id, buildFilteredSessionView(s, showAll));
  }

  for (const s of ordered) {
    const view = sessionViews.get(s.id)!;
    const curMap = new Map<string, string>();
    sessionEntryToNodeKey.set(s.id, curMap);

    let parentSessionId: string | undefined =
      s.parentSessionId && sessionEntryToNodeKey.has(s.parentSessionId)
        ? s.parentSessionId
        : undefined;
    let viaMissingParentId: string | undefined;

    // If direct parent was deleted (or absent), stitch to the already-loaded ancestor with
    // the longest shared entry-ID prefix (handles `aa -> (deleted bb) -> cc`).
    if (!parentSessionId && view.visibleEntries.length > 0) {
      let bestCandidateId: string | undefined;
      let bestSharedCount = 0;
      for (const [candId, candMap] of sessionEntryToNodeKey.entries()) {
        if (candId === s.id) continue;
        let shared = 0;
        for (const e of view.visibleEntries) {
          if (candMap.has(e.id)) shared++;
        }
        if (shared > bestSharedCount) {
          bestSharedCount = shared;
          bestCandidateId = candId;
        }
      }
      if (bestCandidateId && bestSharedCount > 0) {
        parentSessionId = bestCandidateId;
        if (s.parentSessionId && s.parentSessionId !== bestCandidateId) {
          viaMissingParentId = s.parentSessionId;
        }
      }
    }

    const parentEntryMap = parentSessionId ? sessionEntryToNodeKey.get(parentSessionId)! : null;

    let lastSharedKey: string | null = null;
    let lastSharedEntryId: string | undefined;
    let uniqueNodeCount = 0;

    for (const entry of view.visibleEntries) {
      const visParentId = view.visibleParentById.get(entry.id) ?? null;
      const parentIsSharedOrRoot =
        visParentId === null ||
        Boolean(
          parentEntryMap &&
            parentEntryMap.has(visParentId) &&
            curMap.get(visParentId) === parentEntryMap.get(visParentId),
        );

      if (parentEntryMap && parentEntryMap.has(entry.id) && parentIsSharedOrRoot) {
        const canonicalKey = parentEntryMap.get(entry.id)!;
        const existing = nodesByKey[canonicalKey]!;
        if (!existing.memberSessionIds.includes(s.id)) {
          existing.memberSessionIds.push(s.id);
        }
        const sessionLabel = s.labels[entry.id];
        if (sessionLabel && (!existing.label || s.id === activeSessionId)) {
          existing.label = sessionLabel;
        }
        curMap.set(entry.id, canonicalKey);
        lastSharedKey = canonicalKey;
        lastSharedEntryId = entry.id;
        continue;
      }

      // Unique node belonging to session `s`
      const key = `${s.id}:${entry.id}`;
      const parentKey = visParentId ? (curMap.get(visParentId) ?? null) : null;
      const parentNode = parentKey ? nodesByKey[parentKey] : undefined;
      const crossesSession =
        Boolean(parentSessionId) &&
        ((parentNode && parentNode.ownerSessionId !== s.id) || (parentKey === null && uniqueNodeCount === 0));

      const forkMeta: ForkEdgeMeta | undefined = crossesSession
        ? {
            fromSessionId: parentSessionId!,
            toSessionId: s.id,
            kind: s.parentSessionKind ?? "fork",
            ...(lastSharedEntryId ? { branchPointEntryId: lastSharedEntryId } : {}),
            ...(viaMissingParentId ? { viaMissingParentId } : {}),
          }
        : undefined;
      const node: UnifiedNode = {
        key,
        entryId: entry.id,
        ownerSessionId: s.id,
        memberSessionIds: [s.id],
        parentKey,
        childKeys: [],
        kind: entry.kind,
        roleLabel: entry.roleLabel,
        summary: entry.summary,
        fullText: entry.fullText,
        timestamp: entry.timestamp,
        label: s.labels[entry.id],
        isUserMessage: entry.isUserMessage,
        visibleByDefault: entry.visibleByDefault,
        ...(forkMeta ? { forkMeta } : {}),
        leafForSessionIds: [],
      };
      nodesByKey[key] = node;
      curMap.set(entry.id, key);
      uniqueNodeCount++;

      if (parentNode) {
        if (!parentNode.childKeys.includes(key)) parentNode.childKeys.push(key);
      } else if (!rootKeys.includes(key)) {
        rootKeys.push(key);
      }
    }

    // Freshly forked/rewound session with 0 unique visible turns: attach a synthetic tip node
    if (parentSessionId && uniqueNodeCount === 0) {
      const tipKey = `${s.id}:__tip__`;
      const attachParentKey = lastSharedKey;
      const attachParent = attachParentKey ? nodesByKey[attachParentKey] : undefined;
      const relLabel = s.parentSessionKind === "rewind" ? "rewind" : "fork";
      const summary = attachParentKey
        ? `(new ${relLabel}, no turns yet)`
        : `(empty ${relLabel} from start)`;
      const tipNode: UnifiedNode = {
        key: tipKey,
        entryId: lastSharedEntryId ?? "",
        ownerSessionId: s.id,
        memberSessionIds: [s.id],
        parentKey: attachParentKey,
        childKeys: [],
        kind: "tip",
        roleLabel: relLabel,
        summary,
        fullText: attachParentKey
          ? `Session ${s.shortId} (${s.title}) was created via ${relLabel} from ${parentSessionId.slice(0, 8)} at ${lastSharedEntryId?.slice(0, 8) ?? "start"} and has no new turns yet.`
          : `Session ${s.shortId} (${s.title}) was created via ${relLabel} from the start of ${parentSessionId.slice(0, 8)} and has no turns yet.`,
        timestamp: s.timestamp,
        isUserMessage: false,
        visibleByDefault: true,
        isSyntheticTip: true,
        forkMeta: {
          fromSessionId: parentSessionId,
          toSessionId: s.id,
          kind: s.parentSessionKind ?? "fork",
          ...(lastSharedEntryId ? { branchPointEntryId: lastSharedEntryId } : {}),
          ...(viaMissingParentId ? { viaMissingParentId } : {}),
        },
        leafForSessionIds: [s.id],
      };
      nodesByKey[tipKey] = tipNode;
      if (attachParent) {
        attachParent.childKeys.push(tipKey);
      } else {
        rootKeys.push(tipKey);
      }
      sessionsById[s.id]!.effectiveLeafKey = tipKey;
    } else if (view.effectiveLeafId) {
      const leafKey = curMap.get(view.effectiveLeafId) ?? null;
      if (leafKey && nodesByKey[leafKey]) {
        if (!nodesByKey[leafKey]!.leafForSessionIds.includes(s.id)) {
          nodesByKey[leafKey]!.leafForSessionIds.push(s.id);
        }
        sessionsById[s.id]!.effectiveLeafKey = leafKey;
      }
    }
  }

  // Compute active head & active ancestor path
  const activeSessionMeta = sessionsById[activeSessionId];
  const activeHeadKey = activeSessionMeta?.effectiveLeafKey ?? null;
  const activePathSet = new Set<string>();
  let cursor = activeHeadKey;
  const guard = new Set<string>();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    activePathSet.add(cursor);
    cursor = nodesByKey[cursor]?.parentKey ?? null;
  }

  // Order children at every branch point:
  // primary child (index 0) continues the parent's own session trunk;
  // secondary children (index 1..) are forks/rewinds/side-branches sorted chronologically.
  for (const node of Object.values(nodesByKey)) {
    if (node.childKeys.length <= 1) continue;
    node.childKeys.sort((ka, kb) => {
      const a = nodesByKey[ka]!;
      const b = nodesByKey[kb]!;
      const aSame = a.ownerSessionId === node.ownerSessionId ? 0 : 1;
      const bSame = b.ownerSessionId === node.ownerSessionId ? 0 : 1;
      if (aSame !== bSame) return aSame - bSame;
      // Within same-session branches, prefer the non-active branch as secondary so trunk stays steady,
      // or prefer earlier entry timestamp on trunk.
      const ta = a.timestamp ? Date.parse(a.timestamp) : Number.MAX_SAFE_INTEGER;
      const tb = b.timestamp ? Date.parse(b.timestamp) : Number.MAX_SAFE_INTEGER;
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      return ka.localeCompare(kb);
    });
  }

  return {
    activeSessionId,
    activeHeadKey,
    activePathKeys: [...activePathSet],
    rootKeys,
    nodesByKey,
    sessionsById,
    sessionOrder,
    showAll,
  };
}

interface DisplayTreeNode {
  key: string;
  kind: GraphEntryKind;
  entryId: string;
  sessionId: string;
  inCurrentSession: boolean;
  isActive: boolean;
  onActivePath: boolean;
  isSessionTip: boolean;
  isSyntheticTip: boolean;
  isSessionStart: boolean;
  roleLabel: string;
  summary: string;
  fullText: string;
  timestamp?: string;
  label?: string;
  isUserMessage: boolean;
  forkMeta?: ForkEdgeMeta;
  runNodeKeys?: string[];
  turnCount?: number;
  entryCount?: number;
  sourceRunId?: string;
  underlyingChildKeys: string[];
  children: DisplayTreeNode[];
}

/**
 * Renders a `UnifiedTreeModel` into flat `GraphRow[]` with crossing-free git-log rails,
 * color-coded vertical lanes, and optional collapsed linear runs.
 */
export function renderUnifiedTreeRows(
  model: UnifiedTreeModel,
  opts: { mode?: TreeViewMode; expandedRuns?: Set<string> | string[]; maxLanes?: number } = {},
): GraphRow[] {
  const mode: TreeViewMode = opts.mode ?? "family-compact";
  const maxLanes = Math.max(2, opts.maxLanes ?? 4);
  const expandedRuns =
    opts.expandedRuns instanceof Set
      ? opts.expandedRuns
      : new Set<string>(opts.expandedRuns ?? []);
  const activePathSet = new Set(model.activePathKeys);
  const currentOnly = mode === "current-full";
  const compact = mode === "family-compact";
  // Helper to get effective roots & children for the selected scope
  const inScope = (node: UnifiedNode): boolean =>
    !currentOnly || node.memberSessionIds.includes(model.activeSessionId);

  const scopedChildren = (key: string): UnifiedNode[] => {
    const node = model.nodesByKey[key];
    if (!node) return [];
    return node.childKeys
      .map((ck) => model.nodesByKey[ck]!)
      .filter((child) => Boolean(child) && inScope(child));
  };

  // Collect scoped roots
  const scopedRoots: UnifiedNode[] = [];
  if (!currentOnly) {
    for (const rk of model.rootKeys) {
      const n = model.nodesByKey[rk];
      if (n) scopedRoots.push(n);
    }
  } else {
    const visited = new Set<string>();
    function findRoots(keys: string[]): void {
      for (const k of keys) {
        if (visited.has(k)) continue;
        visited.add(k);
        const n = model.nodesByKey[k];
        if (!n) continue;
        if (inScope(n)) {
          scopedRoots.push(n);
        } else {
          findRoots(n.childKeys);
        }
      }
    }
    findRoots(model.rootKeys);
  }

  const isAnchor = (node: UnifiedNode, kids: UnifiedNode[]): boolean => {
    if (node.key === model.activeHeadKey) return true;
    if (node.leafForSessionIds.length > 0) return true;
    if (kids.length !== 1) return true;
    if (node.label) return true;
    if (
      node.kind === "summary" ||
      node.kind === "compact" ||
      node.kind === "clear" ||
      node.kind === "tip"
    ) {
      return true;
    }
    return false;
  };

  const makeLeafDisplayNode = (
    node: UnifiedNode,
    children: DisplayTreeNode[],
    sourceRunId?: string,
  ): DisplayTreeNode => {
    const ownerId = currentOnly ? model.activeSessionId : node.ownerSessionId;
    const isSessionStart =
      Boolean(node.forkMeta) ||
      node.parentKey === null ||
      (node.parentKey !== null &&
        model.nodesByKey[node.parentKey]?.ownerSessionId !== node.ownerSessionId);
    return {
      key: node.key,
      kind: node.kind,
      entryId: node.entryId,
      sessionId: ownerId,
      inCurrentSession: node.memberSessionIds.includes(model.activeSessionId),
      isActive: node.key === model.activeHeadKey,
      onActivePath: activePathSet.has(node.key),
      isSessionTip: node.leafForSessionIds.length > 0,
      isSyntheticTip: Boolean(node.isSyntheticTip),
      isSessionStart,
      roleLabel: node.roleLabel,
      summary: node.summary,
      fullText: node.fullText,
      timestamp: node.timestamp,
      label: node.label,
      isUserMessage: node.isUserMessage,
      forkMeta: node.forkMeta,
      sourceRunId,
      underlyingChildKeys: node.childKeys,
      children,
    };
  };

  function buildDisplaySubtree(node: UnifiedNode): DisplayTreeNode {
    const kids = scopedChildren(node.key);
    if (!compact || isAnchor(node, kids)) {
      return makeLeafDisplayNode(
        node,
        kids.map((c) => buildDisplaySubtree(c)),
      );
    }

    // Collect maximal non-anchor linear chain on the same session
    const chain: UnifiedNode[] = [node];
    let cur = node;
    let curKids = kids;
    while (curKids.length === 1) {
      const next = curKids[0]!;
      const nextKids = scopedChildren(next.key);
      if (next.ownerSessionId !== node.ownerSessionId) break;
      if (next.forkMeta) break;
      if (isAnchor(next, nextKids)) break;
      chain.push(next);
      cur = next;
      curKids = nextKids;
    }

    const tailChildren = curKids.map((c) => buildDisplaySubtree(c));
    if (chain.length < 2) {
      return makeLeafDisplayNode(node, tailChildren);
    }

    const runId = `run:${chain[0]!.key}..${chain[chain.length - 1]!.key}`;
    if (expandedRuns.has(runId)) {
      // Render expanded individual nodes tagged with `sourceRunId` so Tab collapses back
      let nextNodes = tailChildren;
      for (let i = chain.length - 1; i >= 0; i--) {
        nextNodes = [makeLeafDisplayNode(chain[i]!, nextNodes, runId)];
      }
      return nextNodes[0]!;
    }

    const userMsgs = chain.filter((n) => n.isUserMessage);
    const turnCount = userMsgs.length > 0 ? userMsgs.length : Math.ceil(chain.length / 2);
    const firstTitle = userMsgs[0]?.summary ?? chain[0]!.summary;
    const ownerId = node.ownerSessionId;
    const isSessionStart =
      Boolean(node.forkMeta) ||
      node.parentKey === null ||
      (node.parentKey !== null &&
        model.nodesByKey[node.parentKey]?.ownerSessionId !== node.ownerSessionId);

    return {
      key: runId,
      kind: "run",
      entryId: chain[0]!.entryId,
      sessionId: ownerId,
      inCurrentSession: chain.every((n) => n.memberSessionIds.includes(model.activeSessionId)),
      isActive: false,
      onActivePath: chain.some((n) => activePathSet.has(n.key)),
      isSessionTip: false,
      isSyntheticTip: false,
      isSessionStart,
      roleLabel: "run",
      summary: truncateText(firstTitle, 44),
      fullText: chain.map((n) => `[${n.roleLabel}] ${n.summary}`).join("\n"),
      timestamp: chain[0]!.timestamp,
      isUserMessage: false,
      forkMeta: node.forkMeta,
      runNodeKeys: chain.map((n) => n.key),
      turnCount,
      entryCount: chain.length,
      underlyingChildKeys: cur.childKeys,
      children: tailChildren,
    };
  }

  const displayRoots = scopedRoots.map((r) => buildDisplaySubtree(r));

  // Crossing-free git-graph lane layout with stable per-column colors:
  // - Primary child continues down the parent's lane `L` (same vertical rail & color).
  // - ALL secondary sibling forks off a branch point share lane `L + 1` sequentially:
  //   first sibling connects via `◆─╮`, each subsequent sibling ticks off lane `L` via `├─`.
  //   Fanout of 20 siblings therefore consumes only +1 lane instead of +20 lanes.
  // - If true nesting depth reaches `lane >= maxLanes`, outer rails `0..maxLanes-3` stay
  //   FIXED in place and color, column `maxLanes-2` shows `» ` (or `»─`), and column `maxLanes-1`
  //   draws the deep node — so no vertical rail ever shifts color across rows.
  const rows: GraphRow[] = [];
  const activeLaneColors: number[] = [];

  function chooseColorForChild(
    child: DisplayTreeNode,
    parentColorIdx: number,
    secondaryIndex: number,
  ): number {
    const sessColor = model.sessionsById[child.sessionId]?.colorIdx;
    if (sessColor !== undefined && child.forkMeta) {
      return sessColor === parentColorIdx ? (sessColor + 1) % LANE_COLORS.length : sessColor;
    }
    return (parentColorIdx + secondaryIndex + 1) % LANE_COLORS.length;
  }

  function layoutNode(
    node: DisplayTreeNode,
    lane: number,
    branchTickFromParent = false,
  ): void {
    const colorIdx = activeLaneColors[lane] ?? 0;
    const colAnsi = laneColor(colorIdx);
    const isBranchPoint = node.children.length > 1;

    // High-visibility solid/ASCII width-1 glyphs (avoids faint hollow ○/◦/◇ on non-HiDPI/WSL terminals).
    // On a branch-tick row (`├─`) that starts a collapsed run, turn cleanly downward with `╮`
    // (`├─╮`) instead of slamming `─` sideways into `┆`.
    let glyphPlain: string;
    let glyphAnsi: string;
    if (node.isActive && isBranchPoint) {
      glyphPlain = "◆";
      glyphAnsi = `${BOLD}${GREEN}◆${RESET}`;
    } else if (node.isActive) {
      glyphPlain = "●";
      glyphAnsi = `${BOLD}${GREEN}●${RESET}`;
    } else if (isBranchPoint) {
      glyphPlain = "◆";
      glyphAnsi = `${BOLD}${YELLOW}◆${RESET}`;
    } else if (node.kind === "run") {
      if (branchTickFromParent) {
        glyphPlain = "╮";
        glyphAnsi = `${colAnsi}╮${RESET}`;
      } else {
        glyphPlain = "┆";
        glyphAnsi = `${colAnsi}┆${RESET}`;
      }
    } else if (node.isSessionTip || node.isSessionStart || node.isUserMessage) {
      glyphPlain = "*";
      glyphAnsi = `${BOLD}${colAnsi}*${RESET}`;
    } else {
      glyphPlain = "•";
      glyphAnsi = `${colAnsi}•${RESET}`;
    }

    // Build prefix rails with exact per-column alignment and fixed per-column colors:
    // - Lanes 0..maxLanes occupy exact columns 0, 2, 4, ..., maxLanes*2 (so a branch off
    //   lane `maxLanes - 1` whose `─╮` lands at col `maxLanes*2` aligns directly above lane `maxLanes`).
    // - Only depths strictly beyond `maxLanes` (`lane > maxLanes`) fold into col `maxLanes*2`
    //   with `»` at col `maxLanes*2 - 1` (`│ │ │ │»*`), preserving ALL outer rails 0..maxLanes-1 intact.
    let graphPlain = "";
    let graphAnsi = "";
    if (lane <= maxLanes) {
      for (let k = 0; k < lane; k++) {
        const kColor = laneColor(activeLaneColors[k] ?? 0);
        if (branchTickFromParent && k === lane - 1) {
          graphPlain += "├─";
          graphAnsi += `${kColor}├${RESET}${colAnsi}─${RESET}`;
        } else {
          graphPlain += "│ ";
          graphAnsi += `${kColor}│${RESET} `;
        }
      }
    } else {
      // Keep ALL outer rails 0..maxLanes-1 pinned in exact columns 0, 2, ..., (maxLanes-1)*2
      for (let k = 0; k < maxLanes - 1; k++) {
        const kColor = laneColor(activeLaneColors[k] ?? 0);
        graphPlain += "│ ";
        graphAnsi += `${kColor}│${RESET} `;
      }
      const lastOuterColor = laneColor(activeLaneColors[maxLanes - 1] ?? 0);
      graphPlain += "│»";
      graphAnsi += `${lastOuterColor}│${RESET}${DIM}»${RESET}`;
    }
    graphPlain += glyphPlain;
    graphAnsi += glyphAnsi;

    // Secondary children share lane `lane + 1` sequentially, so branch points below the depth cap draw `─╮`.
    // At `lane >= maxLanes`, omit `─╮` so width never exceeds `maxLanes * 2 + 1` (deeper children fold via `│»`).
    const secondaries = node.children.slice(1);
    const secondaryColors: number[] = [];
    if (secondaries.length > 0) {
      for (let j = 0; j < secondaries.length; j++) {
        secondaryColors.push(chooseColorForChild(secondaries[j]!, colorIdx, j));
      }
      if (lane < maxLanes) {
        const firstColorAnsi = laneColor(secondaryColors[0]!);
        graphPlain += "─╮";
        graphAnsi += `${firstColorAnsi}─╮${RESET}`;
      }
    }
    const sessMeta = model.sessionsById[node.sessionId];
    rows.push({
      key: node.key,
      kind: node.kind,
      entryId: node.entryId,
      sessionId: node.sessionId,
      sessionShortId: sessMeta?.shortId ?? node.sessionId.slice(0, 8),
      sessionTagId: sessMeta?.tagId ?? node.sessionId.slice(0, 8),
      inCurrentSession: node.inCurrentSession,
      isActive: node.isActive,
      onActivePath: node.onActivePath,
      isBranchPoint,
      isSessionTip: node.isSessionTip,
      isSyntheticTip: node.isSyntheticTip,
      isSessionStart: node.isSessionStart,
      roleLabel: node.roleLabel,
      summary: node.summary,
      fullText: node.fullText,
      timestamp: node.timestamp,
      label: node.label,
      isUserMessage: node.isUserMessage,
      forkMeta: node.forkMeta,
      lane,
      colorIdx,
      graphPlain,
      graphAnsi,
      graphWidth: graphPlain.length,
      runNodeKeys: node.runNodeKeys,
      turnCount: node.turnCount,
      entryCount: node.entryCount,
      sourceRunId: node.sourceRunId,
      childKeys: node.underlyingChildKeys,
    });

    if (node.children.length === 0) return;
    if (node.children.length === 1) {
      layoutNode(node.children[0]!, lane, false);
      return;
    }

    // Walk each secondary sibling sequentially on lane `lane + 1`
    for (let j = 0; j < secondaries.length; j++) {
      activeLaneColors.push(secondaryColors[j]!);
      layoutNode(secondaries[j]!, lane + 1, j > 0);
      activeLaneColors.pop();
    }
    // Finally continue primary child down `lane`
    layoutNode(node.children[0]!, lane, false);
  }

  for (const root of displayRoots) {
    const rootColor = model.sessionsById[root.sessionId]?.colorIdx ?? 0;
    activeLaneColors.push(rootColor);
    layoutNode(root, 0, false);
    activeLaneColors.pop();
  }

  return rows;
}

export function getTreeViewModeLabel(
  mode: TreeViewMode,
  sessionCount: number,
  showAll = false,
): string {
  const base =
    sessionCount <= 1
      ? mode === "family-compact"
        ? "Compact"
        : "Full"
      : mode === "family-compact"
        ? "Family · Compact"
        : mode === "family-expanded"
          ? "Family · Expanded"
          : "Session · Full";
  return showAll ? `${base} +raw` : base;
}

export function nextTreeViewMode(mode: TreeViewMode, sessionCount: number): TreeViewMode {
  if (sessionCount <= 1) {
    return mode === "family-compact" ? "current-full" : "family-compact";
  }
  switch (mode) {
    case "family-compact":
      return "family-expanded";
    case "family-expanded":
      return "current-full";
    case "current-full":
      return "family-compact";
  }
}

export function formatTreePrompt(
  mode: TreeViewMode,
  sessionCount: number,
  showAll = false,
): string {
  return `tree [${getTreeViewModeLabel(mode, sessionCount, showAll)}]> `;
}

export function formatTreeHeader(
  sessionCount: number,
  opts: { showAll?: boolean; maxWidth?: number; useColor?: boolean } = {},
): string {
  const useColor = opts.useColor ?? true;
  const statusParts: string[] = [
    useColor ? `${BOLD}${GREEN}●${RESET} HEAD` : "● HEAD",
  ];
  if (sessionCount > 1) {
    statusParts.push(`${sessionCount} sessions`);
  }
  if (opts.showAll) {
    statusParts.push(useColor ? `${YELLOW}+raw tools/meta${RESET}` : "+raw tools/meta");
  }
  const statusLine = statusParts.join(useColor ? ` ${DIM}·${RESET} ` : " · ");
  return formatFzfHeader(
    statusLine,
    [
      ["Enter", "switch/attach"],
      ["Tab", "expand"],
      ["^G", "mode"],
      ["^F", "rewind"],
      ["^B", "sum"],
      ["^L", "label"],
      ["^O", "tui"],
      ["^T", "log"],
    ],
    {
      maxWidth: opts.maxWidth ?? getFzfPaneWidth(52),
      useColor,
    },
  );
}

export function formatGraphRow(
  row: GraphRow,
  maxGraphWidth: number,
  opts: { useColor?: boolean; multiSession?: boolean; prevSessionId?: string; maxRowWidth?: number } = {},
): string {
  const useColor = opts.useColor ?? true;
  const multiSession = opts.multiSession ?? false;
  const pad = " ".repeat(Math.max(1, maxGraphWidth - row.graphWidth + 1));
  const rail = `${useColor ? row.graphAnsi : row.graphPlain}${pad}`;
  const sessColor = laneColor(row.colorIdx);

  const parts: string[] = [];

  if (row.isActive) {
    parts.push(useColor ? `${BOLD}${GREEN}HEAD${RESET}` : "HEAD");
  }

  // Show compact 4-char session ID when multi-session and on session starts, forks, tips, or session transitions
  const showSessionTag =
    multiSession &&
    (row.isSessionStart ||
      Boolean(row.forkMeta) ||
      row.isSessionTip ||
      row.sessionId !== opts.prevSessionId);
  if (showSessionTag) {
    parts.push(useColor ? `${sessColor}${row.sessionTagId}${RESET}` : row.sessionTagId);
  }

  if (row.forkMeta) {
    const tag = row.forkMeta.viaMissingParentId
      ? `[${row.forkMeta.kind}*]`
      : `[${row.forkMeta.kind}]`;
    parts.push(useColor ? `${sessColor}${tag}${RESET}` : tag);
  }

  if (row.label) {
    parts.push(useColor ? `${BOLD}${UNDERLINE}#${row.label}${RESET}` : `#${row.label}`);
  }

  if (row.kind === "run") {
    const turns = row.turnCount ?? 1;
    const runBadge = `┆ ${turns} ${turns === 1 ? "turn" : "turns"}`;
    parts.push(useColor ? `${GRAY}${runBadge}${RESET}` : runBadge);
    parts.push(useColor ? `${GRAY}${row.summary}${RESET}` : row.summary);
    return `${rail}${parts.join(" ")}`;
  }

  if (row.isSyntheticTip) {
    parts.push(useColor ? `${GRAY}${row.summary}${RESET}` : row.summary);
    return `${rail}${parts.join(" ")}`;
  }

  // Monochrome typographic hierarchy (zero chromatic collision with branch/lane colors):
  // - [user]: entire text (tag + prompt summary) bold
  // - [asst]: bright italic tag + regular summary (bold summary if active HEAD)
  // - [compact]/[summary]/[clear]/other: muted gray tag + muted gray summary
  const isMutedMeta =
    row.kind === "summary" || row.kind === "compact" || row.kind === "clear" || row.kind === "other";
  const roleTag = !useColor
    ? `[${row.roleLabel}]`
    : row.kind === "user"
      ? `${BOLD}[${row.roleLabel}]${RESET}`
      : row.kind === "assistant"
        ? `${ITALIC}${BRIGHT_WHITE}[${row.roleLabel}]${RESET}`
        : isMutedMeta
          ? `${DIM}${GRAY}[${row.roleLabel}]${RESET}`
          : `${LIGHT_GRAY}[${row.roleLabel}]${RESET}`;
  parts.push(roleTag);

  const rowBudget = opts.maxRowWidth ?? getFzfPaneWidth(52);
  const prefixPlainLen =
    row.graphWidth +
    pad.length +
    (row.isActive ? 5 : 0) +
    (showSessionTag ? row.sessionTagId.length + 1 : 0) +
    (row.forkMeta ? 8 : 0) +
    (row.label ? row.label.length + 2 : 0) +
    row.roleLabel.length +
    3;
  const summaryCap = Math.max(multiSession ? 44 : 52, rowBudget - prefixPlainLen);
  const summaryText = truncateText(row.summary, summaryCap);
  const renderedSummary = !useColor
    ? summaryText
    : row.kind === "user" || row.isActive
      ? `${BOLD}${summaryText}${RESET}`
      : isMutedMeta
        ? `${DIM}${GRAY}${summaryText}${RESET}`
        : summaryText;
  parts.push(renderedSummary);
  return `${rail}${parts.join(" ")}`;
}

function formatRelativeAge(ts: string): string {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return ts;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

export function formatGraphPreview(
  row: GraphRow,
  model: UnifiedTreeModel,
  useColor = true,
): string {
  const lines: string[] = [];
  const sess = model.sessionsById[row.sessionId];
  const multiSession = model.sessionOrder.length > 1;

  if (row.kind === "run") {
    const turns = row.turnCount ?? 1;
    const count = row.entryCount ?? (row.runNodeKeys?.length ?? 0);
    const head = `COLLAPSED RUN  ${turns} ${turns === 1 ? "turn" : "turns"} (${count} entries)${
      multiSession ? ` · session ${row.sessionShortId}` : ""
    }`;
    lines.push(useColor ? `${BOLD}${CYAN}${head}${RESET}` : head);
    const sub: string[] = [];
    if (sess?.parentSessionId) {
      const rel = sess.parentSessionKind === "rewind" ? "Rewound" : "Forked";
      sub.push(`${rel} from ${sess.parentSessionId.slice(0, 8)}`);
    } else if (multiSession) {
      sub.push("Root session");
    }
    if (row.timestamp) sub.push(formatRelativeAge(row.timestamp));
    sub.push("Enter or Tab to expand in-place");
    lines.push(useColor ? `${DIM}${sub.join("  ·  ")}${RESET}` : sub.join("  ·  "));
    lines.push("");

    const runNodes = (row.runNodeKeys ?? [])
      .map((k) => model.nodesByKey[k])
      .filter((n): n is UnifiedNode => Boolean(n));
    const maxShown = 18;
    for (let i = 0; i < Math.min(runNodes.length, maxShown); i++) {
      const n = runNodes[i]!;
      const rColor = n.kind === "user" ? CYAN : n.kind === "assistant" ? GREEN : YELLOW;
      const prefix = useColor
        ? `${rColor}[${n.roleLabel}]${RESET} ${DIM}${n.entryId.slice(0, 6)}${RESET}`
        : `[${n.roleLabel}] ${n.entryId.slice(0, 6)}`;
      lines.push(`${prefix}  ${truncateText(n.fullText.replace(/\s+/g, " "), Math.max(120, getPreviewWidth() * 2))}`);
    }
    if (runNodes.length > maxShown) {
      const more = `… +${runNodes.length - maxShown} more entries`;
      lines.push(useColor ? `${DIM}${more}${RESET}` : more);
    }
    return `${lines.join("\n")}\n`;
  }

  // Single entry or synthetic tip preview
  const idPart = row.entryId ? row.entryId.slice(0, 8) : row.sessionShortId;
  const title = `${row.roleLabel.toUpperCase()}  ${idPart}${
    multiSession ? ` · session ${row.sessionShortId}` : ""
  }`;
  lines.push(useColor ? `${BOLD}${CYAN}${title}${RESET}` : title);

  const meta: string[] = [];
  if (row.isActive) meta.push(useColor ? `${GREEN}● active HEAD${RESET}` : "active HEAD");
  else if (row.isSessionTip) meta.push("session tip");
  else if (row.onActivePath) meta.push("on active path");
  else meta.push("sibling branch");

  if (row.isBranchPoint) {
    meta.push(
      useColor
        ? `${YELLOW}◆ branch point (${row.childKeys.length})${RESET}`
        : `branch point (${row.childKeys.length})`,
    );
  }
  if (row.label) meta.push(useColor ? `${YELLOW}#${row.label}${RESET}` : `#${row.label}`);
  if (row.timestamp) meta.push(formatRelativeAge(row.timestamp));
  if (meta.length) {
    lines.push(useColor ? `${DIM}${meta.join("  ·  ")}${RESET}` : meta.join("  ·  "));
  }

  if (multiSession && sess) {
    const lineage: string[] = [];
    if (row.forkMeta?.viaMissingParentId) {
      const rel = sess.parentSessionKind === "rewind" ? "Rewound" : "Forked";
      const bp = row.forkMeta.branchPointEntryId
        ? ` @ ${row.forkMeta.branchPointEntryId.slice(0, 8)}`
        : "";
      lineage.push(
        `${rel} via deleted ${row.forkMeta.viaMissingParentId.slice(0, 8)} → ${row.forkMeta.fromSessionId.slice(0, 8)}${bp}`,
      );
    } else if (sess.parentSessionId) {
      const rel = sess.parentSessionKind === "rewind" ? "Rewound" : "Forked";
      const bp = row.forkMeta?.branchPointEntryId
        ? ` @ ${row.forkMeta.branchPointEntryId.slice(0, 8)}`
        : "";
      lineage.push(`${rel} from ${sess.parentSessionId.slice(0, 8)}${bp}`);
    } else {
      lineage.push("Root session");
    }
    if (sess.title) lineage.push(truncateText(sess.title, Math.max(48, Math.floor(getPreviewWidth() * 0.6))));
    if (sess.model) lineage.push(sess.model);
    lines.push(useColor ? `${DIM}${lineage.join("  ·  ")}${RESET}` : lineage.join("  ·  "));
  }

  lines.push("");
  if (useColor) {
    const md = new StreamingMarkdownRenderer({ isTTY: true, width: getPreviewWidth() });
    lines.push((md.push(row.fullText + "\n") + md.flush()).trimEnd());
  } else {
    lines.push(row.fullText);
  }

  if (row.childKeys.length > 1) {
    lines.push("");
    lines.push(useColor ? `${BOLD}Branches from here:${RESET}` : "Branches from here:");
    for (const ck of row.childKeys) {
      const child = model.nodesByKey[ck];
      if (!child) continue;
      const cSess = model.sessionsById[child.ownerSessionId];
      const badge = child.forkMeta
        ? `${cSess?.tagId ?? child.ownerSessionId.slice(0, 4)} [${child.forkMeta.kind}]`
        : `[${child.roleLabel}] ${child.entryId.slice(0, 6)}`;
      const line = `  → ${badge}  ${truncateText(child.summary, Math.max(52, getPreviewWidth() - 16))}`;
      lines.push(useColor ? `${DIM}${line}${RESET}` : line);
    }
  }

  lines.push("");
  const actionHint = !row.inCurrentSession
    ? row.isSessionTip || row.isSyntheticTip
      ? `Enter: attach session ${row.sessionShortId}`
      : `Enter: attach session ${row.sessionShortId} & switch to ${row.entryId.slice(0, 8)}`
    : row.isActive
      ? "Already at active HEAD"
      : `Enter: switch current session here (${row.entryId.slice(0, 8)})`;
  lines.push(useColor ? `${DIM}${actionHint}${RESET}` : actionHint);

  return `${lines.join("\n")}\n`;
}

export function formatGraphFzfLines(
  rows: GraphRow[],
  multiSession: boolean,
  useColor = true,
): string[] {
  const maxGraphWidth = rows.reduce((m, r) => Math.max(m, r.graphWidth), 2);
  let prevSessionId: string | undefined;
  return rows.map((row) => {
    const display = formatGraphRow(row, maxGraphWidth, {
      useColor,
      multiSession,
      prevSessionId,
    });
    prevSessionId = row.sessionId;
    return `${row.key}\t${display}`;
  });
}

export function buildConversationLog(
  model: UnifiedTreeModel,
  opts: { reverse?: boolean } = {},
): ConversationLogEntry[] {
  const chronologicalKeys = [...model.activePathKeys].reverse();
  const entries: ConversationLogEntry[] = [];
  for (const key of chronologicalKeys) {
    const node = model.nodesByKey[key];
    if (!node || node.isSyntheticTip || !node.entryId) continue;
    const searchable = `${node.roleLabel} ${node.label ?? ""} ${node.fullText}`
      .replace(/[\t\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    entries.push({
      index: entries.length + 1,
      key: node.key,
      entryId: node.entryId,
      sessionId: node.ownerSessionId,
      kind: node.kind,
      roleLabel: node.roleLabel,
      summary: node.summary,
      fullText: node.fullText,
      searchableText: searchable,
      timestamp: node.timestamp,
      label: node.label,
      isUserMessage: node.isUserMessage,
      isActive: key === model.activeHeadKey,
    });
  }
  return opts.reverse ? [...entries].reverse() : entries;
}

export function filterConversationLogEntries(
  entries: ConversationLogEntry[],
  query?: string,
): ConversationLogEntry[] {
  const tokens = (query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return entries;
  return entries.filter((entry) => {
    const hay = `#${entry.index} ${entry.entryId} ${entry.searchableText}`.toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
}

export function formatConversationLogPrompt(
  showAll = false,
  reverse = false,
  count?: number,
): string {
  const flags: string[] = [];
  if (reverse) flags.push("Newest");
  if (showAll) flags.push("+raw");
  if (typeof count === "number") flags.push(`${count}`);
  return flags.length > 0 ? `log [${flags.join(" · ")}]> ` : "log> ";
}

export function formatConversationLogHeader(
  count: number,
  opts: { showAll?: boolean; reverse?: boolean; maxWidth?: number; useColor?: boolean } = {},
): string {
  const useColor = opts.useColor ?? true;
  const statusParts: string[] = [`${count} ${count === 1 ? "entry" : "entries"}`];
  statusParts.push(opts.reverse ? "newest-first" : "chronological");
  if (opts.showAll) {
    statusParts.push(useColor ? `${YELLOW}+raw tools/meta${RESET}` : "+raw tools/meta");
  }
  const statusLine = statusParts.join(useColor ? ` ${DIM}·${RESET} ` : " · ");
  return formatFzfHeader(
    statusLine,
    [
      ["Enter", "print"],
      ["^Y", "copy"],
      ["^A", "raw"],
      ["^R", "order"],
      ["^N", "switch"],
      ["^T", "tree"],
      ["^O", "tui"],
    ],
    {
      maxWidth: opts.maxWidth ?? getFzfPaneWidth(52),
      useColor,
    },
  );
}

export function formatConversationLogRow(
  entry: ConversationLogEntry,
  useColor = true,
  maxRowWidth?: number,
): string {
  const idxStr = `#${entry.index}`.padEnd(4);
  const marker = entry.isActive ? (useColor ? `${GREEN}●${RESET}` : "*") : " ";
  const isMutedMeta =
    entry.kind === "summary" || entry.kind === "compact" || entry.kind === "clear" || entry.kind === "other";
  const roleTag = !useColor
    ? `[${entry.roleLabel}]`
    : entry.kind === "user"
      ? `${BOLD}${CYAN}[${entry.roleLabel}]${RESET}`
      : entry.kind === "assistant"
        ? `${ITALIC}${BRIGHT_WHITE}[${entry.roleLabel}]${RESET}`
        : isMutedMeta
          ? `${DIM}${GRAY}[${entry.roleLabel}]${RESET}`
          : `${LIGHT_GRAY}[${entry.roleLabel}]${RESET}`;
  const labelBadge = entry.label
    ? useColor
      ? ` ${YELLOW}#${entry.label}${RESET}`
      : ` #${entry.label}`
    : "";
  const age = entry.timestamp ? formatRelativeAge(entry.timestamp) : "";
  const agePart = age ? (useColor ? ` ${DIM}${age}${RESET}` : ` ${age}`) : "";

  const rowBudget = maxRowWidth ?? getFzfPaneWidth(52);
  const prefixPlainLen =
    idxStr.length +
    1 +
    2 +
    entry.roleLabel.length +
    2 +
    (entry.label ? entry.label.length + 2 : 0) +
    (age ? age.length + 1 : 0) +
    2;
  const summaryCap = Math.max(44, rowBudget - prefixPlainLen);
  const clipped = truncateText(entry.summary.replace(/\s+/g, " ").trim() || "(empty)", summaryCap);
  const renderedSummary = !useColor
    ? clipped
    : entry.kind === "user" || entry.isActive
      ? `${BOLD}${clipped}${RESET}`
      : isMutedMeta
        ? `${DIM}${GRAY}${clipped}${RESET}`
        : clipped;
  const idxPart = useColor ? `${DIM}${idxStr}${RESET}` : idxStr;
  return `${marker} ${idxPart}${roleTag}${labelBadge}${agePart}  ${renderedSummary}`;
}

export function formatConversationLogFzfLines(
  entries: ConversationLogEntry[],
  useColor = true,
  maxRowWidth?: number,
): string[] {
  return entries.map((entry) => {
    const display = formatConversationLogRow(entry, useColor, maxRowWidth);
    return `${entry.key}\t${display}`;
  });
}

export function formatConversationLogPreview(
  entry: ConversationLogEntry,
  useColor = true,
  width = getPreviewWidth(),
): string {
  const lines: string[] = [];
  const title = `#${entry.index}  ${entry.roleLabel.toUpperCase()}  ${entry.entryId.slice(0, 8)}`;
  lines.push(useColor ? `${BOLD}${CYAN}${title}${RESET}` : title);
  const meta: string[] = [];
  if (entry.isActive) meta.push(useColor ? `${GREEN}● active HEAD${RESET}` : "active HEAD");
  if (entry.label) meta.push(useColor ? `${YELLOW}#${entry.label}${RESET}` : `#${entry.label}`);
  if (entry.timestamp) meta.push(formatRelativeAge(entry.timestamp));
  if (meta.length) {
    lines.push(useColor ? `${DIM}${meta.join("  ·  ")}${RESET}` : meta.join("  ·  "));
  }
  lines.push(useColor ? `${DIM}${"─".repeat(Math.max(24, width))}${RESET}` : "-".repeat(Math.max(24, width)));
  if (useColor) {
    const md = new StreamingMarkdownRenderer({ isTTY: true, width });
    lines.push((md.push(entry.fullText + "\n") + md.flush()).trimEnd());
  } else {
    for (const rawLine of entry.fullText.split("\n")) {
      lines.push(...wrapAnsiLine(rawLine, width));
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatConversationLogPlain(
  entries: ConversationLogEntry[],
  useColor = true,
  width = getPreviewWidth(),
): string {
  if (entries.length === 0) {
    return useColor ? `${DIM}Conversation log is empty.${RESET}\n` : "Conversation log is empty.\n";
  }
  return entries.map((entry) => formatConversationLogPreview(entry, useColor, width)).join("\n");
}
