import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { DaemonSnapshot } from "../daemon/protocol.ts";
import { isClosedTodo } from "../daemon/state.ts";

export type HudPositionPreference = "auto" | "right" | "bottom";
export type HudAutoOpenPolicy = "auto" | "always" | "off";
export type HudAutoclosePolicy = "done" | "idle" | "never";

export interface HudSplitPlan {
  direction: "right" | "bottom";
  splitFlag: "-h" | "-v";
  sizeCells: number;
}

export interface HudOpenOptions {
  shellPid: number;
  ownerPaneId?: string;
  socketPath?: string;
  streamMode?: boolean;
  position?: HudPositionPreference;
  sizeOverride?: number;
  autoclose?: HudAutoclosePolicy;
  env?: Record<string, string | undefined>;
}

const HUD_SHELL_OPTION = "@omp_zsh_hud_shell";
const HUD_OWNER_OPTION = "@omp_zsh_hud_owner_pane";
const RIGHT_SPLIT_MIN_WINDOW_WIDTH = 130;

export function isInsideTmux(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.TMUX?.trim() && env.TMUX_PANE?.trim());
}

export function normalizeHudPosition(raw?: string): HudPositionPreference {
  const v = (raw || "").trim().toLowerCase();
  if (v === "right" || v === "bottom") return v;
  return "auto";
}

export function normalizeHudAutoOpen(raw?: string): HudAutoOpenPolicy {
  const v = (raw || "").trim().toLowerCase();
  if (v === "always" || v === "on" || v === "1") return "always";
  if (v === "off" || v === "never" || v === "0" || v === "false") return "off";
  return "auto";
}

export function normalizeHudAutoclose(raw?: string): HudAutoclosePolicy {
  const v = (raw || "").trim().toLowerCase();
  if (v === "idle" || v === "never" || v === "done") return v;
  return "done";
}

/**
 * Pure adaptive split planner: places the HUD dock on the right when the tmux
 * window is wide enough (>= 130 columns) and along the bottom on narrow windows,
 * keeping size bounded so the main Zsh pane remains comfortable.
 */
export function chooseHudSplit(
  windowWidth: number,
  windowHeight: number,
  position: HudPositionPreference = "auto",
  sizeOverride?: number,
): HudSplitPlan {
  const direction: "right" | "bottom" =
    position === "right"
      ? "right"
      : position === "bottom"
        ? "bottom"
        : windowWidth >= RIGHT_SPLIT_MIN_WINDOW_WIDTH
          ? "right"
          : "bottom";

  if (direction === "right") {
    const defaultWidth = Math.max(34, Math.min(52, Math.floor(windowWidth * 0.3)));
    const requested = sizeOverride && sizeOverride > 0 ? sizeOverride : defaultWidth;
    const maxSafe = Math.max(24, Math.floor(windowWidth * 0.45));
    return {
      direction: "right",
      splitFlag: "-h",
      sizeCells: Math.max(24, Math.min(requested, maxSafe)),
    };
  }

  const defaultHeight = Math.max(9, Math.min(16, Math.floor(windowHeight * 0.3)));
  const requested = sizeOverride && sizeOverride > 0 ? sizeOverride : defaultHeight;
  const maxSafe = Math.max(7, Math.floor(windowHeight * 0.45));
  return {
    direction: "bottom",
    splitFlag: "-v",
    sizeCells: Math.max(7, Math.min(requested, maxSafe)),
  };
}

/**
 * Pure predicate deciding whether an open HUD pane should autoclose once a turn
 * settles. Never autoclose while a turn is running, an approval is pending, or
 * the user has typed unsent text in the mini-composer.
 */
export function shouldAutocloseHud(
  policy: HudAutoclosePolicy,
  snapshot: DaemonSnapshot,
  composerHasDraft: boolean,
): boolean {
  if (policy === "never") return false;
  if (composerHasDraft) return false;
  if (snapshot.status === "running") return false;
  if (snapshot.pendingApprovals.length > 0) return false;
  if (policy === "idle") return true;

  // policy === "done": stay open while any open todo remains
  const hasOpenTodos = snapshot.todoPhases.some((phase) =>
    phase.tasks.some((task) => !isClosedTodo(task)),
  );
  return !hasOpenTodos;
}

/**
 * Pure predicate deciding whether `auto` HUD mode should open the docked pane
 * during a turn (either todos appeared, subagents spawned, an approval parked,
 * or elapsed turn time crossed the threshold).
 */
export function shouldAutoOpenHud(
  policy: HudAutoOpenPolicy,
  snapshot: DaemonSnapshot,
  elapsedMs: number,
  delayMs = 1500,
): boolean {
  if (policy === "off") return false;
  if (policy === "always") return true;
  if (snapshot.todoTotal > 0) return true;
  if (snapshot.pendingApprovals.length > 0) return true;
  if (snapshot.subagents.some((s) => s.status === "running")) return true;
  return snapshot.status === "running" && elapsedMs >= delayMs;
}

function runTmux(args: string[], env: Record<string, string | undefined> = process.env): { ok: boolean; stdout: string } {
  const res = spawnSync("tmux", args, {
    encoding: "utf8",
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return {
    ok: res.status === 0,
    stdout: (res.stdout || "").trim(),
  };
}

export function findExistingHudPane(
  shellPid: number,
  ownerPaneId?: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (!isInsideTmux(env)) return null;
  const target = ownerPaneId || env.TMUX_PANE;
  const listArgs = ["list-panes"];
  if (target) listArgs.push("-t", target);
  listArgs.push("-F", `#{pane_id}\t#{${HUD_SHELL_OPTION}}`);
  const res = runTmux(listArgs, env);
  if (!res.ok || !res.stdout) return null;
  const expected = String(shellPid);
  for (const line of res.stdout.split("\n")) {
    const [paneId, tag] = line.split("\t");
    if (paneId && tag === expected) {
      return paneId.trim();
    }
  }
  return null;
}

export function isHudPaneAlive(
  paneId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!paneId || !isInsideTmux(env)) return false;
  const res = runTmux(["display-message", "-p", "-t", paneId, "#{pane_id}"], env);
  return res.ok && res.stdout === paneId;
}

function getWindowDimensions(
  targetPane: string,
  env: Record<string, string | undefined> = process.env,
): { width: number; height: number } {
  const res = runTmux(
    ["display-message", "-p", "-t", targetPane, "#{window_width} #{window_height}"],
    env,
  );
  if (res.ok && res.stdout) {
    const [wRaw, hRaw] = res.stdout.split(/\s+/);
    const width = Number.parseInt(wRaw || "", 10);
    const height = Number.parseInt(hRaw || "", 10);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width, height };
    }
  }
  return { width: 140, height: 40 };
}

export function buildHudCommand(opts: HudOpenOptions): string[] {
  const hudEntry = fileURLToPath(new URL("../hud/hud.ts", import.meta.url));
  const cmd = ["bun", hudEntry, "--shell-pid", String(opts.shellPid)];
  if (opts.socketPath) cmd.push("--socket", opts.socketPath);
  if (opts.ownerPaneId) cmd.push("--owner-pane", opts.ownerPaneId);
  if (opts.streamMode) cmd.push("--stream");
  if (opts.autoclose) cmd.push("--autoclose", opts.autoclose);
  return cmd;
}

/**
 * Ensures a single docked non-focus-stealing tmux HUD pane exists for `shellPid`.
 * Returns the tmux pane ID (e.g. `%42`) or `null` if not in tmux or split failed.
 */
export function ensureHudPane(opts: HudOpenOptions): string | null {
  const env = opts.env || process.env;
  if (!isInsideTmux(env)) return null;

  const ownerPane = opts.ownerPaneId || env.TMUX_PANE!;
  const existing = findExistingHudPane(opts.shellPid, ownerPane, env);
  if (existing) return existing;

  const dims = getWindowDimensions(ownerPane, env);
  const pos = opts.position || normalizeHudPosition(env.OMP_ZSH_HUD_POSITION);
  const sizeOverride =
    opts.sizeOverride ??
    (env.OMP_ZSH_HUD_SIZE ? Number.parseInt(env.OMP_ZSH_HUD_SIZE, 10) || undefined : undefined);
  const plan = chooseHudSplit(dims.width, dims.height, pos, sizeOverride);
  const hudCmd = buildHudCommand({ ...opts, ownerPaneId: ownerPane });

  // `-d` keeps focus in the user's Zsh pane; `-P -F #{pane_id}` prints the created pane ID
  const splitArgs = [
    "split-window",
    "-d",
    plan.splitFlag,
    "-l",
    String(plan.sizeCells),
    "-t",
    ownerPane,
    "-P",
    "-F",
    "#{pane_id}",
    "--",
    ...hudCmd,
  ];
  const res = runTmux(splitArgs, env);
  if (!res.ok || !res.stdout) return null;

  const paneId = res.stdout.split("\n")[0].trim();
  if (!paneId) return null;

  // Tag the pane so we can discover/reuse it deterministically
  runTmux(["set-option", "-p", "-t", paneId, HUD_SHELL_OPTION, String(opts.shellPid)], env);
  runTmux(["set-option", "-p", "-t", paneId, HUD_OWNER_OPTION, ownerPane], env);
  return paneId;
}

export function focusHudPane(
  shellPid: number,
  knownPaneId?: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!isInsideTmux(env)) return false;
  const paneId =
    (knownPaneId && isHudPaneAlive(knownPaneId, env) ? knownPaneId : null) ||
    findExistingHudPane(shellPid, env.TMUX_PANE, env);
  if (!paneId) return false;
  return runTmux(["select-pane", "-t", paneId], env).ok;
}

export function focusOwnerPane(
  ownerPaneId?: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!ownerPaneId || !isInsideTmux(env)) return false;
  return runTmux(["select-pane", "-t", ownerPaneId], env).ok;
}

export function closeHudPane(
  shellPid: number,
  knownPaneId?: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!isInsideTmux(env)) return false;
  const paneId =
    (knownPaneId && isHudPaneAlive(knownPaneId, env) ? knownPaneId : null) ||
    findExistingHudPane(shellPid, env.TMUX_PANE, env);
  if (!paneId) return false;
  return runTmux(["kill-pane", "-t", paneId], env).ok;
}
