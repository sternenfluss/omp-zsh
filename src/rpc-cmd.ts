#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { StreamingMarkdownRenderer } from "./markdown.ts";
import { RpcFrameDecoder } from "./rpc-ui.ts";
import { findSessionFile, readSessionModel } from "./session.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2;38;5;245m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const RED = "\x1b[31m";

const COMPACT_MODES: Record<string, true> = {
  soft: true,
  remote: true,
  snapcompact: true,
  handoff: true,
};

const SHAKE_MODES: Record<string, true> = {
  elide: true,
  images: true,
  thinking: true,
};

function shQuote(val: string): string {
  return `'${val.replace(/'/g, "'\\''")}'`;
}

function writeVars(stateFile: string | undefined, vars: Record<string, string | undefined>): void {
  if (!stateFile) return;
  const lines: string[] = [];
  for (const [k, v] of Object.entries(vars)) {
    if (v !== undefined) lines.push(`${k}=${shQuote(v)}`);
  }
  writeFileSync(stateFile, lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
}

function formatNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function renderUsageBar(percent: number, width = 24): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  const bar = `${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}`;
  const color = clamped >= 85 ? RED : clamped >= 65 ? YELLOW : GREEN;
  return `${color}${bar}${RESET}`;
}

/**
 * Builds the RPC command payload for `:compact [soft|remote|snapcompact|handoff] [focus]`.
 * Mode-pinned invocations go through `prompt: "/compact ..."` so omp preserves the mode chain;
 * plain `:compact [focus]` uses the native `{ type: "compact" }` RPC command directly.
 */
export function buildCompactRpcCommand(args: string[]): Record<string, unknown> {
  const trimmed = args.map((a) => a.trim()).filter(Boolean);
  if (trimmed.length > 0 && COMPACT_MODES[trimmed[0].toLowerCase()]) {
    return { type: "prompt", message: `/compact ${trimmed.join(" ")}` };
  }
  const instructions = trimmed.join(" ");
  return instructions
    ? { type: "compact", customInstructions: instructions }
    : { type: "compact" };
}

/**
 * Builds the RPC command payload for `:shake [elide|images|thinking]`.
 */
export function buildShakeRpcCommand(args: string[]): { cmd?: Record<string, unknown>; error?: string } {
  const trimmed = args.map((a) => a.trim().toLowerCase()).filter(Boolean);
  if (trimmed.length > 1) {
    return { error: "Usage: :shake [elide|images|thinking]" };
  }
  if (trimmed.length === 1 && !SHAKE_MODES[trimmed[0]]) {
    return { error: `Unknown shake mode: ${trimmed[0]} (expected: elide, images, thinking)` };
  }
  const suffix = trimmed.length === 1 ? ` ${trimmed[0]}` : "";
  return { cmd: { type: "prompt", message: `/shake${suffix}` } };
}

/**
 * Formats `get_state` (+ optional `get_session_stats`) into a concise terminal
 * context-usage report for `:context`.
 */
export function formatContextReport(
  state: Record<string, unknown>,
  stats?: Record<string, unknown>,
): string {
  const lines: string[] = [];
  const sid = typeof state.sessionId === "string" ? state.sessionId : "";
  const sname = typeof state.sessionName === "string" ? state.sessionName : "";
  const modelObj = state.model as Record<string, unknown> | undefined;
  const modelStr =
    modelObj && typeof modelObj.id === "string"
      ? typeof modelObj.provider === "string" && modelObj.provider
        ? `${modelObj.provider}/${modelObj.id}`
        : modelObj.id
      : "<default>";
  const thinking =
    (typeof state.configuredThinkingLevel === "string" && state.configuredThinkingLevel) ||
    (typeof state.thinkingLevel === "string" && state.thinkingLevel) ||
    "";

  lines.push(`${BOLD}${CYAN}Context Usage${RESET}${sname ? ` ${DIM}— ${sname}${RESET}` : ""}`);

  const cu = state.contextUsage as Record<string, unknown> | undefined;
  if (cu && typeof cu.tokens === "number" && typeof cu.contextWindow === "number" && cu.contextWindow > 0) {
    const pct =
      typeof cu.percent === "number"
        ? cu.percent
        : (cu.tokens / cu.contextWindow) * 100;
    lines.push(
      `  window:   ${renderUsageBar(pct)} ${BOLD}${pct.toFixed(1)}%${RESET} (${formatNum(cu.tokens)} / ${formatNum(cu.contextWindow)} tokens)`,
    );
  } else {
    lines.push(`  window:   ${DIM}<unavailable — send a turn first>${RESET}`);
  }

  lines.push(`  model:    ${modelStr}${thinking ? `:${thinking}` : ""}`);
  if (sid) lines.push(`  session:  ${sid}`);
  if (typeof state.messageCount === "number") {
    lines.push(`  messages: ${state.messageCount}`);
  }

  if (stats) {
    const tokens = stats.tokens as Record<string, unknown> | undefined;
    const cost = typeof stats.cost === "number" ? stats.cost : undefined;
    if (tokens) {
      const parts: string[] = [];
      if (typeof tokens.input === "number") parts.push(`in ${formatNum(tokens.input)}`);
      if (typeof tokens.output === "number") parts.push(`out ${formatNum(tokens.output)}`);
      if (typeof tokens.cacheRead === "number" && tokens.cacheRead > 0) {
        parts.push(`cache-read ${formatNum(tokens.cacheRead)}`);
      }
      if (typeof tokens.cacheWrite === "number" && tokens.cacheWrite > 0) {
        parts.push(`cache-write ${formatNum(tokens.cacheWrite)}`);
      }
      if (parts.length > 0) lines.push(`  tokens:   ${parts.join(" · ")}`);
    }
    if (cost !== undefined) {
      lines.push(`  cost:     $${cost.toFixed(4)}`);
    }
  }

  return lines.join("\n") + "\n";
}

export function formatBtwHistory(records: Array<Record<string, unknown>>): string {
  if (records.length === 0) {
    return `${DIM}No /btw history in this session.${RESET}\n`;
  }
  const lines: string[] = [];
  for (const rec of records.slice(0, 10)) {
    const q = typeof rec.question === "string" ? rec.question.trim() : "";
    const a = typeof rec.answer === "string" ? rec.answer.trim() : "";
    const status = typeof rec.status === "string" ? rec.status : "";
    lines.push(`${CYAN}${BOLD}Q:${RESET} ${q}${status && status !== "complete" ? ` ${DIM}[${status}]${RESET}` : ""}`);
    if (a) {
      const preview = a.length > 300 ? `${a.slice(0, 299)}…` : a;
      lines.push(`${DIM}${preview}${RESET}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

interface RpcResponse {
  id?: string;
  command?: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

interface RpcSessionHandle {
  request(cmd: Record<string, unknown>, timeoutMs?: number): Promise<RpcResponse>;
  waitForEvent(
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  onEvent(listener: (frame: Record<string, unknown>) => void): () => void;
  close(): Promise<void>;
}

async function openRpcSession(sessionId?: string): Promise<RpcSessionHandle> {
  const ompCmd = ["omp", "--mode", "rpc", "--no-ui"];
  if (sessionId) ompCmd.push("--resume", sessionId);

  const proc = Bun.spawn(ompCmd, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const decoder = new RpcFrameDecoder();
  const pendingReqs = new Map<
    string,
    {
      resolve: (resp: RpcResponse) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const eventListeners = new Set<(frame: Record<string, unknown>) => void>();
  const readyDeferred = Promise.withResolvers<Record<string, unknown>>();
  let reqSeq = 0;
  let closed = false;

  const stderrChunks: string[] = [];
  const stderrPromise = (async () => {
    const reader = proc.stderr.getReader();
    const dec = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      stderrChunks.push(dec.decode(value, { stream: true }));
    }
  })();

  const sendRaw = (frame: Record<string, unknown>) => {
    if (closed) return;
    proc.stdin.write(`${JSON.stringify(frame)}\n`);
  };

  const dispatchFrame = (frame: Record<string, unknown>) => {
    const type = frame.type;
    if (type === "ready") {
      readyDeferred.resolve(frame);
      return;
    }
    if (type === "response" && typeof frame.id === "string") {
      const waiter = pendingReqs.get(frame.id);
      if (waiter) {
        clearTimeout(waiter.timer);
        pendingReqs.delete(frame.id);
        waiter.resolve(frame as unknown as RpcResponse);
        return;
      }
    }
    for (const listener of eventListeners) {
      listener(frame);
    }
  };

  const stdoutPromise = (async () => {
    const reader = proc.stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line || !line.startsWith("{")) continue;
        try {
          const parsed = decoder.push(JSON.parse(line) as Record<string, unknown>);
          if (parsed) dispatchFrame(parsed);
        } catch {
          // ignore non-protocol line
        }
      }
    }
    if (buf.trim().startsWith("{")) {
      try {
        const parsed = decoder.push(JSON.parse(buf.trim()) as Record<string, unknown>);
        if (parsed) dispatchFrame(parsed);
      } catch {
        // ignore
      }
    }
  })();

  stdoutPromise.finally(() => {
    const errMsg = stderrChunks.join("").trim() || "omp RPC process exited unexpectedly";
    readyDeferred.reject(new Error(errMsg));
    for (const [id, waiter] of pendingReqs) {
      clearTimeout(waiter.timer);
      pendingReqs.delete(id);
      waiter.reject(new Error(errMsg));
    }
  });

  const handle: RpcSessionHandle = {
    request(cmd: Record<string, unknown>, timeoutMs = 120_000): Promise<RpcResponse> {
      const id = `cmd-${++reqSeq}`;
      const { promise, resolve, reject } = Promise.withResolvers<RpcResponse>();
      const timer = setTimeout(() => {
        pendingReqs.delete(id);
        reject(new Error(`RPC command '${String(cmd.type)}' timed out`));
      }, timeoutMs);
      pendingReqs.set(id, { resolve, reject, timer });
      sendRaw({ ...cmd, id });
      return promise;
    },
    waitForEvent(
      predicate: (frame: Record<string, unknown>) => boolean,
      timeoutMs = 120_000,
    ): Promise<Record<string, unknown>> {
      const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
      const timer = setTimeout(() => {
        eventListeners.delete(onFrame);
        reject(new Error("Timed out waiting for RPC event"));
      }, timeoutMs);
      const onFrame = (frame: Record<string, unknown>) => {
        if (predicate(frame)) {
          clearTimeout(timer);
          eventListeners.delete(onFrame);
          resolve(frame);
        }
      };
      eventListeners.add(onFrame);
      return promise;
    },
    onEvent(listener: (frame: Record<string, unknown>) => void): () => void {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    async close(): Promise<void> {
      if (!closed) {
        closed = true;
        try {
          proc.stdin.end();
        } catch {
          // ignore
        }
      }
      await Promise.allSettled([stdoutPromise, stderrPromise, proc.exited]);
    },
  };

  const ready = await readyDeferred.promise;
  const supported = Array.isArray(ready.supportedProtocolVersions)
    ? ready.supportedProtocolVersions
    : [];
  if (supported.includes(2)) {
    await handle.request({ type: "negotiate_protocol", protocolVersion: 2 }, 10_000).catch(() => {});
  }
  return handle;
}

function parseCli(argv: string[]): {
  sub: string;
  sessionId?: string;
  stateFile?: string;
  rest: string[];
} {
  const sub = argv[0] || "";
  let sessionId: string | undefined;
  let stateFile: string | undefined;
  const rest: string[] = [];
  let afterDash = false;

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (afterDash) {
      rest.push(a);
      continue;
    }
    if (a === "--") {
      afterDash = true;
    } else if (a === "--session" && i + 1 < argv.length) {
      sessionId = argv[++i];
    } else if (a === "--state-file" && i + 1 < argv.length) {
      stateFile = argv[++i];
    } else {
      rest.push(a);
    }
  }
  return { sub, sessionId, stateFile, rest };
}

function extractCommandOutput(frame: Record<string, unknown>): string {
  if (typeof frame.output === "string") return frame.output;
  if (typeof frame.text === "string") return frame.text;
  if (typeof frame.content === "string") return frame.content;
  return "";
}

async function runSlashPrompt(rpc: RpcSessionHandle, message: string): Promise<number> {
  const outputs: string[] = [];
  let promptId = "";
  const doneDeferred = Promise.withResolvers<{ status: string; error?: string }>();

  const unsub = rpc.onEvent((frame) => {
    if (frame.type === "command_output") {
      const txt = extractCommandOutput(frame);
      if (txt) outputs.push(txt);
    } else if (frame.type === "prompt_result") {
      if (!promptId || !frame.id || frame.id === promptId) {
        doneDeferred.resolve({
          status: typeof frame.status === "string" ? frame.status : "completed",
          error: typeof frame.error === "string" ? frame.error : undefined,
        });
      }
    }
  });

  try {
    const resp = await rpc.request({ type: "prompt", message }, 180_000);
    promptId = resp.id || "";
    if (!resp.success) {
      process.stderr.write(`${RED}${resp.error || `Command failed: ${message}`}${RESET}\n`);
      return 1;
    }
    const data = resp.data as Record<string, unknown> | undefined;
    if (data?.agentInvoked !== false) {
      const res = await doneDeferred.promise;
      if (res.status === "error") {
        process.stderr.write(`${RED}${res.error || `Command failed: ${message}`}${RESET}\n`);
        return 1;
      }
    }
  } finally {
    unsub();
  }

  for (const out of outputs) {
    process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
  }
  return 0;
}

async function main(): Promise<number> {
  const { sub, sessionId, stateFile, rest } = parseCli(process.argv.slice(2));
  if (!sub) {
    process.stderr.write(`${RED}Usage: rpc-cmd.ts <compact|handoff|shake|rename|fork|btw|context|export-themes> --session <id> [-- args...]${RESET}\n`);
    return 1;
  }

  if (!sessionId) {
    process.stderr.write(`${RED}No active session in this shell. Start a session or :resume one first.${RESET}\n`);
    return 1;
  }

  let rpc: RpcSessionHandle | null = null;
  try {
    rpc = await openRpcSession(sessionId);

    switch (sub) {
      case "compact": {
        const cmd = buildCompactRpcCommand(rest);
        if (cmd.type === "prompt") {
          return await runSlashPrompt(rpc, String(cmd.message));
        }
        process.stderr.write(`${DIM}Compacting session context…${RESET}\n`);
        const resp = await rpc.request(cmd, 180_000);
        if (!resp.success) {
          process.stderr.write(`${RED}${resp.error || "Compaction failed"}${RESET}\n`);
          return 1;
        }
        const data = (resp.data || {}) as Record<string, unknown>;
        const before = typeof data.tokensBefore === "number" ? ` (was ${formatNum(data.tokensBefore)} tokens)` : "";
        process.stdout.write(`${GREEN}✓${RESET} Compacted session${before}.\n`);
        return 0;
      }

      case "handoff": {
        const focus = rest.join(" ").trim();
        process.stderr.write(`${DIM}Generating handoff summary…${RESET}\n`);
        const resp = await rpc.request(
          focus ? { type: "handoff", customInstructions: focus } : { type: "handoff" },
          180_000,
        );
        if (!resp.success) {
          process.stderr.write(`${RED}${resp.error || "Handoff failed"}${RESET}\n`);
          return 1;
        }
        const data = resp.data as Record<string, unknown> | null | undefined;
        if (!data) {
          process.stdout.write(`${DIM}No handoff generated.${RESET}\n`);
          return 0;
        }
        const saved = typeof data.savedPath === "string" ? data.savedPath : "";
        process.stdout.write(saved ? `${GREEN}✓${RESET} Handoff saved: ${saved}\n` : `${GREEN}✓${RESET} Handoff completed.\n`);
        return 0;
      }

      case "shake": {
        const built = buildShakeRpcCommand(rest);
        if (built.error || !built.cmd) {
          process.stderr.write(`${RED}${built.error || "Invalid :shake arguments"}${RESET}\n`);
          return 1;
        }
        return await runSlashPrompt(rpc, String(built.cmd.message));
      }

      case "rename": {
        const title = rest.join(" ").trim();
        if (title) {
          const resp = await rpc.request({ type: "set_session_name", name: title }, 30_000);
          if (!resp.success) {
            process.stderr.write(`${RED}${resp.error || "Rename failed"}${RESET}\n`);
            return 1;
          }
          process.stdout.write(`${GREEN}✓${RESET} Renamed session to: ${title}\n`);
          return 0;
        }
        process.stderr.write(`${DIM}Generating session title…${RESET}\n`);
        const code = await runSlashPrompt(rpc, "/rename");
        if (code !== 0) return code;
        const st = await rpc.request({ type: "get_state" }, 15_000);
        const sdata = (st.data || {}) as Record<string, unknown>;
        if (typeof sdata.sessionName === "string" && sdata.sessionName) {
          process.stdout.write(`${GREEN}✓${RESET} Renamed session to: ${sdata.sessionName}\n`);
        }
        return 0;
      }

      case "fork": {
        const resp = await rpc.request({ type: "fork" }, 60_000);
        if (!resp.success) {
          process.stderr.write(`${RED}${resp.error || "Fork failed"}${RESET}\n`);
          return 1;
        }
        const fdata = (resp.data || {}) as Record<string, unknown>;
        if (fdata.cancelled === true) {
          process.stderr.write(`${DIM}Fork cancelled (session may not be persisted yet).${RESET}\n`);
          return 1;
        }
        const st = await rpc.request({ type: "get_state" }, 15_000);
        if (!st.success || !st.data || typeof st.data !== "object") {
          process.stderr.write(`${RED}Fork succeeded but failed to read new session state.${RESET}\n`);
          return 1;
        }
        const sdata = st.data as Record<string, unknown>;
        const newId = typeof sdata.sessionId === "string" ? sdata.sessionId : "";
        const newFile =
          (typeof sdata.sessionFile === "string" && sdata.sessionFile) ||
          (newId ? findSessionFile(newId) || "" : "");
        const model = (newFile && readSessionModel(newFile)) || "";
        const title = typeof sdata.sessionName === "string" ? sdata.sessionName : "";
        writeVars(stateFile, {
          OMP_ZSH_ACTION: "fork",
          OMP_ZSH_SESSION_ID: newId,
          OMP_ZSH_SESSION_FILE: newFile,
          OMP_ZSH_MODEL: model,
          OMP_ZSH_SESSION_TITLE: title,
        });
        return 0;
      }

      case "btw": {
        const question = rest.join(" ").trim();
        if (!question) {
          const hist = await rpc.request({ type: "get_btw_history" }, 20_000);
          if (!hist.success) {
            process.stderr.write(`${RED}${hist.error || "Failed to load /btw history"}${RESET}\n`);
            return 1;
          }
          const data = hist.data as Record<string, unknown> | Array<Record<string, unknown>> | undefined;
          const records = Array.isArray(data)
            ? data
            : Array.isArray(data?.records)
              ? (data.records as Array<Record<string, unknown>>)
              : [];
          process.stdout.write(formatBtwHistory(records));
          return 0;
        }

        const renderer = new StreamingMarkdownRenderer({ isTTY: Boolean(process.stdout.isTTY) });
        let recordId = "";
        let streamedAny = false;
        const terminalDeferred = Promise.withResolvers<Record<string, unknown>>();

        const unsub = rpc.onEvent((frame) => {
          if (frame.type === "btw_delta") {
            if (!recordId || frame.recordId === recordId) {
              if (typeof frame.delta === "string") {
                const chunk = renderer.push(frame.delta);
                if (chunk) {
                  process.stdout.write(chunk);
                  streamedAny = true;
                }
              }
            }
          } else if (frame.type === "btw_record") {
            const rec = frame.record as Record<string, unknown> | undefined;
            if (!rec) return;
            if (!recordId && typeof rec.id === "string") recordId = rec.id;
            if (recordId && rec.id !== recordId) return;
            const status = typeof rec.status === "string" ? rec.status : "";
            if (status === "complete" || status === "error" || status === "cancelled") {
              terminalDeferred.resolve(rec);
            }
          }
        });

        try {
          const resp = await rpc.request({ type: "btw", question }, 30_000);
          if (!resp.success) {
            process.stderr.write(`${RED}${resp.error || "/btw failed"}${RESET}\n`);
            return 1;
          }
          const rec = (resp.data as Record<string, unknown> | undefined)?.record as
            | Record<string, unknown>
            | undefined;
          if (rec && typeof rec.id === "string") recordId = rec.id;
          const finalRec = await terminalDeferred.promise;
          const tail = renderer.flush();
          if (tail) {
            process.stdout.write(tail);
            streamedAny = true;
          }
          if (!streamedAny && typeof finalRec.answer === "string" && finalRec.answer.trim()) {
            const full = renderer.push(`${finalRec.answer}\n`) + renderer.flush();
            process.stdout.write(full);
          }
          if (finalRec.status === "error") {
            const err = typeof finalRec.error === "string" ? finalRec.error : "/btw failed";
            process.stderr.write(`${RED}${err}${RESET}\n`);
            return 1;
          }
          if (finalRec.status === "cancelled") {
            process.stderr.write(`${DIM}/btw cancelled.${RESET}\n`);
            return 130;
          }
        } finally {
          unsub();
        }
        return 0;
      }

      case "context": {
        const [stResp, statsResp] = await Promise.all([
          rpc.request({ type: "get_state" }, 20_000),
          rpc.request({ type: "get_session_stats" }, 20_000).catch(() => null),
        ]);
        if (!stResp.success || !stResp.data || typeof stResp.data !== "object") {
          process.stderr.write(`${RED}${stResp.error || "Failed to inspect context"}${RESET}\n`);
          return 1;
        }
        const statsData =
          statsResp && statsResp.success && statsResp.data && typeof statsResp.data === "object"
            ? (statsResp.data as Record<string, unknown>)
            : undefined;
        process.stdout.write(
          formatContextReport(stResp.data as Record<string, unknown>, statsData),
        );
        return 0;
      }

      case "export-themes": {
        const argStr = rest.join(" ").trim();
        const msg = argStr ? `/export --themes ${argStr}` : "/export --themes";
        return await runSlashPrompt(rpc, msg);
      }

      default:
        process.stderr.write(`${RED}Unknown rpc-cmd subcommand: ${sub}${RESET}\n`);
        return 1;
    }
  } catch (err) {
    process.stderr.write(`${RED}${err instanceof Error ? err.message : String(err)}${RESET}\n`);
    return 1;
  } finally {
    if (rpc) await rpc.close();
  }
}

if (import.meta.main) {
  const code = await main();
  process.exit(code);
}
