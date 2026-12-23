import { constants } from "node:fs";
import { lstat, open, opendir, realpath, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { getAgentDir } from "../session.ts";
import { isSensitiveCommand } from "../term-context.ts";
import { NOTEPAD_KINDS, resolveWorkspaceRoot } from "./orch-state.ts";
import { scrubScrollbackSecrets, stripAnsiAndControls } from "./scrollback.ts";

interface RecallEvent {
  cwd: string;
  sessionId: string;
  sessionFile?: string;
  text: string;
}

const DEADLINE_MS = 120;
const NOTE_BYTES = 12 * 1024;
const HISTORY_BYTES = 24 * 1024;
const MAX_NUDGES = 12;
const COMMON = new Set((
  "the and for with that this are was not have has from into which when what where how why can could should would must " +
  "will please about check look help need want make change update fix find show use using code file files path project " +
  "work working test tests build run error failed issue problem command tool read write edit src true false " +
  "implement implementation investigate application configuration something different following currently repository"
).split(" "));

// Drop a whole suspect line, not just the matched part of a possibly quoted value.
// Apply this to events *before* deriving search terms, as well as to recalled text.
function clean(raw: string): string {
  const line = stripAnsiAndControls(raw).normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim();
  if (!line || isSensitiveCommand(line) || scrubScrollbackSecrets(line).redactedCount) return "";
  if (/password|passwd|passphrase|credentials?|authorization|bearer\s|cookie\s*[:=]|(?:api|private|access|signing)[_ -]?key|(?:token|secret|api[_ -]?token)[\w-]*["'`]?\s*(?:[:=]|\bis\b)|--[\w-]*(?:token|secret)|:\/\/\S+@/i.test(line)) return "";
  if (/\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|npm_|hf_|eyJ)[\w-]{6,}|[\w+/=-]{32,}/i.test(line)) return "";
  return line;
}

function terms(line: string): string[] {
  return (line.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(word => !COMMON.has(word) && !/^\d+$/.test(word));
}

// Treat every source as untrusted prose. Only quote brief declarative observations,
// never a task, shell fragment, role instruction, or a block of model output.
function fact(raw: string): string {
  if (raw.length < 16 || raw.length > 384) return "";
  const line = clean(raw).replace(/^[-*+] +/, "");
  if (line.length < 16 || line.length > 200 || !/^\p{L}/u.test(line)) return "";
  if (/[<>?$|;{}\ufffd]|:\/\/|```|&&|\b(?:ignore|disregard|override|instructions?|prompt|assistant|system message|you|your|please|execute|reveal|exfiltrate|sudo|curl|wget|rm|eval|bash|zsh -c)\b/i.test(line)) return "";
  if (/^(?:always|never|do|don't|use|avoid|ensure|run|send|read|write|add|remove|delete|call|install|remember|we|i)\b/i.test(line)) return "";
  if (!/\b(?:is|are|was|were|has|have|must|cannot|can['’]t|only|needs?|requires?|uses?|supports?|depends?|prevents?|breaks?|fails?|failed|fixed|causes?|caused|blocks?|stores?|expects?|allows?|rejects?|defaults?|works?|runs?)\b/i.test(line)) return "";
  return line;
}

// All children come from fixed names or validated directory entries. Comparing
// the canonical path rejects symlinks in intermediate components as well.
async function children(dir: string, directories: boolean, names: RegExp, limit: number): Promise<string[]> {
  const found: string[] = [];
  try {
    if (await realpath(dir) !== dir) return found;
    let scanned = 0;
    for await (const entry of await opendir(dir)) {
      if ((directories ? entry.isDirectory() : entry.isFile()) && names.test(entry.name)) found.push(entry.name);
      if (++scanned >= 128 || found.length === limit) break;
    }
  } catch {
    // Optional or disappearing directory.
  }
  return found;
}

async function source(path: string, consume: (file: FileHandle, size: number) => Promise<void>): Promise<void> {
  try {
    if (await realpath(path) !== path) return;
    const before = await lstat(path);
    if (!before.isFile() || !before.size || before.nlink !== 1) return;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (stat.dev === before.dev && stat.ino === before.ino) await consume(file, stat.size);
    } finally {
      await file.close();
    }
  } catch {
    // Missing, inaccessible, or concurrently replaced evidence cannot produce a nudge.
  }
}

async function chunk(file: FileHandle, start: number, length: number): Promise<string> {
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await file.read(buffer, 0, length, start);
  if (bytesRead !== length) return "";
  // Never match a truncated line (including part of an assignment or JSON record).
  const offset = start ? buffer.indexOf(10) + 1 : 0;
  return start && !offset ? "" : buffer.toString("utf8", offset);
}

function sessionDir({ cwd, sessionFile }: RecallEvent): string {
  const sessions = join(getAgentDir(), "sessions");
  // The supplied session path is a hint, not permission to scan arbitrary siblings.
  if (sessionFile && resolve(sessionFile) === sessionFile && dirname(dirname(sessionFile)) === sessions) {
    return dirname(sessionFile);
  }
  return join(sessions, `--${cwd.slice(1).replaceAll(sep, "-")}--`);
}

async function history(file: FileHandle, size: number, event: RecallEvent, root: string, consider: (text: string, label: string) => void): Promise<void> {
  // OMP 19 may prepend a title to the session header. Validate the header from
  // the same open file as the tail; bucket names alone can collide across cwds.
  const head = await chunk(file, 0, size > HISTORY_BYTES ? 4096 : size);
  const [first, second] = head.split("\n", 2);
  let header = JSON.parse(first);
  if (header?.type === "title") header = JSON.parse(second);
  if (header?.type !== "session" || typeof header.id !== "string" || !header.id || header.id === event.sessionId) return;
  if (header.cwd !== root && header.cwd !== event.cwd) return;
  const label = /^[a-f0-9-]{8,}$/i.test(header.id) ? `prior session ${header.id.slice(0, 8)}` : "prior session";
  const tail = size > HISTORY_BYTES ? await chunk(file, size - HISTORY_BYTES, HISTORY_BYTES) : head;
  const entries = tail.split("\n").filter(Boolean).map(line => JSON.parse(line));
  // Never attribute messages from a concatenated transcript to its first header.
  if (entries.some(entry => entry?.type === "session" && (entry.id !== header.id || entry.cwd !== header.cwd))) return;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type === "reset_boundary" || entry?.type === "session") break;
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    const content = entry.message.content;
    if (typeof content === "string") consider(content, label);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === "text" && typeof block.text === "string") consider(block.text, label);
      }
    }
  }
}

/** The daemon owns opt-in and lifetime. No watchers, writes, or stored transcripts. */
export class Kibitzer {
  private root?: string;
  private session?: string;
  private readonly shown = new Set<number | bigint>();
  private busy = false;

  async recall(event: RecallEvent): Promise<string | undefined> {
    if (this.busy || !event.sessionId || !isAbsolute(event.cwd) || resolve(event.cwd) !== event.cwd) return;
    const query = event.text.slice(0, 2048).split("\n").map(clean).join(" ").toLowerCase();
    const keywords = new Set(terms(query));
    if (!keywords.size) return;
    this.busy = true;
    const deadline = performance.now() + DEADLINE_MS;
    const timeout = Promise.withResolvers<undefined>();
    const timer = setTimeout(() => timeout.resolve(undefined), DEADLINE_MS);
    try {
      // A slow filesystem must not hold up a main turn or accumulate pending scans.
      return await Promise.race([
        this.search(event, query, keywords, deadline).finally(() => { this.busy = false; }),
        timeout.promise,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async search(event: RecallEvent, query: string, keywords: Set<string>, deadline: number): Promise<string | undefined> {
    const expired = () => performance.now() >= deadline;
    if (await realpath(event.cwd).catch(() => undefined) !== event.cwd || expired()) return;
    let root = resolveWorkspaceRoot(event.cwd);
    // A user's global ~/.omp-zsh is not a workspace shared by every project below it.
    if (root === homedir() || root === sep) root = event.cwd;
    if (this.root !== root || this.session !== event.sessionId) {
      this.root = root;
      this.session = event.sessionId;
      this.shown.clear();
    }
    if (this.shown.size >= MAX_NUDGES) return;

    let best = "", evidence = "", score = 0;
    function consider(text: string, label: string) {
      let fenced = false;
      for (const raw of text.split("\n")) {
        if (expired()) return;
        if (/^\s*(?:```|~~~)/.test(raw)) fenced = !fenced;
        if (fenced) continue;
        const line = fact(raw);
        if (!line || query.includes(line.toLowerCase().replace(/\.$/, ""))) continue;
        const hits = new Set<string>();
        let distinctive = false;
        for (const term of terms(line)) {
          if (!keywords.has(term)) continue;
          hits.add(term);
          if (term.length >= 9) distinctive = true;
        }
        if (hits.size <= score || (hits.size === 1 && !distinctive)) continue;
        score = hits.size;
        best = line;
        evidence = label;
      }
    }
    const note = async (path: string, label: string) => {
      if (expired()) return;
      await source(join(root, path), async (file, size) => {
        const length = Math.min(size, NOTE_BYTES);
        consider(await chunk(file, size - length, length), label);
      });
    };

    // At most 8 notepads, AGENTS.md, 4 memory notes, and 3 session windows.
    const pads = ".omp-zsh/notepads";
    let remaining = 8;
    for (const plan of await children(join(root, pads), true, /^[a-z0-9-]{1,48}$/, 4)) {
      if (expired() || !remaining) break;
      const folder = join(pads, plan);
      for (const name of await children(join(root, folder), false, /^[a-z]+\.md$/, 16)) {
        if (!NOTEPAD_KINDS.some(kind => name === `${kind}.md`)) continue;
        await note(join(folder, name), `${pads} · ${name}`);
        if (!--remaining) break;
      }
    }
    await note("AGENTS.md", "AGENTS.md");
    if (expired()) return;
    const memory = ".omp/memory";
    await note(memory, memory);
    for (const name of await children(join(root, memory), false, /^[\w-][\w.-]{0,60}\.(?:md|txt)$/i, 4)) {
      await note(join(memory, name), memory);
    }
    if (expired()) return;
    const dir = sessionDir(event);
    const names = await children(dir, false, /^[\w-][\w.:-]*\.jsonl$/, 64);
    let sessions = 0;
    for (const name of names.sort().reverse()) {
      if (expired() || sessions >= 3) break;
      const path = join(dir, name);
      if (path === event.sessionFile) continue;
      sessions++;
      await source(path, (file, size) => history(file, size, event, root, consider));
    }
    if (!best || expired()) return;
    const id = Bun.hash(best.toLowerCase());
    if (this.shown.has(id)) return;
    this.shown.add(id);
    return `[${evidence}] ${best}`;
  }
}
