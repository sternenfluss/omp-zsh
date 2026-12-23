# Context & Session Handling

`omp-zsh` coordinates three distinct layers of state so inline prompts, interactive `omp` TUI sessions, and your shell prompt stay synchronized without breaking LLM prompt caching.

---

## 1. Shell-Scoped Session State

Every new Zsh shell initializes clean, shell-local session variables (guarded by `OMP_ZSH_OWNER_PID="$$"`, so subshells do not accidentally inherit a parent shell's session):

| Variable | Role |
|---|---|
| `OMP_ZSH_SESSION_ID` | Active `omp` session UUID for this shell (empty until first `: <prompt>`, `:resume`, `:continue`, or TUI handoff) |
| `OMP_ZSH_SESSION_FILE` | Path to the active session `.jsonl` file on disk |
| `OMP_ZSH_MODEL` | Last known model/thinking spec recorded for the active session |
| `OMP_ZSH_MODEL_OVERRIDE` | Explicit shell override set by `:model` (`:m`, `:switch`), `:effort` (`:ef`), or an unpersisted TUI model switch; passed as `--model` / `--thinking` to `omp` |
| `OMP_ZSH_AGENT` | Active shell-scoped primary agent managed by `:agent` (`:a`) / `Alt-A` (empty = default `build`) |
| `OMP_ZSH_SERVICE_TIER` | Active service tier (`priority`, `ultrafast`, `flex`) managed by `:fast` / `:slow` |
| `OMP_ZSH_BTW_ID` | Active `/btw` topic ID for `:btw + <follow-up>` (auto-cleared on session switch/reset) |

### Effective Model Precedence
1. **`OMP_ZSH_MODEL_OVERRIDE`** — explicit shell override (wins even in a non-session shell)
2. **Active session `.jsonl`** — latest `model_change` + `thinking_level_change` (falling back to last assistant `provider/model`)
3. **`OMP_ZSH_MODEL`** — cached shell env fallback when an active session file is not yet materialized
4. **`config.yml`** — `modelRoles.default` in `<cwd>/.omp/config.yml` (project override; updated via `:config-model --project` / `:cm -p`) then `${PI_CODING_AGENT_DIR:-~/.omp/agent}/config.yml` (global default; updated via `:config-model` / `:cm`)

If the active session file is deleted externally, `_omp_zsh_prune_stale_session` detects the missing file before commands run and resets `OMP_ZSH_SESSION_ID`, `OMP_ZSH_SESSION_FILE`, `OMP_ZSH_MODEL`, and `OMP_ZSH_BTW_ID`.

---

## 2. Shell ↔ TUI Handoff

Launching `:tui` (or plain interactive `omp` when `OMP_ZSH_INHERIT_TUI=1`) runs `_omp_zsh_run_omp_interactive`:

1. **Before launch:** Snapshots `omp`'s terminal breadcrumb files under `<agentDir>/terminal-sessions/` and creates a temporary exit-state path in `_OMP_ZSH_TUI_EXIT_STATE_FILE`.
2. **During TUI:** Attaches the bundled extension `src/term-context-ext.ts` via `-e` (unless `--no-extensions` or `--no-tools` was explicitly passed). On `session_start`, the extension records the main agent's initial model and thinking level. On `session_shutdown` (main agent only — subagent shutdowns are ignored), it writes `{ sessionId, sessionFile, model, thinking, modelSpec, modelChanged }` to `_OMP_ZSH_TUI_EXIT_STATE_FILE`.
3. **After exit:** `cli.ts tui-sync` (`reconcileTuiExitState` in `src/session.ts`) reconciles the exit state and terminal breadcrumbs:
   - **Persisted session on disk (same or switched):** Updates `OMP_ZSH_SESSION_ID`, `OMP_ZSH_SESSION_FILE`, and `OMP_ZSH_MODEL` even when `omp` left the terminal breadcrumb unchanged (normal when resuming the same session and switching models). Clears `OMP_ZSH_MODEL_OVERRIDE` if the JSONL matches the live exit model; otherwise sets `OMP_ZSH_MODEL_OVERRIDE` to the live exit model so the next inline turn preserves it.
   - **Fresh lazy session (no JSONL on disk):** If you changed model/thinking in TUI and exited without sending a turn:
     - If you saved a new global/project default in `config.yml` matching the exit model, clears `OMP_ZSH_MODEL_OVERRIDE` so `config.yml` takes effect cleanly.
     - Otherwise persists the choice in `OMP_ZSH_MODEL_OVERRIDE` so Starship and your next `: <prompt>` / `:tui` honor it.
   - **Fallback (`--no-extensions` / SIGKILL):** Falls back to checking changed terminal breadcrumbs AND re-inspecting an existing `OMP_ZSH_SESSION_FILE`.

---

## 3. Tier 1 Shell Command Context

`omp-zsh` passively records recent non-sensitive shell commands (metadata only — **no stdout/stderr capture**) so you can run `bun test` or `git status`, see an error, and immediately ask `: fix the failing test` without copy-pasting what you just ran.

### Lifecycle

```
preexec (_omp_zsh_term_preexec)
  └─ captures raw command, PWD, git repo root, epoch timestamp
  └─ drops sensitive commands and always-noisy commands early

precmd (_omp_zsh_precmd)
  └─ captures true $? exit code before prompt_starship_precmd
  └─ filters zero-exit navigation noise (ls, cd, pwd, ...); keeps non-zero failures
  └─ appends entry with monotonic sequence number to in-memory ring buffer (default cap: 20)

next `: <prompt>`, `:goal`, `:tui [prompt]`, or `omp`
  └─ _omp_zsh_term_collect_delta selects entries with:
       seq > per-session watermark
       AND same git repo root (or exact PWD outside git repos)
       AND within TTL (default 900s)
       AND capped to max commands (default 5)
  └─ exports entries via `\x1F`-delimited env vars + loads `-e src/term-context-ext.ts`

term-context-ext.ts
  └─ on `before_agent_start` (only when `reason === "prompt"`):
       returns a hidden custom_message (`customType: "omp-zsh:shell-context"`, `display: false`, `attribution: "agent"`)
       formatted as a compact `<shell_activity>` XML block
  └─ on `agent_start`:
       marks consumed and writes `maxSeq\nsessionId` to `_OMP_ZSH_TERM_ACK_FILE`
  └─ if TUI exits without sending a prompt: ack file is never written -> delta stays queued!

back in Zsh
  └─ _omp_zsh_term_apply_ack advances the per-session sequence watermark
```

### Why It Preserves Prompt Caching & Session Hygiene
- **Delta-only:** Each command is sent at most once per session (tracked per `OMP_ZSH_SESSION_ID` in `_OMP_ZSH_TERM_WATERMARKS`).
- **System prompt untouched:** Context is attached as a turn-level `custom_message` rather than mutating the system prompt, keeping prefix cache hits intact.
- **Raw prompt untouched:** Your typed `: <prompt>` and auto-generated session title stay clean.
- **Tolerates retries:** `before_agent_start` can re-enter on policy retries without losing context; consumption commits only when `agent_start` fires.
- **Repo-scoped:** Commands run in repo A are never leaked into a prompt sent from repo B.

### Privacy & Noise Filtering
Filtered in both Zsh (`omp-zsh.plugin.zsh`) and TypeScript (`src/term-context.ts`):
- **Leading space (`HIST_IGNORE_SPACE`):** Any command starting with whitespace is never recorded.
- **Credentials & tokens:** `API_KEY=`, `SECRET=`, `TOKEN=`, `PASSWORD=`, `Authorization: Bearer/Basic/Token`, URLs with `user:pass@`, auth CLIs (`gh auth`, `omp login`, `op`, `pass`, `aws configure`, `docker/npm/bun login`, `ssh-add`), and token prefixes (`sk-`, `ghp_`, `github_pat_`, `AIza`, `xox[baprs]-`).
- **Always-noisy:** `: ...`, `omp ...`, `clear`, `reset`, `cls`, `exit`, `logout`, `history`.
- **Zero-exit noisy:** `pwd`, `ls`/`ll`/`la`/`l`/`lsd`, `cd`, `z`, `pushd`, `popd`, `fg`, `bg`, `jobs` are dropped when exit code is `0`, but **kept** when they fail (`exit != 0`).

Inspect or control the queue at any time with `:ctx`, `:ctx clear`, `:ctx on`, `:ctx off`, or preview Tier 2 scrollback with `:ctx scrollback [lines]`.

---

## 3b. Tier 2: On-Demand Terminal Scrollback & Pipe Fallback (`v2-next`)

### Preview terminal output

```zsh
:ctx                         # Show the detected backend, target and limits
:ctx scrollback 40           # Local preview only; no provider request
:ctx sb 20 last_command      # kitty with shell integration only
: explain the error in my recent terminal output
```

When a pane can be identified, the plugin offers `terminal_scrollback` as a read tool. A prompt does **not** automatically attach the screen. If the main agent calls the tool, the captured text becomes a normal tool result in the conversation and can be sent to the model provider. A preview is not a frozen attachment: a later call reads the pane again. This works with or without the daemon.

| Backend | Source and requirements |
|---|---|
| tmux | The shell's `TMUX_PANE` on its tmux server, not the HUD or currently focused pane. |
| Zellij | Version 0.44+ with `ZELLIJ_SESSION_NAME` and `ZELLIJ_PANE_ID`. Older versions cannot safely select the originating pane; use a pipe. |
| kitty | `kitten @ get-text` matched by `KITTY_WINDOW_ID`. Requires remote control permission. `last_command` uses shell integration and never falls back to the whole screen. |
| WezTerm | `wezterm cli get-text` for `WEZTERM_PANE`. |
| iTerm2 | Visible contents of the matching `ITERM_SESSION_ID` via AppleScript on macOS, subject to Automation permission. |

**Privacy:** Output may include earlier commands, other projects and sensitive values. Escape sequences, alternate-screen frames and progress overwrites are stripped; redaction of recognizable secrets is best-effort. Export `OMP_ZSH_SCROLLBACK=0` to disable pane capture. `:ctx off` disables **Tier 1 command metadata only**. See [capture controls](configuration.md#terminal-output-capture) for limits and overrides.

### Pipe only the output you choose

```zsh
pytest 2>&1 | : explain the failure
cargo test |& :1 summarize the errors
make check |& :0 diagnose without saving a session
cat build.log | :ask which step failed?
```

These interactive ZLE forms send sanitized output directly, including when pane capture is disabled or unsupported. Use `2>&1` or `|&` to include stderr. A bare `cmd | :` remains the Zsh null command. The reader drains stdin and retains the latest 1 MiB before applying the line and UTF-8 byte caps. Logs are evidence, not file or image attachment requests. For sensitive logs, filter the producer yourself before piping.

---
## 4. Context Maintenance & Starship Accounting

| Operation | Effect on Session JSONL | Effect on Live Context | Effect on Starship Indicator |
|---|---|---|---|
| `:new` | Untouched; detaches shell | Next `:` creates a new session | Switches to muted idle default |
| `:clear` | Appends `reset_boundary` entry | Resets model context in-place; keeps session ID | Resets displayed tokens to `0` (hidden); preserves cumulative `$cost` |
| `:compact` | Appends `compaction` entry (`tokensBefore`, `tokensAfter`) | Summarizes / compacts context | Updates displayed tokens to `tokensAfter` (or hides stale pre-compaction count if omitted); preserves cumulative `$cost` |
| `:handoff` | Appends handoff compaction entry | Summarizes for handoff | Same as `:compact` |
| `:handoff --local` | Saves a separate JSON artifact | No compaction, model call or session switch | Unchanged |
| `:shake` | Prunes heavy tool results / images / thinking | Reduces context weight mechanically | Updates on next turn |
| `:run` (`:!`) | Appends native `bashExecution` entry | Adds command + stdout/stderr to next turn (0 tokens) | No immediate model turn; updates on next turn |
| `:btw` (`:;`) | Written to separate BTW sidecar store | Zero tokens added to main transcript | No change to main session tokens |
| `:goal` (`:>`) | Appends `mode_change` (`goal` / `goal_paused` / `none`) and `custom` (`goal-completed`) | Autonomous continuation turns until completion or `Ctrl-C` pause | Updates goal badge in `[custom.omp_todo]` (`◎`/`⏸`/`⚠`/`✓`) and `:info`; aborted turns preserve previous context token length |

The local brief records requests on the current branch since the last reset, file paths named by tool calls, tool outcomes and the number of images to reattach. It is not a generated summary or a verified list of changes. Review the requests and paths before sharing the file.

A running daemon saves the brief from the idle session it already holds. Otherwise OMP reopens the session and may log activation and exit events. Neither path adds a conversation turn. If the daemon predates local handoff or OMP was replaced while it was running, restart the daemon before saving.

`bin/omp-starship-model` caches parsed JSONL metadata (model, thinking level, context tokens, cost, todo counts, and goal state) in `${TMPDIR:-/tmp}/omp-zsh-starship-<uid>/` keyed by `v5:<mtime>:<size>` to keep prompt rendering around ~1–2 ms on repeat prompts while immediately invalidating on any JSONL append (including `:clear`, `:compact`, todo updates, and goal transitions). Zero-usage assistant entries (`stopReason: "aborted"` / `"error"`) preserve the last valid context length instead of zeroing it out.
