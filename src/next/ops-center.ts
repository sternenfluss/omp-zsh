#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { readSync, openSync, closeSync } from "node:fs";
import { discoverPersistedSubagents, formatSubagentPreview, parsePsJson } from "../agents.ts";
import { DaemonConnection, pingDaemon } from "../daemon/client.ts";
import { getDaemonSocketPath, targetFromSnapshot, type DaemonSnapshot, type TanWorkerSummary } from "../daemon/protocol.ts";
import { runFzf } from "../fzf.ts";
import {
  listLoopRecords,
  readBoulderState,
  resolveWorkspaceRoot,
  stopAllOrchestration,
  stopBoulderPlan,
  stopLoopById,
  type OrchLoopRecord,
} from "./orch-state.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const MAGENTA = "\x1b[35m";
const RED = "\x1b[31m";

export type OpsTab = "subagents" | "loops" | "tan" | "services";
export const OPS_TABS: readonly OpsTab[] = ["subagents", "loops", "tan", "services"] as const;

export function nextOpsTab(current: OpsTab): OpsTab {
  const idx = OPS_TABS.indexOf(current);
  return OPS_TABS[(idx + 1) % OPS_TABS.length]!;
}

export interface LiveJobsSummary {
  daemonRunning: boolean;
  status?: string;
  snapshot?: DaemonSnapshot;
  orchestration?: DaemonSnapshot["orchestration"];
  boulder: ReturnType<typeof readBoulderState>;
  loops: OrchLoopRecord[];
  subagents: DaemonSnapshot["subagents"];
  tanWorkers: TanWorkerSummary[];
  services: ReturnType<typeof parsePsJson>["units"];
}

function promptTtyInput(label: string): string | null {
  try {
    process.stderr.write(`${CYAN}${label}${RESET}`);
    const fd = openSync("/dev/tty", "r");
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(1);
    try {
      while (true) {
        const n = readSync(fd, buf, 0, 1, null);
        if (n <= 0) break;
        if (buf[0] === 0x0a || buf[0] === 0x0d) break;
        chunks.push(Buffer.from(buf));
      }
    } finally {
      closeSync(fd);
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    return text || null;
  } catch {
    return null;
  }
}

export async function collectLiveJobsSummary(opts: {
  shellPid: number;
  cwd: string;
  socketPath?: string;
}): Promise<LiveJobsSummary> {
  const socketPath = opts.socketPath || getDaemonSocketPath(opts.shellPid);
  const root = resolveWorkspaceRoot(opts.cwd);
  const boulder = readBoulderState(root);
  const loops = listLoopRecords(root);

  let daemonRunning = false;
  let snapshot: DaemonSnapshot | undefined;
  let tanWorkers: TanWorkerSummary[] = [];

  if (await pingDaemon(socketPath)) {
    daemonRunning = true;
    const conn = await DaemonConnection.connect(socketPath);
    try {
      const snapRes = await conn.request({ type: "get_snapshot" }, 3000);
      if (snapRes.ok && snapRes.data?.snapshot) {
        snapshot = snapRes.data.snapshot as DaemonSnapshot;
      }
      const tanRes = await conn.request({ type: "tan_list" }, 3000);
      if (tanRes.ok && Array.isArray(tanRes.data?.workers)) {
        tanWorkers = tanRes.data.workers as TanWorkerSummary[];
      }
    } finally {
      conn.close();
    }
  }

  let services: ReturnType<typeof parsePsJson>["units"] = [];
  const psRes = spawnSync("omp", ["ps", "--json"], { cwd: opts.cwd, encoding: "utf8", timeout: 4000 });
  if (psRes.status === 0 && psRes.stdout) {
    try {
      services = parsePsJson(psRes.stdout).units;
    } catch {
      services = [];
    }
  }

  return {
    daemonRunning,
    status: snapshot?.status,
    snapshot,
    orchestration: snapshot?.orchestration,
    boulder,
    loops,
    subagents: snapshot?.subagents || [],
    tanWorkers,
    services,
  };
}

export function formatJobsSummary(summary: LiveJobsSummary, useColor = true): string {
  const lines: string[] = [];
  const dim = (s: string) => (useColor ? `${DIM}${s}${RESET}` : s);
  const bold = (s: string) => (useColor ? `${BOLD}${s}${RESET}` : s);

  lines.push(
    `${bold("Daemon:")} ${summary.daemonRunning ? `${useColor ? GREEN : ""}running${useColor ? RESET : ""} (${summary.status || "idle"})` : dim("stopped")}`,
  );

  if (summary.orchestration) {
    const o = summary.orchestration;
    lines.push(
      `${bold("Active Loop:")} ${o.kind} [${o.status}] iter ${o.iteration}/${o.maxIterations} — ${o.objective}`,
    );
  }
  if (summary.boulder) {
    const b = summary.boulder;
    lines.push(
      `${bold("Boulder:")} ${b.activePlan} [${b.status}] ${b.completedCount}/${b.totalCount} tasks${b.currentTask ? ` · next: ${b.currentTask}` : ""}`,
    );
  }

  const runningSubs = summary.subagents.filter((s) => s.status === "running");
  lines.push(`${bold("Subagents:")} ${summary.subagents.length} total (${runningSubs.length} running)`);
  for (const s of summary.subagents.slice(0, 8)) {
    const icon = s.status === "running" ? "⟳" : s.status === "completed" ? "✓" : "✗";
    lines.push(`  ${icon} ${s.id}  ${s.agent}  [${s.status}]  ${s.description || s.task || ""}`);
  }

  const runningTan = summary.tanWorkers.filter((w) => w.status === "running");
  lines.push(`${bold("Tan Workers:")} ${summary.tanWorkers.length} total (${runningTan.length} running)`);
  for (const w of summary.tanWorkers.slice(0, 8)) {
    const icon = w.status === "running" ? "⚡" : w.status === "completed" ? "✓" : "✗";
    lines.push(`  ${icon} ${w.id}  [${w.status}]  ${w.prompt}`);
  }

  const activeLoops = summary.loops.filter((l) => l.status === "running" || l.status === "verifying");
  if (activeLoops.length > 0) {
    lines.push(`${bold("Persisted Active Loops:")} ${activeLoops.length}`);
    for (const l of activeLoops) {
      lines.push(`  ♾ ${l.id}  ${l.kind} [${l.status}] ${l.iteration}/${l.maxIterations}  ${l.objective}`);
    }
  }

  lines.push(`${bold("Services (omp ps):")} ${summary.services.length}`);
  for (const u of summary.services.slice(0, 8)) {
    lines.push(`  · ${u.key}  [${u.state}]  ${u.command}`);
  }

  return `${lines.join("\n")}\n`;
}

async function runOpsCenterInteractive(opts: {
  shellPid: number;
  cwd: string;
  sessionFile?: string;
  initialTab: OpsTab;
  socketPath?: string;
}): Promise<number> {
  const socketPath = opts.socketPath || getDaemonSocketPath(opts.shellPid);
  const root = resolveWorkspaceRoot(opts.cwd);
  let tab: OpsTab = opts.initialTab;

  while (true) {
    const summary = await collectLiveJobsSummary({ shellPid: opts.shellPid, cwd: opts.cwd, socketPath });
    const tabBar = OPS_TABS.map((t) => (t === tab ? `[${t.toUpperCase()}]` : t)).join(" · ");

    const rows: string[] = [];
    let header = `${tabBar}  |  Ctrl-G: next tab  Esc: close`;

    if (tab === "subagents") {
      header = `${tabBar}  |  Enter: view · Ctrl-T: steer · Ctrl-X: cancel · Ctrl-G: tab`;
      for (const s of summary.subagents) {
        rows.push(`live:${s.id}\t[${s.status}] ${s.id}  ${s.agent}  ${s.description || s.task || ""}`);
      }
      if (opts.sessionFile) {
        const persisted = discoverPersistedSubagents(opts.sessionFile);
        for (const p of persisted) {
          rows.push(`file:${p.sessionFile}\t[saved] ${p.id}  ${p.agent}  ${p.firstPrompt || ""}`);
        }
      }
      if (rows.length === 0) rows.push("none:\t(no live or persisted subagents)");
    } else if (tab === "loops") {
      header = `${tabBar}  |  Enter: inspect · Ctrl-X: stop all · Ctrl-G: tab`;
      if (summary.boulder) {
        const b = summary.boulder;
        rows.push(`boulder:${b.activePlan}\t🪨 boulder  ${b.activePlan}  [${b.status}]  ${b.completedCount}/${b.totalCount}  ${b.currentTask || ""}`);
      }
      for (const l of summary.loops.slice(0, 20)) {
        rows.push(`loop:${l.id}\t♾ ${l.kind}  ${l.id}  [${l.status}]  ${l.iteration}/${l.maxIterations}  ${l.objective}`);
      }
      if (rows.length === 0) rows.push("none:\t(no boulder plans or autonomous loops)");
    } else if (tab === "tan") {
      header = `${tabBar}  |  Enter: show · Ctrl-T: steer · Ctrl-I: inject · Ctrl-X: cancel · Ctrl-G: tab`;
      for (const w of summary.tanWorkers) {
        rows.push(`tan:${w.id}\t⚡ ${w.id}  [${w.status}]  ${w.prompt}`);
      }
      if (rows.length === 0) rows.push("none:\t(no :tan workers; start one with ':tan <task>')");
    } else {
      header = `${tabBar}  |  Enter: logs · Ctrl-X: stop service · Ctrl-G: tab`;
      for (const u of summary.services) {
        rows.push(`svc:${u.key}\t[${u.state}] ${u.key}  ${u.command}`);
      }
      if (rows.length === 0) rows.push("none:\t(no daemon services in omp ps)");
    }

    const picked = runFzf(rows, {
      header,
      withNth: "2..",
      delimiter: "\t",
      expect: ["ctrl-g", "ctrl-t", "ctrl-x", "ctrl-i"],
    });

    if (picked.status !== 0 && !picked.key) return 0;
    if (picked.key === "ctrl-g") {
      tab = nextOpsTab(tab);
      continue;
    }

    const sel = picked.selected[0]?.split("\t")[0] || "";
    if (!sel || sel.startsWith("none:")) return 0;

    const colon = sel.indexOf(":");
    const kind = sel.slice(0, colon);
    const id = sel.slice(colon + 1);

    if (kind === "live") {
      if (!(await pingDaemon(socketPath))) return 0;
      const conn = await DaemonConnection.connect(socketPath);
      try {
        if (picked.key === "ctrl-x") {
          if (!summary.snapshot) {
            process.stderr.write(`${YELLOW}Session state changed. Reopen :ops and retry.${RESET}\n`);
            continue;
          }
          const r = await conn.request({ type: "cancel_subagent", subagentId: id, target: targetFromSnapshot(summary.snapshot) });
          process.stderr.write(r.ok ? `${YELLOW}Cancelled subagent ${id}.${RESET}\n` : `${RED}${r.error}${RESET}\n`);
          continue;
        }
        if (picked.key === "ctrl-t") {
          const msg = promptTtyInput(`Steer ${id} > `);
          if (msg && summary.snapshot) {
            const r = await conn.request({ type: "steer_subagent", subagentId: id, message: msg, target: targetFromSnapshot(summary.snapshot) });
            process.stderr.write(r.ok ? `${GREEN}Steered ${id}.${RESET}\n` : `${RED}${r.error}${RESET}\n`);
          }
          continue;
        }
        const r = await conn.request({ type: "get_subagent_messages", subagentId: id });
        if (r.ok) {
          process.stdout.write(`${JSON.stringify(r.data, null, 2)}\n`);
        } else {
          process.stderr.write(`${RED}${r.error}${RESET}\n`);
        }
        return 0;
      } finally {
        conn.close();
      }
    }

    if (kind === "file") {
      process.stdout.write(`${formatSubagentPreview(id)}\n`);
      return 0;
    }

    if (kind === "boulder" || kind === "loop") {
      if (picked.key === "ctrl-x") {
        if (await pingDaemon(socketPath)) {
          if (!summary.snapshot) {
            process.stderr.write(`${YELLOW}Session state changed. Reopen :ops and retry.${RESET}\n`);
            continue;
          }
          const conn = await DaemonConnection.connect(socketPath);
          try {
            const r = await conn.request({ type: "orch_stop", reason: "ops_center_stop", workflowId: id, target: targetFromSnapshot(summary.snapshot) });
            process.stderr.write(r.ok ? `${YELLOW}Stopped active orchestration.${RESET}\n` : `${RED}${r.error}${RESET}\n`);
          } finally {
            conn.close();
          }
        } else {
          const stoppedLoop = kind === "loop" ? stopLoopById(root, id, "ops_center_stop") : null;
          const stoppedPlan = kind === "boulder" ? stopBoulderPlan(root, id) : null;
          process.stderr.write(stoppedLoop || stoppedPlan
            ? `${YELLOW}Stopped ${stoppedLoop ? `loop '${id}'` : `Boulder '${id}'`}.${RESET}\n`
            : `${DIM}(workflow '${id}' is no longer active)${RESET}\n`);
        }
        continue;
      }
      if (kind === "boulder") {
        process.stdout.write(`${JSON.stringify(summary.boulder, null, 2)}\n`);
      } else {
        const rec = summary.loops.find((l) => l.id === id);
        if (rec) process.stdout.write(`${JSON.stringify(rec, null, 2)}\n`);
      }
      return 0;
    }

    if (kind === "tan") {
      if (!(await pingDaemon(socketPath))) return 0;
      const conn = await DaemonConnection.connect(socketPath);
      try {
        if (picked.key === "ctrl-x") {
          const r = await conn.request({ type: "tan_cancel", workerId: id });
          process.stderr.write(r.ok ? `${YELLOW}Cancelled ${id}.${RESET}\n` : `${RED}${r.error}${RESET}\n`);
          continue;
        }
        if (picked.key === "ctrl-t") {
          const msg = promptTtyInput(`Steer ${id} > `);
          if (msg) {
            const r = await conn.request({ type: "tan_steer", workerId: id, message: msg });
            process.stderr.write(r.ok ? `${GREEN}Steered ${id}.${RESET}\n` : `${RED}${r.error}${RESET}\n`);
          }
          continue;
        }
        if (picked.key === "ctrl-i") {
          if (!summary.snapshot) {
            process.stderr.write(`${YELLOW}Session state changed. Reopen :ops and retry.${RESET}\n`);
            continue;
          }
          const r = await conn.request({ type: "tan_inject", workerId: id, target: targetFromSnapshot(summary.snapshot) });
          process.stderr.write(r.ok ? `${GREEN}Injected ${id} output into main session.${RESET}\n` : `${RED}${r.error}${RESET}\n`);
          return 0;
        }
        const r = await conn.request({ type: "tan_show", workerId: id });
        if (r.ok) {
          process.stdout.write(`${String(r.data?.output || "(no output yet)")}\n`);
        } else {
          process.stderr.write(`${RED}${r.error}${RESET}\n`);
        }
        return 0;
      } finally {
        conn.close();
      }
    }

    if (kind === "svc") {
      if (picked.key === "ctrl-x") {
        spawnSync("omp", ["ps", "stop", id], { cwd: opts.cwd, stdio: "inherit" });
        continue;
      }
      spawnSync("omp", ["ps", "logs", id], { cwd: opts.cwd, stdio: "inherit" });
      return 0;
    }

    return 0;
  }
}

// CLI entrypoint:
//   bun src/next/ops-center.ts <ops|hub|jobs> [--shell-pid PID] [--cwd DIR] [--session-file FILE] [--tab TAB] [--json] [-- ARGS]
if (import.meta.main) {
  const argv = process.argv.slice(2);
  const sub = (argv[0] || "ops").toLowerCase();
  let shellPid = process.ppid;
  let cwd = process.cwd();
  let sessionFile: string | undefined;
  let initialTab: OpsTab = sub === "hub" ? "subagents" : "subagents";
  let jsonOut = false;
  const pos: string[] = [];

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    } else if (a === "--shell-pid" && i + 1 < argv.length) {
      shellPid = Number.parseInt(argv[++i]!, 10) || process.ppid;
    } else if (a === "--cwd" && i + 1 < argv.length) {
      cwd = argv[++i]!;
    } else if (a === "--session-file" && i + 1 < argv.length) {
      sessionFile = argv[++i]!;
    } else if (a === "--tab" && i + 1 < argv.length) {
      const candidate = argv[++i]!.toLowerCase() as OpsTab;
      if (OPS_TABS.includes(candidate)) initialTab = candidate;
    } else if (a === "--json") {
      jsonOut = true;
    } else {
      pos.push(a);
    }
  }

  if (sub === "jobs") {
    if (pos[0] === "kill" && pos[1]) {
      const target = pos[1];
      const socketPath = getDaemonSocketPath(shellPid);
      if (target === "all") {
        if (await pingDaemon(socketPath)) {
          const conn = await DaemonConnection.connect(socketPath);
          try {
            const current = await conn.request({ type: "get_snapshot" });
            if (!current.ok || !current.data?.snapshot) throw new Error("Could not read the active session.");
            const live = current.data.snapshot as DaemonSnapshot;
            const res = await conn.request({ type: "orch_stop", reason: "jobs_kill_all", target: targetFromSnapshot(live) });
            if (!res.ok) {
              process.stderr.write(`${RED}${res.error}${RESET}\n`);
              process.exit(1);
            }
          } finally {
            conn.close();
          }
        } else {
          stopAllOrchestration(cwd, "jobs_kill_all");
        }
        process.stdout.write(`${YELLOW}Stopped all active loops, turns, and tan workers.${RESET}\n`);
        process.exit(0);
      }
      const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
      if (await pingDaemon(socketPath)) {
        const conn = await DaemonConnection.connect(socketPath);
        try {
          const current = await conn.request({ type: "get_snapshot" });
          if (!current.ok || !current.data?.snapshot) throw new Error("Could not read the active session.");
          const live = current.data.snapshot as DaemonSnapshot;
          const knownWorkflow = Boolean(readLoopRecord(cwd, target) || readBoulderState(cwd)?.activePlan === target ||
            live.orchestration?.id === target || live.orchestration?.planSlug === target);
          if (knownWorkflow) {
            const res = await conn.request({ type: "orch_stop", reason: "jobs_kill", workflowId: target, target: targetFromSnapshot(live) });
            if (!res.ok) {
              process.stderr.write(`${RED}${res.error}${RESET}\\n`);
              process.exit(1);
            }
            process.stdout.write(`${YELLOW}Stopped workflow ${target}.${RESET}\\n`);
            process.exit(0);
          }
        } finally {
          conn.close();
        }
      } else if (stopLoopById(cwd, target, "jobs_kill")) {
        process.stdout.write(`${YELLOW}Stopped loop ${target}.${RESET}\\n`);
        process.exit(0);
      } else if (stopBoulderPlan(cwd, target)) {
        process.stdout.write(`${YELLOW}Stopped Boulder ${target}.${RESET}\\n`);
        process.exit(0);
      }
      if (target.startsWith("tan-") && (await pingDaemon(socketPath))) {
        const conn = await DaemonConnection.connect(socketPath);
        try {
          const r = await conn.request({ type: "tan_cancel", workerId: target });
          if (!r.ok) {
            process.stderr.write(`${RED}${r.error}${RESET}\n`);
            process.exit(1);
          }
          process.stdout.write(`${YELLOW}Cancelled ${target}.${RESET}\n`);
          process.exit(0);
        } finally {
          conn.close();
        }
      }
      if (await pingDaemon(socketPath)) {
        const conn = await DaemonConnection.connect(socketPath);
        try {
          const current = await conn.request({ type: "get_snapshot" });
          if (!current.ok || !current.data?.snapshot) throw new Error("Could not read the active session.");
          const r = await conn.request({ type: "cancel_subagent", subagentId: target, target: targetFromSnapshot(current.data.snapshot as DaemonSnapshot) });
          if (r.ok) {
            process.stdout.write(`${YELLOW}Cancelled subagent ${target}.${RESET}\n`);
            process.exit(0);
          }
        } finally {
          conn.close();
        }
      }
      process.stderr.write(`${RED}Could not cancel job '${target}'.${RESET}\n`);
      process.exit(1);
    }

    const summary = await collectLiveJobsSummary({ shellPid, cwd });
    if (jsonOut) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(formatJobsSummary(summary, Boolean(process.stdout.isTTY)));
    }
    process.exit(0);
  }

  if (pos[0] && OPS_TABS.includes(pos[0].toLowerCase() as OpsTab)) {
    initialTab = pos[0].toLowerCase() as OpsTab;
  }

  if (!process.stdout.isTTY || jsonOut) {
    const summary = await collectLiveJobsSummary({ shellPid, cwd });
    if (jsonOut) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(formatJobsSummary(summary, false));
    }
    process.exit(0);
  }

  const rc = await runOpsCenterInteractive({ shellPid, cwd, sessionFile, initialTab });
  process.exit(rc);
}
