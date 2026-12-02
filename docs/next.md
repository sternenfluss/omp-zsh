# `v2-next` Features Guide — `omp-zshd`, Live Todo HUD & Mid-Turn Commandline

This guide documents installation, daily usage, and implementation details for features shipped on the **`v2-next`** development track (starting with **Next M1**). For the long-term roadmap (`M2`–`M4`), see [docs/next-plan.md](next-plan.md).

---

## 1. Installing or Upgrading to `v2-next`

You can run `v2-next` either **side-by-side** (leaving your `master` / `v1.x` install completely untouched) or by **upgrading your existing mainline install** in place.

### Option A: Side-by-Side Install (Keep `master` / `v1.x` Intact)

```sh
curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/v2-next/install.sh \
  | sh -s -- --next --side-by-side
```

What `--side-by-side` does:
- Clones `v2-next` into `${XDG_DATA_HOME:-~/.local/share}/omp-zsh-next` (leaves `~/.local/share/omp-zsh` untouched).
- Symlinks `~/.local/bin/omp-zsh-next` only (leaves `~/.local/bin/omp-zsh` and `~/.local/bin/omp-starship-model` untouched).
- Leaves `~/.zshrc` and `~/.config/starship.toml` completely unmodified.

Activate `v2-next` in a single shell whenever you want to test it:

```zsh
eval "$(omp-zsh-next init)"
export OMP_ZSH_DAEMON=1
```

`omp-zsh-next init` prepends `~/.local/share/omp-zsh-next/bin` ahead of `$PATH` in that shell only, so both `omp-zsh` and Starship's `omp-starship-model` resolve to the `v2-next` checkout without affecting any other open shell.

Manage your side-by-side install independently:

```sh
omp-zsh-next --version    # prints next(<short-sha>)
omp-zsh-next update       # pull latest v2-next commits
omp-zsh-next doctor       # check branch, commit, tmux, and daemon files
omp-zsh-next uninstall    # removes ~/.local/share/omp-zsh-next & omp-zsh-next symlink only
```

From a local `v2-next` checkout, you can also link side-by-side:

```sh
./install.sh --link --side-by-side
```

### Option B: Upgrade an Existing Mainline Install In Place

From any existing `v1.x` (`master`) git installation:

```sh
omp-zsh update --ref v2-next
exec zsh
```

Once on `v2-next`, shorthand channel switches are built into `omp-zsh update`:

```sh
omp-zsh update --next             # track & pull latest v2-next
omp-zsh update --stable           # switch back to master mainline (alias: --mainline)
omp-zsh update --version latest   # switch to the highest vX.Y.Z release tag
```

### Option C: Fresh `v2-next` Install or Bun Global

```sh
# Fresh default install tracking v2-next
curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/v2-next/install.sh | sh -s -- --next

# Bun global package
bun add -g github:sternenfluss/omp-zsh#v2-next
```

---

## 2. Enabling & Execution Modes

`omp-zshd` is opt-in so plain shells remain zero-daemon:

```zsh
export OMP_ZSH_DAEMON=1    # or OMP_ZSH_NEXT=1 (set OMP_ZSH_DAEMON=0 to explicitly disable)
```

Starting `:daemon start` or `:hud open` also enables the daemon for the current shell automatically. You can toggle all M1 preferences interactively in `:settings omp-zsh`.

| `OMP_ZSH_EXEC_MODE` | Where It Runs | Behavior |
|---|---|---|
| `hybrid` *(default in `tmux`)* | Inside `tmux` | Main Zsh pane keeps linear conversation scrollback + right-aligned live reminder bar (`todo · Alt-B detach · Alt-I HUD`). A non-focus-stealing docked `tmux` HUD pane opens automatically per `OMP_ZSH_TMUX_TODO`. Press `Alt-B` anytime to detach to a free Zsh prompt while the turn keeps running. |
| `split` | Inside `tmux` | Submits the prompt to `omp-zshd`, opens the docked `tmux` HUD pane with `--stream` output + todos + mini-composer, and returns your main Zsh prompt immediately (<50 ms). |
| `inline` *(default outside `tmux`)* | Any terminal | Streams in the main pane with inline todo progress lines, right-aligned reminder bar (`Alt-B detach · Alt-I steer`), `Alt-I` inline mid-turn steer prompt (`+ ` queue, `; ` btw), and `Alt-B` detach. |

### HUD Auto-Open & Autoclose Policy

| Variable | Default | Options & Behavior |
|---|---|---|
| `OMP_ZSH_TMUX_TODO` | `auto` | `auto`: lazily opens the HUD pane when todos appear, subagents start, approvals park, or a turn runs past `OMP_ZSH_TMUX_AUTO_DELAY_MS` (default `1500` ms). `always`: opens immediately on turn start. `off`: manual `:hud open` only. |
| `OMP_ZSH_TMUX_TODO_AUTOCLOSE` | `done` | `done`: stays open while any open todo, parked approval, running turn, or unsent composer draft exists; closes gracefully (`OMP_ZSH_TMUX_AUTOCLOSE_MS`, default `6000` ms) after idle with no open todos. `idle`: closes after turn settles (unless draft/approval active). `never`: stays open until closed manually or shell exits. |
| `OMP_ZSH_HUD_POSITION` | `auto` | `auto`: right split (`-h`) when `tmux` window width ≥ 130 cols, bottom split (`-v`) otherwise. `right` or `bottom` forces direction. |
| `OMP_ZSH_HUD_SIZE` | auto | Explicit HUD width (columns for `right`) or height (lines for `bottom`). |
| `OMP_ZSH_HUD_FOCUS_KEY` | `^[i` (`Alt-I`) | ZLE keybinding to focus/open the HUD pane from the Zsh prompt (also binds CSI-u & `modifyOtherKeys` variants automatically). |

---

## 3. Daily Usage & Keybindings

### Mid-Turn & Daemon Commands

| Command | Action |
|---|---|
| `: <msg>` *(while turn is running)* | Automatically steers the active turn in `omp-zshd` (instead of spawning a competing process) |
| `:steer <msg>` *(alias `:st`)* | Explicitly steer an active turn mid-flight (supports `@image` attachments) |
| `:queue <msg>` *(aliases `:q`, `:follow-up`)* | Queue a follow-up message to run after the active turn settles |
| `:btw <question>` *(alias `:;`)* | While a turn is running in `omp-zshd`, streams an off-transcript side answer concurrently over the resident RPC connection |
| `:abort` *(alias `:stop`)* | Cooperatively abort the active turn in `omp-zshd` |
| `:watch` *(alias `:w`)* | Re-attach to a detached or `split`-mode running turn with event replay (`Alt-B` detaches again) |
| `:approve` *(alias `:ap`)* | Claim and answer parked `extension_ui_request` tool approvals from the shell |
| `:hud [open\|close\|toggle\|focus\|status]` | Open, close, toggle, focus, or inspect the docked `tmux` HUD pane |
| `:daemon [status\|start\|stop\|restart]` | Inspect or control the per-shell `omp-zshd` supervisor |
| `:hub list\|steer <id> <msg>\|cancel <id>` | Query, steer, or cancel live subagents over `omp-zshd` (bare `:hub` still opens persisted transcript `fzf` browser) |

### Keybindings

**During foreground streaming (`hybrid` / `inline` / `:watch`):**
Supports legacy `ESC` Meta, CSI-u (Kitty keyboard protocol), and xterm `modifyOtherKeys`.
- **`Alt-B`** — Detach cleanly to a free Zsh prompt without stopping the turn (`Ctrl-B` is never touched so `tmux` prefix works normally; `Ctrl-S` is never touched to avoid PTY `IXON`/`XOFF`).
- **`Alt-I`** — Focus (and open if closed) the `tmux` HUD pane in `hybrid` mode, or open an inline one-line `steer>` prompt (`+ ` queues follow-up, `; ` sends `/btw`, `Esc` cancels) outside `tmux`.
- **`Ctrl-C`** — First press sends cooperative `abort`; second press detaches immediately (exit `130`).

**Inside the docked `tmux` HUD pane (`src/hud/hud.ts`):**
- **`Enter`** — Submit composer text (in `[steer]` mode: steers while running or starts a new turn when idle; supports quick prefixes `+ <msg>` to queue and `; <q>` for `/btw`).
- **`Tab`** — Cycle composer mode: `[steer]` → `[queue]` → `[btw]`.
- **`Ctrl-T`** — Toggle walking-viewport compact todos vs full expanded todo list.
- **`Ctrl-P`** — Promote oldest queued follow-up message to steering.
- **`Ctrl-K`** — Pop newest removable queued message (`followUp`, or non-live `steering`).
- **`Ctrl-A`** — Claim and answer the oldest parked approval directly in the HUD pane (or `Home` when no approvals are pending).
- **`Ctrl-X`** — Abort active turn.
- **`Alt-←` / `Alt-B` / `Esc` (when empty)** — Return focus to the main Zsh pane.
- **`Ctrl-D` (when empty) / `Ctrl-C`** — Close the HUD pane (leaves `omp-zshd` running).

### Starship Prompt Badges

When `omp-zshd` is active for the current shell, `bin/omp-starship-model` reads the atomic `shell-<pid>.status` file (~0.2 ms, zero forks) and surfaces:
- `⟳` (cyan) — detached background turn running (`⟳ ⚡N` when `N` subagents are active)
- `⚠ approve` (bold red) — one or more tool approvals parked; run `:approve` or press `Ctrl-A` in the HUD
- Live `☐ done/total` todo counts even before JSONL flushes to disk

---

## 4. Implementation & Architecture (M1)

All `v2-next` subsystems live in isolated directories (`src/daemon/`, `src/tmux/`, `src/hud/`) to keep merges from `master` low-conflict.

```mermaid
flowchart LR
    Zsh["Zsh Shell (omp-zsh.plugin.zsh)<br/>:submit · :steer · :queue · :watch · :approve · :tui"]
    Attach["Attach Client (src/daemon/client.ts)<br/>StreamingMarkdown · Right-aligned bar · Alt-B/Alt-I"]
    HUD["tmux HUD Pane (src/hud/hud.ts)<br/>Live Todos · Subagents · Queue · Mini-Composer"]
    Starship["Starship (bin/omp-starship-model)<br/>~0.2 ms POSIX read of .status"]

    subgraph Daemon["Per-Shell Supervisor (src/daemon/server.ts — omp-zshd)"]
        Sock["Unix Socket<br/>shell-&lt;pid&gt;.sock"]
        State["DaemonStateStore<br/>src/daemon/state.ts"]
        Broker["Single-Owner UiBroker<br/>src/daemon/ui-broker.ts"]
        StatusFile["Atomic shell-&lt;pid&gt;.status"]
    end

    Omp["Resident omp --mode rpc<br/>(--resume &lt;id&gt;, protocol v2)"]

    Zsh --> Attach
    Attach <--> Sock
    HUD <--> Sock
    Sock <--> State
    Sock <--> Broker
    State --> StatusFile
    Broker --> StatusFile
    StatusFile -.-> Starship
    Daemon <--> Omp
```

### Module Breakdown

| File | Responsibility |
|---|---|
| `src/daemon/protocol.ts` | NDJSON client/server frame types, `$XDG_RUNTIME_DIR/omp-zsh/shell-<pid>.{sock,status,log}` path resolution, flat `key=value` `.status` serializer/parser, and `computeSpawnSignature()` |
| `src/daemon/state.ts` | Pure state projection (`DaemonStateStore`) for `get_state`, `todo` `TodoToolDetails`, `queue_update`, `subagent_lifecycle`/`subagent_progress`, `message_update`, `btw_delta`/`btw_record`, `prompt_result`, `session_settled`, replay ring buffer (250 frames), plus upstream-parity `todoMatchesAnyDescription()` and `selectCollapsedTodos()` |
| `src/daemon/ui-broker.ts` | Single-owner `UiBroker` ensuring at most one client owns `/dev/tty` for any interactive `extension_ui_request`; automatically releases claims back to `parked` and rebroadcasts if the claiming client detaches or disconnects |
| `src/daemon/server.ts` | Per-shell Bun Unix-socket supervisor (`OmpZshDaemon`): owns resident `omp --mode rpc`, drains initial `get_state` before returning from spawn (preventing startup `running` → `idle` races), reuses warm processes across matching `computeSpawnSignature()` turns, enforces `:tui` `release_lease`/`acquire_lease` handoff, reaps itself within 5 s if parent shell PID exits, and deletes `.sock`/`.status` on shutdown |
| `src/daemon/client.ts` | Reusable `DaemonConnection` + CLI entrypoint (`submit`, `watch`, `steer`, `queue`, `abort`, `btw`, `approve`, `hud`, `release-lease`, `acquire-lease`, `sync-session`, `subagents`, `start`/`stop`/`status`), `parseMidTurnKey()` (legacy/CSI-u/`modifyOtherKeys`), `formatStatusBarLine()` (right-aligned, narrow-safe footer), and `AttachSpinner` with partial-line suspend guard |
| `src/tmux/layout.ts` | Pure split planner (`chooseHudSplit`), `shouldAutoOpenHud()` / `shouldAutocloseHud()`, pane discovery/reuse via `@omp_zsh_hud_shell`, non-focus-stealing `split-window -d`, and pane focus/close helpers |
| `src/hud/render.ts` | Pure ANSI frame builder (`renderHudLines`, `buildHudScreenBuffer`) for header, approval alert banner, phase-grouped walking-viewport todos with subagent glow (`⚡`), queue chips, subagent list, `/btw` preview, split stream tail, and pinned bottom mini-composer |
| `src/hud/hud.ts` | Interactive alternate-screen terminal HUD connecting to `omp-zshd` over Unix socket with debounced redraw, `SIGWINCH` resize handling, raw-mode composer + shortcuts, in-pane approval modal (`Ctrl-A`), and autoclose grace timer |
| `src/next/scrollback.ts` | Tier 2 pull-based terminal scrollback capture (`tmux`, `zellij`, `kitty`, `wezterm`, macOS `iTerm2`), alt-screen/ANSI/CR stripping, in-place secret scrubbing, line/byte tail capping, and `sanitize-pipe` CLI for `cmd 2>&1 \| : <prompt>` fallback |
| `src/term-context-ext.ts` | Bundled `omp -e` extension: Tier 1 `<shell_activity>` injection + Tier 2 `terminal_scrollback` tool registration (`approval: "read"`, `loadMode: "essential"`) when a backend is detected |

### Oneshot Modes & Tier 2 Scrollback (`v2-next`)
- **`:1 <prompt>`** (`:once`, `:oneshot`) runs a stateless isolated turn in a new saved session without changing `OMP_ZSH_SESSION_ID` or colliding with a background `omp-zshd` turn; `:continue` (`:c`) / `:continue -` (`:c -`) / `:resume <id>` resumes it anytime.
- **`:0 <prompt>`** (`:tmp`, `:temp`, `:ephemeral`) runs ephemerally with `omp --no-session` so nothing is saved to disk.
- **`terminal_scrollback` & `cmd 2>&1 | : <prompt>`:** Pull-based scrollback tool across `tmux`/`zellij`/`kitty`/`wezterm`/`iTerm2` plus ZLE pipe fallback (`:ctx scrollback` previews sanitized output; configure via `OMP_ZSH_SCROLLBACK`, `OMP_ZSH_SCROLLBACK_MAX_LINES`, `OMP_ZSH_SCROLLBACK_MAX_BYTES`).

### Key Invariants
1. **Zero overhead on plain shells:** Without `OMP_ZSH_DAEMON=1` / `OMP_ZSH_NEXT=1` or an active `shell-$$.sock`, Zsh dispatches directly to `src/runner.ts` and `bin/omp-starship-model` skips daemon parsing after a single `[ -f ... ]` stat.
2. **No `running` → `idle` race on cold spawn:** `spawnOmpChild()` drains initial `get_state` before `submit` marks `status = "running"`, and `DaemonStateStore` refuses `get_state` `isStreaming: false` transitions while `activePromptId` is active.
3. **Clean `:tui` session lease handoff:** `_omp_zsh_run_omp_interactive` calls `release-lease` before launching `omp` TUI (aborting cleanly if a background turn is still running) and `acquire-lease` on exit so JSONL writes never race.
4. **Clean terminal output & zero scrollback corruption:** No DECSTBM scroll regions; `AttachSpinner` suspends whenever stdout lacks a trailing newline, clears its line before writing stdout/stderr, and redraws underneath line-buffered Markdown output.
5. **Async prompt ACK resilience (`omp v19.4.1+`):** `OmpZshDaemon` tracks `prompt`/`abort_and_prompt` ACKs asynchronously (`pendingPromptAcks`) and ignores stale `session_settled` frames from prior autonomous turns while an explicit `activePromptId` awaits its `prompt_result`.
