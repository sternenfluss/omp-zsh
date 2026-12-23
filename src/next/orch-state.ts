import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export type PlanStatus = "draft" | "saved" | "reviewed" | "approved" | "executing" | "completed" | "abandoned";
export type BoulderStatus = "idle" | "planning" | "executing" | "verifying" | "paused" | "completed" | "stopped";
export type NotepadKind = "learnings" | "decisions" | "issues" | "verification" | "problems";
export type LoopKind = "ralph" | "goal" | "ulw-execute" | "autoresearch";
export type LoopStatus = "running" | "verifying" | "paused" | "completed" | "stopped" | "max_iterations" | "failed";

export interface PlanCheckbox {
  /** 1-based checkbox ordinal within the plan file. */
  index: number;
  /** 1-based line number in the markdown file. */
  lineNumber: number;
  checked: boolean;
  title: string;
  rawLine: string;
}

export interface ParsedPlan {
  slug: string;
  path: string;
  topic: string;
  status: PlanStatus;
  checkboxes: PlanCheckbox[];
  doneCount: number;
  totalCount: number;
  frontmatter: Record<string, string>;
  body: string;
  raw: string;
}

export interface BoulderState {
  version: 1;
  activePlan: string;
  planPath: string;
  localPlan?: { path: string; revision: string };
  status: BoulderStatus;
  sessionIds: string[];
  worktreePath?: string;
  branch?: string;
  makePr?: boolean;
  ship?: boolean;
  completedCount: number;
  totalCount: number;
  currentTask?: string;
  startedAt: string;
  updatedAt: string;
}

export interface OrchLoopRecord {
  id: string;
  kind: LoopKind;
  objective: string;
  status: LoopStatus;
  iteration: number;
  maxIterations: number;
  completionPromise?: string;
  verifyGate: boolean;
  planSlug?: string;
  sessionId?: string;
  worktreePath?: string;
  startedAt: number;
  updatedAt: number;
  lastSummary?: string;
  lastVerdict?: string;
}

export interface LedgerEntry {
  ts: string;
  kind: "plan_review" | "plan_approved" | "checkbox_done" | "verify_gate" | "loop_iter" | "loop_end" | "stop" | "plan_saved";
  slug?: string;
  loopId?: string;
  taskIndex?: number;
  taskTitle?: string;
  verdict?: "APPROVE" | "REJECT" | "REVISE" | "PASS" | "FAIL" | "STOPPED";
  gitHead?: string;
  summary: string;
  details?: Record<string, unknown>;
}

export const NOTEPAD_KINDS: readonly NotepadKind[] = [
  "learnings",
  "decisions",
  "issues",
  "verification",
  "problems",
] as const;

const VALID_PLAN_STATUSES = new Set<PlanStatus>([
  "draft",
  "saved",
  "reviewed",
  "approved",
  "executing",
  "completed",
  "abandoned",
]);

/**
 * Resolves the workspace root for `.omp-zsh/` state: prefers the enclosing Git
 * repository root when inside a Git repo, otherwise falls back to `cwd`.
 */
export function resolveWorkspaceRoot(cwd: string = process.cwd()): string {
  let cur = resolve(cwd);
  while (true) {
    if (existsSync(join(cur, ".git")) || existsSync(join(cur, ".omp-zsh"))) {
      return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) return resolve(cwd);
    cur = parent;
  }
}

export function getOrchDir(cwd: string = process.cwd()): string {
  return join(resolveWorkspaceRoot(cwd), ".omp-zsh");
}

export function getPlansDir(cwd: string = process.cwd()): string {
  return join(getOrchDir(cwd), "plans");
}

export function getNotepadsDir(cwd: string = process.cwd()): string {
  return join(getOrchDir(cwd), "notepads");
}

export function getLoopsDir(cwd: string = process.cwd()): string {
  return join(getOrchDir(cwd), "loops");
}

export function getBoulderPath(cwd: string = process.cwd()): string {
  return join(getOrchDir(cwd), "boulder.json");
}

export function getLedgerPath(cwd: string = process.cwd()): string {
  return join(getOrchDir(cwd), "ledger.jsonl");
}

export function getStopFlagPath(cwd: string = process.cwd()): string {
  return join(getOrchDir(cwd), "stop.flag");
}

export function ensureOrchSubdir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeFileAtomic(filePath: string, content: string): void {
  ensureOrchSubdir(dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, filePath);
}

export function slugifyPlanName(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "");
  return cleaned || `plan-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`;
}

export function getPlanPath(cwd: string, slug: string): string {
  const safe = slugifyPlanName(slug);
  return join(getPlansDir(cwd), `${safe}.md`);
}

export function getGitShortHead(cwd: string): string | undefined {
  const res = spawnSync("git", ["-C", cwd, "rev-parse", "--short", "HEAD"], {
    encoding: "utf8",
    timeout: 2000,
  });
  if (res.status !== 0) return undefined;
  const sha = (res.stdout || "").trim();
  return sha || undefined;
}

function parseFrontmatter(raw: string): { frontmatter: Record<string, string>; body: string; bodyStartLine: number } {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { frontmatter: {}, body: normalized, bodyStartLine: 1 };
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { frontmatter: {}, body: normalized, bodyStartLine: 1 };
  }
  const fmBlock = normalized.slice(4, endIdx);
  const restAfterClose = normalized.slice(endIdx + 4);
  const body = restAfterClose.startsWith("\n") ? restAfterClose.slice(1) : restAfterClose;
  const frontmatter: Record<string, string> = {};
  for (const line of fmBlock.split("\n")) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    let val = m[2]!.trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    frontmatter[m[1]!] = val;
  }
  const fmLines = fmBlock.split("\n").length + 2;
  return { frontmatter, body, bodyStartLine: fmLines + 1 };
}

function serializeFrontmatter(fm: Record<string, string>): string {
  const lines = ["---"];
  for (const [k, v] of Object.entries(fm)) {
    if (v === undefined || v === "") continue;
    const needsQuote = /[:#\n"'`]/.test(v) || v.startsWith(" ") || v.endsWith(" ");
    const safe = needsQuote ? JSON.stringify(v) : v;
    lines.push(`${k}: ${safe}`);
  }
  lines.push("---", "");
  return lines.join("\n");
}

// A decision belongs to the exact checklist the user or reviewer saw. An
// external editor can bypass :plan edit, so check it again on every read.
const decisionStates = new Set(["approved", "reviewed", "executing", "completed"]);

function decisionRevision(status: string, body: string): string {
  return Bun.hash(`${status}\n${body}`).toString(16);
}

function serializePlan(fm: Record<string, string>, body: string): string {
  const clean = body.replace(/^\n+/, "").replace(/\r\n/g, "\n");
  const text = clean.endsWith("\n") ? clean : `${clean}\n`;
  if (decisionStates.has(fm.status!)) {
    fm.revision = decisionRevision(fm.status!, text);
  } else {
    delete fm.revision;
  }
  return serializeFrontmatter(fm) + text;
}

export function parsePlanMarkdown(raw: string, slug: string, filePath: string): ParsedPlan {
  const normalized = raw.replace(/\r\n/g, "\n");
  const { frontmatter, body } = parseFrontmatter(normalized);
  const lines = normalized.split("\n");
  const checkboxes: PlanCheckbox[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^- \[([ xX])\]\s+(.+?)\s*$/.exec(line);
    if (m) {
      checkboxes.push({
        index: checkboxes.length + 1,
        lineNumber: i + 1,
        checked: m[1]!.toLowerCase() === "x",
        title: m[2]!,
        rawLine: line,
      });
    }
  }

  let topic = frontmatter.topic || "";
  if (!topic) {
    const heading = /^#\s+(.+)$/m.exec(body);
    topic = heading ? heading[1]!.trim() : slug;
  }

  const rawStatus = (frontmatter.status || "draft").toLowerCase() as PlanStatus;
  let status: PlanStatus = VALID_PLAN_STATUSES.has(rawStatus) ? rawStatus : "draft";
  if (decisionStates.has(status) &&
      frontmatter.revision !== decisionRevision(status, body)) {
    status = "saved";
  }
  const doneCount = checkboxes.filter((c) => c.checked).length;

  return {
    slug,
    path: filePath,
    topic,
    status,
    checkboxes,
    doneCount,
    totalCount: checkboxes.length,
    frontmatter,
    body,
    raw: normalized,
  };
}

export function renderPlanMarkdown(opts: {
  slug: string;
  topic: string;
  status: PlanStatus;
  body: string;
  extraMeta?: Record<string, string>;
}): string {
  const now = new Date().toISOString();
  const { frontmatter: existing, body: strippedBody } = parseFrontmatter(opts.body);
  const fm: Record<string, string> = {
    ...existing,
    slug: slugifyPlanName(opts.slug),
    topic: opts.topic.trim() || opts.slug,
    status: opts.status,
    createdAt: existing.createdAt || now,
    updatedAt: now,
    ...(opts.extraMeta || {}),
  };
  return serializePlan(fm, strippedBody);
}

export function updatePlanStatus(raw: string, status: PlanStatus): string {
  const { frontmatter, body } = parseFrontmatter(raw);
  const fm: Record<string, string> = {
    ...frontmatter,
    status,
    updatedAt: new Date().toISOString(),
  };
  return serializePlan(fm, body);
}

export function markPlanCheckbox(
  raw: string,
  taskIndex: number,
  checked: boolean,
): { updated: string; changed: boolean; task?: PlanCheckbox } {
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  let inFence = false;
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^- \[([ xX])\](\s+.+)$/.exec(line);
    if (!m) continue;
    seen++;
    if (seen === taskIndex) {
      const wasChecked = m[1]!.toLowerCase() === "x";
      const nextMark = checked ? "x" : " ";
      const nextLine = `- [${nextMark}]${m[2]!}`;
      lines[i] = nextLine;
      return {
        updated: lines.join("\n"),
        changed: wasChecked !== checked,
        task: {
          index: seen,
          lineNumber: i + 1,
          checked,
          title: m[2]!.trim(),
          rawLine: nextLine,
        },
      };
    }
  }
  return { updated: normalized, changed: false };
}

/**
 * Ensures a saved plan contains column-zero `- [ ] N. <task>` checkboxes.
 * If checkboxes already exist, leaves it intact; otherwise converts top-level
 * numbered steps (`1. ...`) outside code fences into checkboxes.
 */
export function normalizeTasksToCheckboxes(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (/^- \[[ xX]\]\s+/m.test(normalized)) {
    return normalized;
  }
  const lines = normalized.split("\n");
  let inFence = false;
  let converted = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(\d+)\.\s+(.+)$/.exec(line);
    if (m) {
      lines[i] = `- [ ] ${m[1]}. ${m[2]}`;
      converted++;
    }
  }
  return converted > 0 ? lines.join("\n") : normalized;
}

export function readPlan(cwd: string, slug: string): ParsedPlan | null {
  const planPath = getPlanPath(cwd, slug);
  if (!existsSync(planPath)) return null;
  try {
    return parsePlanMarkdown(readFileSync(planPath, "utf8"), slugifyPlanName(slug), planPath);
  } catch {
    return null;
  }
}

export function savePlan(
  cwd: string,
  slug: string,
  topic: string,
  body: string,
  status: PlanStatus = "draft",
  extraMeta?: Record<string, string>,
): ParsedPlan {
  const safeSlug = slugifyPlanName(slug);
  const planPath = getPlanPath(cwd, safeSlug);
  const rendered = renderPlanMarkdown({ slug: safeSlug, topic, status, body, extraMeta });
  writeFileAtomic(planPath, rendered);
  return parsePlanMarkdown(rendered, safeSlug, planPath);
}

export function listPlans(cwd: string): ParsedPlan[] {
  const dir = getPlansDir(cwd);
  if (!existsSync(dir)) return [];
  const entries: Array<{ plan: ParsedPlan; mtime: number }> = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".md") || name.startsWith(".")) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      const slug = name.slice(0, -3);
      const raw = readFileSync(full, "utf8");
      entries.push({ plan: parsePlanMarkdown(raw, slug, full), mtime: st.mtimeMs });
    } catch {
      // skip unreadable plan file
    }
  }
  entries.sort((a, b) => b.mtime - a.mtime);
  return entries.map((e) => e.plan);
}

/**
 * OMP starts with local://PLAN.md but a proposal keeps its own <slug>-plan.md
 * filename. Without an explicit proposal, OMP scans plan files newest first.
 */
export function resolveSessionPlanPath(sessionFile?: string): string | null {
  if (!sessionFile || !/\.jsonl$/i.test(sessionFile)) return null;
  const dir = join(sessionFile.slice(0, -".jsonl".length), "local");
  const fallback = join(dir, "PLAN.md");
  if (!existsSync(dir)) return fallback;
  let latest = fallback;
  let newest = -1;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^(?:[a-z0-9_-]+-)?plan\.md$/i.test(entry.name)) continue;
    const path = join(dir, entry.name);
    const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (modified !== undefined && modified > newest) {
      latest = path;
      newest = modified;
    }
  }
  return latest;
}

function publishPlanBody(localPath: string, body: string): string {
  // OMP reads this as instructions. Keep status and review metadata in the workspace.
  if (!existsSync(localPath) || readFileSync(localPath, "utf8") !== body) writeFileAtomic(localPath, body);
  return localPath;
}

export function syncPlanWithLocalArtifact(
  plan: ParsedPlan | string,
  sessionFile?: string,
  direction: "to-local" | "from-local" = "to-local",
): string | null {
  const localPath = resolveSessionPlanPath(sessionFile);
  if (!localPath) return null;
  const path = typeof plan === "string" ? plan : plan.path;
  if (direction === "to-local") {
    if (typeof plan === "string" && !existsSync(path)) return null;
    const body = typeof plan === "string" ? parseFrontmatter(readFileSync(path, "utf8")).body : plan.body;
    return publishPlanBody(localPath, body);
  }
  if (!existsSync(localPath)) return null;
  const body = parseFrontmatter(readFileSync(localPath, "utf8")).body;
  if (!body.trim()) return null;
  const meta = existsSync(path) ? parseFrontmatter(readFileSync(path, "utf8")).frontmatter : {};
  writeFileAtomic(path, serializePlan({ ...meta, status: "saved", updatedAt: new Date().toISOString() }, normalizeTasksToCheckboxes(body)));
  return path;
}

export function readBoulderState(cwd: string = process.cwd()): BoulderState | null {
  const p = getBoulderPath(cwd);
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<BoulderState>;
    if (!raw || typeof raw !== "object" || typeof raw.activePlan !== "string") return null;
    return {
      version: 1,
      activePlan: raw.activePlan,
      planPath: typeof raw.planPath === "string" ? raw.planPath : getPlanPath(cwd, raw.activePlan),
      localPlan: raw.localPlan,
      status: (raw.status as BoulderStatus) || "idle",
      sessionIds: Array.isArray(raw.sessionIds) ? raw.sessionIds.filter((s): s is string => typeof s === "string") : [],
      worktreePath: typeof raw.worktreePath === "string" ? raw.worktreePath : undefined,
      branch: typeof raw.branch === "string" ? raw.branch : undefined,
      makePr: typeof raw.makePr === "boolean" ? raw.makePr : undefined,
      ship: typeof raw.ship === "boolean" ? raw.ship : undefined,
      completedCount: typeof raw.completedCount === "number" ? raw.completedCount : 0,
      totalCount: typeof raw.totalCount === "number" ? raw.totalCount : 0,
      currentTask: typeof raw.currentTask === "string" ? raw.currentTask : undefined,
      startedAt: typeof raw.startedAt === "string" ? raw.startedAt : new Date().toISOString(),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function writeBoulderState(cwd: string, state: BoulderState): BoulderState {
  const next: BoulderState = {
    ...state,
    version: 1,
    updatedAt: new Date().toISOString(),
  };
  writeFileAtomic(getBoulderPath(cwd), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function clearBoulderState(cwd: string): boolean {
  const p = getBoulderPath(cwd);
  if (!existsSync(p)) return false;
  rmSync(p, { force: true });
  return true;
}

/** A native edit must never be replaced by execution of a stale managed copy. */
export function localPlanChanged(plan: ParsedPlan, sessionFile?: string): boolean {
  if (!sessionFile) return false;
  const state = readBoulderState(dirname(plan.path));
  if (state?.activePlan !== plan.slug || !state.localPlan) return false;
  const path = resolveSessionPlanPath(sessionFile);
  if (!path || dirname(state.localPlan.path) !== dirname(path) || !existsSync(path)) return false;
  if (path !== state.localPlan.path) return true;
  const native = readFileSync(path, "utf8");
  return native !== plan.body && state.localPlan.revision !== Bun.hash(native).toString(16);
}

export function planExecutionError(plan: ParsedPlan, sessionFile?: string): string | undefined {
  if (localPlanChanged(plan, sessionFile)) return "Native plan changed. Import it with :plan save before executing.";
  if (!plan.totalCount) return `Plan '${plan.slug}' has no checklist tasks.`;
  if (!decisionStates.has(plan.status)) {
    return `Plan '${plan.slug}' is ${plan.status}. Run :plan review ${plan.slug} or :plan approve ${plan.slug} before execution.`;
  }
}

export function refreshBoulderFromPlan(
  cwd: string,
  plan: ParsedPlan,
  patch: Partial<BoulderState> = {},
  sessionFile?: string,
  importing = false,
): BoulderState {
  const existing = readBoulderState(cwd);
  let localPlan = existing?.activePlan === plan.slug ? existing.localPlan : undefined;
  let localPath = resolveSessionPlanPath(sessionFile);
  if (localPath) {
    // Import binds a managed slug to the proposal the user selected. Starting
    // another checklist must not repurpose a previous proposal's permanent URL.
    if (!importing && existsSync(localPath) && localPlan?.path !== localPath) {
      localPath = join(dirname(localPath), `${slugifyPlanName(plan.slug)}-plan.md`);
    }
    publishPlanBody(localPath, plan.body);
    localPlan = { path: localPath, revision: Bun.hash(plan.body).toString(16) };
  }
  const nextUnchecked = plan.checkboxes.find((c) => !c.checked);
  const sessionIds = new Set<string>(existing?.activePlan === plan.slug ? existing.sessionIds : []);
  for (const sid of patch.sessionIds || []) {
    if (sid) sessionIds.add(sid);
  }
  const derivedStatus: BoulderStatus =
    patch.status ||
    (plan.totalCount > 0 && plan.doneCount >= plan.totalCount
      ? "completed"
      : existing?.activePlan === plan.slug
        ? existing.status
        : plan.status === "approved"
          ? "idle"
          : "planning");

  const next: BoulderState = {
    version: 1,
    activePlan: plan.slug,
    planPath: plan.path,
    localPlan,
    status: derivedStatus,
    sessionIds: [...sessionIds],
    worktreePath: patch.worktreePath ?? (existing?.activePlan === plan.slug ? existing.worktreePath : undefined),
    branch: patch.branch ?? (existing?.activePlan === plan.slug ? existing.branch : undefined),
    makePr: patch.makePr ?? (existing?.activePlan === plan.slug ? existing.makePr : undefined),
    ship: patch.ship ?? (existing?.activePlan === plan.slug ? existing.ship : undefined),
    completedCount: plan.doneCount,
    totalCount: plan.totalCount,
    currentTask: patch.currentTask !== undefined ? patch.currentTask : nextUnchecked?.title,
    startedAt: existing?.activePlan === plan.slug ? existing.startedAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  return writeBoulderState(cwd, next);
}

export function getNotepadFilePath(cwd: string, slug: string, kind: NotepadKind): string {
  return join(getNotepadsDir(cwd), slugifyPlanName(slug), `${kind}.md`);
}

export function appendNotepadEntry(
  cwd: string,
  slug: string,
  kind: NotepadKind,
  entry: string,
  meta?: { taskIndex?: number; source?: string },
): string {
  const text = entry.trim();
  const filePath = getNotepadFilePath(cwd, slug, kind);
  if (!text) return filePath;
  ensureOrchSubdir(dirname(filePath));
  const ts = new Date().toISOString().slice(0, 19).replace("T", " ");
  const tagParts = [ts];
  if (meta?.taskIndex) tagParts.push(`task #${meta.taskIndex}`);
  if (meta?.source) tagParts.push(meta.source);
  const block = `\n## [${tagParts.join(" · ")}]\n${text}\n`;
  if (!existsSync(filePath)) {
    writeFileSync(filePath, `# ${slugifyPlanName(slug)} — ${kind}\n${block}`, "utf8");
  } else {
    appendFileSync(filePath, block, "utf8");
  }
  return filePath;
}

export function readNotepadDigest(cwd: string, slug: string, maxBytes = 6144): string {
  const dir = join(getNotepadsDir(cwd), slugifyPlanName(slug));
  if (!existsSync(dir)) return "";
  const sections: string[] = [];
  for (const kind of NOTEPAD_KINDS) {
    const p = join(dir, `${kind}.md`);
    if (!existsSync(p)) continue;
    try {
      const content = readFileSync(p, "utf8").trim();
      if (!content) continue;
      const cap = Math.floor(maxBytes / 3);
      const clipped = content.length > cap ? `...\n${content.slice(-cap)}` : content;
      sections.push(`### ${kind}\n${clipped}`);
    } catch {
      // skip unreadable notepad
    }
  }
  if (sections.length === 0) return "";
  const joined = sections.join("\n\n");
  return joined.length > maxBytes ? `${joined.slice(0, maxBytes)}\n...[notepad truncated]` : joined;
}

export function extractAndRecordNotepadBlocks(
  cwd: string,
  slug: string,
  assistantText: string,
  taskIndex?: number,
): number {
  const mapping: Array<{ tag: string; kind: NotepadKind }> = [
    { tag: "learning", kind: "learnings" },
    { tag: "decision", kind: "decisions" },
    { tag: "issue", kind: "issues" },
    { tag: "problem", kind: "problems" },
  ];
  let recorded = 0;
  for (const { tag, kind } of mapping) {
    const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "gi");
    let m: RegExpExecArray | null;
    while ((m = re.exec(assistantText)) !== null) {
      const body = (m[1] || "").trim();
      if (!body) continue;
      appendNotepadEntry(cwd, slug, kind, body, { taskIndex, source: "worker" });
      recorded++;
    }
  }
  return recorded;
}

export function generateLoopId(kind: LoopKind): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 6);
  return `${kind}-${ts}-${rand}`;
}

export function getLoopRecordPath(cwd: string, id: string): string {
  const safe = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(getLoopsDir(cwd), `${safe}.json`);
}

export function writeLoopRecord(cwd: string, record: OrchLoopRecord): OrchLoopRecord {
  const next: OrchLoopRecord = { ...record, updatedAt: Date.now() };
  writeFileAtomic(getLoopRecordPath(cwd, record.id), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function readLoopRecord(cwd: string, id: string): OrchLoopRecord | null {
  const p = getLoopRecordPath(cwd, id);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as OrchLoopRecord;
  } catch {
    return null;
  }
}

export function listLoopRecords(cwd: string): OrchLoopRecord[] {
  const dir = getLoopsDir(cwd);
  if (!existsSync(dir)) return [];
  const out: OrchLoopRecord[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const rec = JSON.parse(readFileSync(join(dir, name), "utf8")) as OrchLoopRecord;
      if (rec && typeof rec.id === "string") out.push(rec);
    } catch {
      // ignore corrupted record
    }
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return out;
}

export function getActiveLoopRecord(cwd: string): OrchLoopRecord | null {
  return listLoopRecords(cwd).find((r) => r.status === "running" || r.status === "verifying") || null;
}

export function appendLedgerEntry(
  cwd: string,
  entry: Omit<LedgerEntry, "ts" | "gitHead"> & { ts?: string; gitHead?: string },
): LedgerEntry {
  const full: LedgerEntry = {
    ...entry,
    ts: entry.ts || new Date().toISOString(),
    gitHead: entry.gitHead ?? getGitShortHead(cwd),
  };
  const ledgerPath = getLedgerPath(cwd);
  ensureOrchSubdir(dirname(ledgerPath));
  appendFileSync(ledgerPath, `${JSON.stringify(full)}\n`, "utf8");
  return full;
}

export function readLedgerEntries(cwd: string, limit = 50): LedgerEntry[] {
  const ledgerPath = getLedgerPath(cwd);
  if (!existsSync(ledgerPath)) return [];
  try {
    const lines = readFileSync(ledgerPath, "utf8")
      .split("\n")
      .filter((l) => l.trim().startsWith("{"));
    const slice = limit > 0 ? lines.slice(-limit) : lines;
    const out: LedgerEntry[] = [];
    for (const line of slice) {
      try {
        out.push(JSON.parse(line) as LedgerEntry);
      } catch {
        // skip malformed line
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function writeStopFlag(cwd: string, reason = "user_requested"): void {
  writeFileAtomic(
    getStopFlagPath(cwd),
    `${JSON.stringify({ stoppedAt: new Date().toISOString(), reason })}\n`,
  );
}

export function clearStopFlag(cwd: string): void {
  const p = getStopFlagPath(cwd);
  if (existsSync(p)) rmSync(p, { force: true });
}

export function hasStopFlag(cwd: string): boolean {
  return existsSync(getStopFlagPath(cwd));
}

export interface StopOrchestrationResult {
  stoppedLoops: string[];
  stoppedBoulder?: string;
}

export function stopLoopById(cwd: string, id: string, reason = "stop_command"): OrchLoopRecord | null {
  const current = readLoopRecord(cwd, id);
  if (!current || !["running", "verifying", "paused"].includes(current.status)) return null;
  const stopped = writeLoopRecord(cwd, { ...current, status: "stopped", lastSummary: `Stopped (${reason})` });
  appendLedgerEntry(cwd, {
    kind: "loop_end", loopId: id,
    verdict: "STOPPED", summary: `Stopped loop ${id} (${reason})`,
  });
  return stopped;
}

export function stopBoulderPlan(cwd: string, slug: string): BoulderState | null {
  const current = readBoulderState(cwd);
  if (!current || current.activePlan !== slug || !["executing", "verifying", "planning", "paused"].includes(current.status)) return null;
  const stopped = writeBoulderState(cwd, { ...current, status: "stopped" });
  appendLedgerEntry(cwd, {
    kind: "stop", slug, verdict: "STOPPED", summary: `Stopped Boulder plan ${slug}`,
  });
  return stopped;
}

export function stopAllOrchestration(cwd: string, reason = "stop_command"): StopOrchestrationResult {
  const orchDir = getOrchDir(cwd);
  const stoppedLoops: string[] = [];
  let stoppedBoulder: string | undefined;

  if (existsSync(orchDir)) {
    writeStopFlag(cwd, reason);
  }

  for (const loop of listLoopRecords(cwd)) {
    if (loop.status === "running" || loop.status === "verifying") {
      writeLoopRecord(cwd, {
        ...loop,
        status: "stopped",
        lastSummary: `Stopped (${reason})`,
      });
      stoppedLoops.push(loop.id);
    }
  }

  const boulder = readBoulderState(cwd);
  if (boulder && (boulder.status === "executing" || boulder.status === "verifying" || boulder.status === "planning")) {
    writeBoulderState(cwd, { ...boulder, status: "stopped" });
    stoppedBoulder = boulder.activePlan;
  }

  if (stoppedLoops.length > 0 || stoppedBoulder) {
    appendLedgerEntry(cwd, {
      kind: "stop",
      slug: stoppedBoulder,
      verdict: "STOPPED",
      summary: `Stopped orchestration (${stoppedLoops.length} loop(s)${stoppedBoulder ? `, boulder=${stoppedBoulder}` : ""})`,
      details: { reason, stoppedLoops, stoppedBoulder },
    });
  }

  return { stoppedLoops, stoppedBoulder };
}
