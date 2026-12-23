# Inline Command Reference

All `omp-zsh` commands start with `:` at the beginning of a Zsh command line:

- **Meta-commands** come directly after `:` with no space (`:model`, `:sessions`).
- **Single-symbol shortcuts** (`:>` goal, `:;` btw, `:?` suggest, `:+` tui, `:!` run) accept their argument/prompt with or without a space after the symbol (e.g. `:>Example goal.` or `:> Example goal.`, `:?list large files` or `:? list large files`, `:;what is this?`, `:+fix tests`).
- **Natural-language prompts** require at least one space after `:` (`: explain this error`, `: /review #123`).
- **Escape hatch:** prefix with a leading space (` : ...`) to invoke Zsh's builtin `:` directly without interception.

---

## Prompts & TUI

| Command | Action |
|---|---|
| `: <prompt>` | Send prompt inline over `omp --mode rpc`. Starts a fresh session on first use in a shell and resumes it on subsequent turns. Supports `@file` references and `@image.{png,jpg,jpeg,webp,gif}` attachments. |
| `:1 <prompt>` *(aliases `:once`, `:oneshot`)* | Run a one-shot prompt or task in a **new isolated saved session** without changing your shell's active session (or touching a running `omp-zshd` session). Saves the session so `:continue` (`:c`), `:continue -` (`:c -`), or `:resume <id>` can jump into it anytime. |
| `:0 <prompt>` *(aliases `:tmp`, `:temp`, `:ephemeral`)* | Run an **ephemeral** one-shot prompt with `omp --no-session`: leaves no session file on disk and never appears in `:sessions` or `:continue`. |
| `:ask [prompt]` *(alias `:sage`)* | Read-only Q&A on the active session (`--tools read,grep,glob,web_search,lsp`). Bare `:ask` / `:sage` switches sticky `OMP_ZSH_AGENT` to `ask`. |
| `:plan [-m <model>] [prompt]` *(alias `:p`)* | Read-only implementation planning turn (`--tools read,grep,glob,find,web_search,lsp,todo`) using `modelRoles.plan` with automatic coding-model restoration. Bare `:plan` / `:p` switches sticky `OMP_ZSH_AGENT` to `plan`. |
| `:plan native [on\|off\|status\|<task>]` *(Next)* | Control OMP's resident `/plan` mode. Defaults to status. Review the full proposal before choosing **Approve and execute**, **Refine plan** or cancel. See [Planning](next.md#planning). |
| `:build [prompt]` | Bare `:build` switches sticky `OMP_ZSH_AGENT` back to default `build`; `:build <prompt>` runs a one-shot coding turn bypassing any sticky read-only agent. |
| `:architect [opts] <prompt>` *(alias `:arch`)* | 2-step Aider-style planning flow: plans read-only on `modelRoles.plan`, prompts `[y]es / [e]dit feedback / [N]o`, then implements on your coding model (or `--into <model>`). Also supports `--yolo` (`omp --plan-yolo`) and `--prewalk` (`omp --prewalk`). |
| `:suggest <desc>` *(alias `:?[desc]`)* | Generate a single runnable shell command using `modelRoles.smol` (`omp -p --no-session --no-tools`) and place it straight into your Zsh prompt buffer for review/editing before pressing Enter. |
| `:edit [initial]` *(alias `:ed`)* | Open `${VISUAL:-${EDITOR:-vi}}` on a temporary Markdown buffer (pre-filled with `[initial]` if given) and place `: <content>` onto the Zsh prompt buffer. |
| `:retry` *(alias `:r`)* | Retry the last failed turn on the active session (streams Markdown and interactive approvals through `src/runner.ts`). |
| `:ok [extra]` | Send `Ok, please go ahead and make those changes.` as an inline prompt. Appends `[extra]` after a space when provided. |
| `:init [args]` | Generate `AGENTS.md` for the current codebase (alias for `: /init [args]`). |
| `:green [args]` | Iterate on CI failures until the branch is green (alias for `: /green [args]`). |
| `:autoresearch [goal\|off\|clear]` *(alias `:ar`)* | Start, resume, disable, or clear an autonomous optimization loop (alias for `: /autoresearch [args]`). |
| `:skill:<name> [args]` | Invoke a skill command directly (alias for `: /skill:<name> [args]`; `:skill <name> [args]` also works). |
| `:paste [prompt]` | Send the clipboard as an inline prompt, optionally with your instructions. Images take precedence over text. |
| `: /<omp-cmd> [args]` | Pass prompt-expanding `omp` slash commands (`/review`, `/ratchet`, `/autoresearch`, custom `.omp/commands/*.md`, etc.) through to the active session. |
| `:goal [--budget <N\|50k>] <objective>` *(alias `:>[obj]`)* | Run a foreground autonomous goal loop over native `omp --mode rpc` (`goal.continuationModes: ["rpc"]`) with streaming Markdown, tool traces, and `/dev/tty` approvals. `Ctrl-C` cleanly pauses and saves the goal; also supports `:goal` / `:goal status`, `:goal resume`, `:goal pause`, and `:goal drop [-y]`. |
| `:tui [prompt]` *(alias `:+[prompt]`)* | Open the active shell session (and any pending `OMP_ZSH_MODEL_OVERRIDE`) in full interactive `omp` TUI, optionally sending an initial prompt. Exiting hands the active session and any model/thinking change back to the shell. |
| `omp [args]` | Wrapped interactive `omp` also hands its final session and model selection back to the shell on exit (disable plain-`omp` wrapping with `OMP_ZSH_INHERIT_TUI=0`; `:tui` always syncs). |

**Interactive approvals:** When a tool requires approval (`always-ask`, `always-ask-cached`, `write`, `tools.restrictedFolders`, critical `bash` overrides), `omp-zsh` renders the approval prompt directly on `/dev/tty` with arrow-key selection (`↑`/`↓`/`j`/`k`), `Enter` confirm, `Esc`/`Ctrl-C` cancel, and optional editor input.

**Clipboard support:** `:paste` uses `powershell.exe` on WSL, `wl-paste` on Wayland, `xclip` or `xsel` on X11, and `pngpaste`, `osascript`, or `pbpaste` on macOS, depending on what is installed. Supported images (PNG, JPEG, WebP, GIF) are attached from a temporary file that is removed after the turn. If no image is available, clipboard text is sent instead. An empty or unavailable clipboard reports an error without starting a turn.

---

## Local Checks & Session Commands

| Command | Action |
|---|---|
| `:test [cmd]` | Run a test command locally and stream its combined stdout and stderr. |
| `:lint [cmd]` | Run a lint command locally and stream its combined stdout and stderr. |
| `:run [-y] <cmd>` | Run a shell command through the active `omp` session and record its output without starting a model turn. Aliases: `:!<cmd>` and `:! <cmd>`. |

For `:test` and `:lint`, an explicit command takes precedence. If omitted, `src/local-cmd.ts` uses the exported `OMP_ZSH_TEST_CMD` or `OMP_ZSH_LINT_CMD` when set, otherwise it looks for a project check command. If no command is found, the plugin prints usage. Passing checks use zero tokens; failed checks send their exit code and bounded output to `omp` as a fix request.

`:run` requires an active session and asks for `[Y/n]` confirmation in a terminal. Use `-y` or `--yes` to skip confirmation; non-interactive calls also skip it. Output is recorded in the session as a native `bashExecution` entry. Before the command, `--` ends option parsing; flags after the command name are passed to that command. The command's exit status is returned, or `130` on cancellation and `124` on timeout.

---

## Models & Thinking Effort

| Command | Aliases | Action |
|---|---|---|
| `:model` | `:m`, `:switch` | Open interactive `fzf` picker over configured & recently used models |
| `:model --all [query]` | `:model -a [q]` | Open `fzf` picker over the full `omp` model catalog |
| `:model <spec\|query>` | `:m`, `:switch` | Set directly (`provider/model[:effort]`), set effort shorthand (`:medium`), auto-select a unique match, or open a pre-filtered `fzf` picker |
| `:model find [query]` | `:model search` | Open `fzf` picker pre-filtered with `[query]` |
| `:model list [query]` | `:model ls`, `:models` | Print configured models (add `--all` / `-a` for full catalog) |
| `:model reset` | `:model default` | Clear the shell-scoped `OMP_ZSH_MODEL_OVERRIDE` |
| `:config-model [--project] [spec\|q]` | `:cm [-p] [spec\|q]` | Persist `modelRoles.default` globally (`~/.omp/agent/config.yml`) or per-project (`--project` / `-p` -> `<cwd>/.omp/config.yml`). Supports `fzf` picker (no arg), `--all`, `:effort` shorthand, `list`, and `--project reset`. Also switches the active session immediately when run in a session. |
| `:modelpreset [list\|save\|switch\|delete] [name]` | `:preset`, `:mp` | Interactive `fzf` browser over saved `config.yml` model presets (showing role overrides + thinking in preview; `Enter`: select the preset, `Ctrl-N`: save current config, `Ctrl-D`: delete). On omp 19.6.1+, switching selects `modelPreset` without overwriting base settings and syncs the effective model; older omp versions persist the preset's role values directly for compatibility. |
| `:effort` | `:ef` | Show current active thinking effort and valid levels |
| `:effort <level>` | `:ef <level>` | Set thinking effort on the active/default model (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `persistent`, `auto`) |
| `:effort pick` | `:ef pick` | Open interactive `fzf` picker for thinking levels |
| `:effort reset` | `:ef reset`, `:effort default` | Clear `OMP_ZSH_MODEL_OVERRIDE` |
| `:fast [on\|ultra\|off\|status]` | — | Toggle fast/priority (`priority`) or ultrafast (`ultrafast`) service tier via `OMP_ZSH_SERVICE_TIER` (`--service-tier`). Shown in Starship prompt (`⚡`/`⚡⚡`) and `:info`. |
| `:slow [on\|off\|status]` | — | Toggle slow/flex (`flex`) service tier via `OMP_ZSH_SERVICE_TIER` (`--service-tier`). Shown in Starship prompt (`▽`) and `:info`. |

### `:model` & `:config-model` `fzf` Keybindings
- `Enter` — select (or save default for `:cm`) highlighted model
- `Ctrl-T` — select highlighted model, then pick a thinking-effort level
- `Ctrl-A` — reload picker with full `omp` model catalog
- `Ctrl-R` — reload picker with configured/recent models only
- `Ctrl-X` — reset (`:model` clears shell override; `:cm --project` removes project default override)

> **Scope note:** `:model` and `:effort` set `OMP_ZSH_MODEL_OVERRIDE` in the **current shell** only. Use `:config-model` / `:cm` (or `:cm --project`) to persist `modelRoles.default` across new shells (see [Configuration](./configuration.md#persistent-default-model)).

---

## Settings & Configuration

| Command | Action |
|---|---|
| `:settings [category\|query]` *(alias `:se`)* | Interactive settings browser. Uses native `omp` categories, descriptions, values and enum choices; `all` searches across categories, `internal` exposes config-only entries, `omp-zsh` contains shell preferences. |
| `:config` / `:cf` / `:settings list [--json]` | Inspect resolved configuration without opening a picker. Credentials are masked. |
| `:settings get <key>` | Inspect one setting without revealing credentials. Also available through `:config get`. |
| `:settings set <key> <value>` | Set a native key globally through `omp config set`, or an `OMP_ZSH_…` preference in this shell. Quote strings with spaces and JSON arrays/objects. Also available through `:config set`. |
| `:settings reset <key>` | Remove the global native override, or unset a shell preference. Project/environment overrides may remain effective. Also available through `:config reset`. |
| `:settings edit` / `:config-edit` / `:ce` | Open global `config.yml` (or existing `config.yaml`) in `$VISUAL` / `$EDITOR`, defaulting to `vi`. |
| `:settings path` | Print the global configuration file path. |

Picker: opens in a by-tab layout with a top category tab bar (starting on **Appearance**, or **All** when a search query is passed) and a bottom details pane. **Enter** toggles booleans or edits a value; **Tab / Shift-Tab** (or **Alt-Right / Alt-Left**) switch tabs; **Ctrl-G** jumps to a tab; **Ctrl-A** searches all categories; **Ctrl-R** resets the selected setting; **Ctrl-E** opens native config; **Esc / Ctrl-C** closes the picker. Text input can be canceled with **Ctrl-C**. Changes apply immediately, not on close. The preview distinguishes explicit global/project settings from effective values; environment overrides can still win. Native defaults, runtime visibility conditions, and graphical theme previews are not exposed by the CLI and are not fabricated.

The **omp-zsh** category is deliberately separate from native **Shell** (which configures the agent's Bash/Eval tools). It covers inline thinking display, Starship badges, OSC 133, TUI handoff, shell-context capture and local check commands. Changes apply to the current shell only; put `export OMP_ZSH_…=…` in `.zshrc` for persistence. It does not alter active sessions, agents, model overrides or keybindings. Native appearance options configure the full `omp` TUI, not the inline renderer.

---

## Sessions & History

| Command | Aliases | Action |
|---|---|---|
| `:sessions [query\|-]` | `:session`, `:s` | Open interactive `fzf` session browser with live conversation preview, or `-` to toggle back to the previous session |
| `:sessions list [q]` | `:sessions ls` | Print recent sessions (add `--cwd` / `-c` for current directory; pinned sessions sort first with `★`) |
| `:session info` | `:info`, `:i` | Print current shell session ID, file path, resolved model, override, service tier, extra dirs, todo count, and goal status/objective/usage |
| `:resume [id\|query\|-]` | `:rs` | Attach by session ID prefix, search query, `-` (previous session), or open picker when omitted |
| `:continue [--any\|-]` | `:c` | Attach to most recent session in current directory (`--any` / `-a` for global; `-` toggles back to previous session including recovery after `:new`) |
| `:pin [id\|query]` | — | Pin active (or matching) session to top of `:sessions` and `omp` TUI resume lists (`<agentDir>/session-pins.json`) |
| `:unpin [id\|query]` | — | Unpin active (or matching) session |
| `:rename [title]` | `:rn` | Rename active session via RPC (`set_session_name`), or auto-generate a title when omitted |
| `:fork` | `:clone` | Fork active session (including artifacts/spills) via RPC and switch this shell to the forked session |
| `:tree [-a\|-e\|-c\|--log\|-y] [list\|id]` | `:tr` | Interactive git-graph `fzf` browser across the active session's full lineage family (`parentSession` forks/rewinds + deleted-ancestor stitching via shared entry IDs + in-session branches) with stable per-lane colors, capped nesting depth, and collapsed linear runs. `-a`/`--all` includes raw `toolResult`/metadata entries; `-e`/`--expanded` expands all runs; `-c`/`--current` scopes to the current session; `--log` (or `Ctrl-T`) opens the searchable chronological conversation log view; `-y`/`--yes` skips confirmation prompts. Selecting a non-tip node in *another* session prompts (`[n]` move leaf in-place / `[a]` attach tip / `[f]` rewind into new session / cancel); `^F` confirms before creating a new session. |
| `:log [-a\|-r\|list] [query]` | — | Searchable chronological conversation log view of the current active branch. Search matches full message bodies, roles, labels, entry IDs, and row numbers: case-insensitive, space-separated terms must all occur (not fuzzy matching). Displays clean single-line rows and full wrapped Markdown previews. `Enter` prints the selected entry; `Ctrl-Y` copies full text; `Ctrl-A` toggles raw tool entries; `Ctrl-R` toggles chronological/newest-first order; `Ctrl-N` switches branch in-place; `Ctrl-T` switches to `:tree`; `Ctrl-O` opens `:tui`. |
| `:branch [-i\|-y] [list\|#N\|id]` | `:rewind`, `:rw` | Rewind to a previous user message via `fzf` (`Enter`: rewind in a new session leaving current unchanged — prompts `[y/N]` unless `-y`/`--yes`, preloads prompt into ZLE; `Ctrl-I` / `-i` / `--in-place`: rewind in-place keeping the old branch in `:tree`; `Ctrl-O`: `:tree`) |
| `:redo [N] [-n\|--no-prefill]` | — | Go back `N` user turns (default `1`) in-place within the active session using `navigate_tree` (no fork, no new session) and preload the rewound prompt into ZLE (`-n`/`--no-prefill` skips prefilling). |
| `:new [prompt]` | `:reset`, `:n` | Leave the current conversation without deleting it (`:c -` restores it). Start fresh on the next prompt or send `[prompt]` immediately. If a detached turn is still running, wait for it or use `:abort` first; `:new` will not steer that turn. |
| `:delete [-f] [-y] [id\|q]` | `:del`, `:rm`, `:sessions delete` | Delete active (or matching/multi-picked) session JSONL, artifacts, and lockfile. Checks `omp session lease` and skips/refuses live sessions unless `-f`/`--force` is passed. Prompts with delete count unless `-y`/`--yes` is passed. |

### `:sessions` `fzf` Keybindings
- `Enter` — attach session to current shell
- `Tab` / `Shift-Tab` — mark/unmark multiple sessions for batch delete
- `Ctrl-O` — attach session and open immediately in `:tui`
- `Ctrl-D` — delete highlighted or marked sessions (batch lease guard + count confirmation, then reopens `:sessions`)
- `Ctrl-L` — filter to sessions in current working directory
- `Ctrl-A` — show sessions across all directories
- `Ctrl-N` — clear current shell session (next `:` starts fresh)

---

## Context Maintenance

| Command | Action |
|---|---|
| `:context` | Show context window usage breakdown (tokens, percentage, messages, cost) for the active session via RPC |
| `:clear [-f]` | Clear live model context in-place by appending a native `reset_boundary` JSONL entry (keeps session ID and on-disk history; checks lease unless `-f`/`--force`) |
| `:compact [mode] [focus]` *(alias `:co`)* | Compact active session context via RPC. Optional mode: `soft`, `remote`, `snapcompact`, `handoff`. Reports `tokensBefore → tokensAfter` when available. |
| `:handoff [focus]` *(alias `:ho`)* | Ask the model to summarize the active session, optionally focusing on the supplied instructions |
| `:handoff --local` *(alias `:ho --local`)* | Save a JSON brief without a model call and print only its file path. Requires OMP 19.8.3 or newer and a recorded task. Takes no focus text and never falls back to model-backed handoff. |
| `:shake [elide\|images\|thinking]` | Mechanically prune heavy tool results (`elide`), images (`images`), or thinking blocks (`thinking`) without an LLM call |
| `:ctx` | Inspect pending Tier 1 shell commands queued for the next turn in the current repo |
| `:ctx clear` | Clear the in-memory shell command ring buffer |
| `:ctx on` / `:ctx off` | Enable or disable Tier 1 shell command capture in the current shell |
| `:ctx scrollback [lines] [last_command]` (`:ctx sb`) | [Preview Tier 2 terminal output](context.md#preview-terminal-output) locally. `last_command` is kitty-only. Use `OMP_ZSH_SCROLLBACK=0` to disable pane capture separately. |
| `cmd 2>&1 \| : <prompt>` / `cmd \|& :ask <prompt>` | Send selected command output instead of reading a pane. Also works with `:1` and `:0`. |

See [Context & Session Handling](./context.md) for details on how each operation interacts with prompt caching, Starship indicators, and TUI handoff.

---

## Off-Transcript Side Questions (`:btw` / `:;`)

`:btw` talks to `omp`'s native RPC side-question API (`btw`, `get_btw_history`), sharing the exact same sidecar history as `omp` TUI `/btw`. Side questions read your current session context without polluting the main transcript.

| Command | Action |
|---|---|
| `:btw <question>` *(alias `:;[question]`)* | Start a new `/btw` topic, stream its Markdown answer, and set `OMP_ZSH_BTW_ID` |
| `:btw + <follow-up>` | Follow up on the active `OMP_ZSH_BTW_ID` (or newest topic if none selected), continuing its thread via RPC `recordId` (`-r` / `--reply` are aliases for `+`) |
| `:btw` *(bare)* | Open interactive `fzf` topic browser with full-thread Markdown preview |
| `:btw list` | List all `/btw` topics in the active session with active marker (`●`), 1-based `#`, short ID, turn count (`2t`), age, and status (alias: `:btw ls`) |
| `:btw show [id\|#]` | Print the full multi-turn thread for the active/latest or matching topic (alias: `:btw view`) |
| `:btw use [id\|#]` | Select a topic into `OMP_ZSH_BTW_ID` by ID prefix or 1-based `#` (omit arg for picker; alias: `:btw select`) |
| `:btw @<id\|#> <follow-up>` | Follow up directly on a specific topic and make it active (`:btw @<id\|#>` alone selects it) |
| `:btw new [question]` | Clear `OMP_ZSH_BTW_ID`, or force-start a new topic when the question starts with `+` or `@` |

Multi-word natural questions (e.g. `:btw list all callers of foo`, `:btw show me the diff`) are not hijacked as subcommands. `OMP_ZSH_BTW_ID` automatically clears on `:new`, `:resume`, `:fork`, session deletion, or TUI session switch.

### `:btw` `fzf` Keybindings
- `Enter` — select topic into `OMP_ZSH_BTW_ID` and print full thread
- `Ctrl-F` — select topic and prefill `:btw + ` onto the Zsh command line
- `Ctrl-N` — clear active `OMP_ZSH_BTW_ID`

---

## Export, Share, Copy & Dump

| Command | Action |
|---|---|
| `:local [name]` | Browse active session `local://` artifacts via `fzf` with live preview and open in `$VISUAL`/`$EDITOR` |
| `:browse [url\|query]` *(aliases `:url`, `:open`)* | Open last or `fzf`-picked URL from the active session in your browser (`xdg-open`, `open`, `wslview`/`powershell.exe` on WSL; also accepts a direct `https://` URL) |
| `:copy` *(alias `:y`)* | Copy the latest assistant reply to the system clipboard |
| `:copy <kind>` *(alias `:y <kind>`)* | Copy (or `fzf`-pick when multiple exist) a specific item kind: `text`/`reply`, `code`, `cmd`/`command`, `link`/`url`, `local` (`local://` artifact), `transcript`/`context` (Markdown since last `/clear`), or `all` (full transcript) |
| `:dump` | Print active session Markdown transcript (entries since last `/clear`) |
| `:dump all` | Print full transcript including pre-`/clear` entries |
| `:dump anon [args]` | Run `omp anonymize` on the active session file (alias: `:dump anonymize`) |
| `:export [--themes] [path]` | Export active session to HTML via `omp --export` (`--themes` runs RPC `/export --themes`) |
| `:share [--gist]` | Share active session via encrypted link or secret gist (`omp share`) |

---

## Tasks, Workspace & Extensions

| Command | Action |
|---|---|
| `:todo [subcmd]` *(alias `:td`)* | Bare `:todo` opens an interactive `fzf` task board over `get_state.todoPhases` (`Enter`: start/done toggle, `Ctrl-D`: done, `Ctrl-X`: drop, `Ctrl-R`: rm, `Ctrl-N`: append, `Ctrl-E`: `$EDITOR` Markdown round-trip). Also supports `list`, `append`, `start`, `done`, `drop`, `rm`, `copy`, `export`, `import`, `edit`. |
| `:agent [name\|-\|reset\|cycle\|list\|new <name>]` *(alias `:a`)* | ForgeCode/OpenCode-style primary agent switcher. Bare `:agent` opens an `fzf` picker (`Enter` switch, `Ctrl-O` switch+prompt, `Ctrl-E` `$EDITOR`, `Ctrl-N` new `.omp/agents/<name>.md`, `Ctrl-X` reset to `build`). Supports `:agent -` toggle previous, `Alt-A` ZLE quick-cycle, and one-shot `:<agent> <prompt>` with automatic model restore. |
| `:agents [ui\|list\|unpack ...]` *(alias `:ag`)* | Bare `:agents` opens a 2-tab `fzf` dashboard (`Primary / All` ↔ `Subagents` via `Ctrl-G`, `Ctrl-M` model override, `Ctrl-P` prewalk, `Ctrl-A` advisor, `Ctrl-E` edit, `Ctrl-N` new, `Ctrl-U` `omp agents unpack`). Subcommands like `:agents unpack --project --force` pass through to `omp agents`. |
| `:hub` *(alias `:subagents`)* | Persisted subagent history `fzf` browser scanning `<session>/` JSONLs (`Enter` print transcript, `Ctrl-E` open in `$EDITOR`; live steer/cancel requires persistent `omp-zshd` or `:tui /hub`). |
| `:cleanse [request] [flags]` | Detect and fix project diagnostics with weighted parallel subagents (`omp cleanse`; supports `-n`/`--agents`, `-m`/`--model`, `-t`/`--tests`, `-a`/`--all`). |
| `:ps [action] [args]` | Bare `:ps` (or `:ps -a`/`--all`) opens an interactive `fzf` monitor over `omp ps --json` (`Enter` logs, `Ctrl-R` restart, `Ctrl-X` stop, `Ctrl-K` kill, `Ctrl-A` toggle scope). Explicit subcommands (`logs`, `stop`, `kill`, `restart`, `send`, `mode`, `info`, `--json`, `--plain`) pass through to `omp ps`. |
| `:jobs [kill <id\|all>]` | Live view of daemon turns, orchestration loops, boulder plans, running subagents, `:tan` workers, and `omp ps` services (`:jobs kill <id\|all>` cancels) |
| `:tan <task\|list\|show\|steer\|inject\|cancel>` | Spawn and control background tangential RPC workers inside `omp-zshd` (`:tan tui` hands off to `:tui`) |
| `:team create\|list\|status\|send\|task\|shutdown\|approve\|reject\|delete\|stop` | [Team Mode](next.md#team-mode): coordinate up to eight members with shared tasks, messages, optional worktrees and live panes. `:team help` shows syntax. |
| `:hyperplan [--slug name] [-m model] [--max-reviews N] <topic>` | Five critics independently investigate, cross-check peers and distill evidence before drafting and reviewing a managed plan. Does not execute it. |
| `:vibe [tui]` | Persistent-director TUI guidance (`:vibe tui` opens `:tui`) |
| `:dirs` / `:add-dir [path]` (`:ad`) / `:remove-dir [path]` (`:rd`) | Manage extra workspace directories via `fzf` (`OMP_ZSH_EXTRA_DIRS` passed via `--add-dir` and synced to active session via RPC; `:dirs` supports `Enter` cd, `Ctrl-A` add, `Ctrl-D` remove in-place without exiting) |
| `:move [path]` *(alias `:mv`)* | Move active session to another directory via RPC `/move` and `cd` the current shell there. When `[path]` is omitted, opens an interactive `fzf` picker over parent, sibling, and child directories that also accepts **any typed path** (`~/other/repo`, `../sibling`, `/abs/path`) with live `ls` preview or `Ctrl-P` custom path input. |
| `:fresh` | Reset provider stream state for the active session without changing the local transcript |
| `:trace` | Print the active session's trace URL in `omp`'s stats dashboard |
| `:mcp [subcmd]` | Manage MCP servers via one-shot RPC (`/mcp list\|add\|remove\|test\|enable\|disable\|reload\|resources\|prompts`) |
| `:ssh [subcmd]` | Bare `:ssh` opens an interactive `fzf` host browser (`omp ssh list --json`; `Ctrl-A` add, `Ctrl-D` remove); subcommands pass through to `omp ssh` |
| `:plugins [subcmd]` *(aliases `:plugin`, `:pl`)* | Bare `:plugins` opens an interactive `fzf` plugin browser (`omp plugin list --json`; `Ctrl-E` enable, `Ctrl-D` disable, `Ctrl-U` upgrade, `Ctrl-X` uninstall, `Ctrl-I` install, `Ctrl-M` marketplace); `:marketplace` (`:mk`) wraps `omp plugin marketplace`; `:reload-plugins` (`:rp`) uses `/reload keep` on omp 19.7.1+ and `/reload-plugins` on older versions |
| `:skills [subcmd]` *(aliases `:skill`, `:sk`)* | Bare `:skills` opens a unified interactive `fzf` browser over installed and local `SKILL.md` skills (`Enter`: run `/skill:<name>` with optional args, `Ctrl-I`: info, `Ctrl-U`: update, `Ctrl-X`: uninstall, `Ctrl-F`: search registry). Direct `:skill <name> [args]` and `:skill:<name> [args]` run `/skill:<name>` immediately; `:skills search [q]` searches `skills.omp.sh`. |
| `:memory [subcmd]` *(alias `:mm`)* | Long-term memory diagnostics & maintenance via RPC (`/memory view\|stats\|diagnose\|clear\|sync`) |
| `:forget-approvals` *(alias `:fa`)* | Clear remembered tool/folder approvals via RPC |
| `:changelog [full\|last [N]]` *(alias `:news`)* | Show `omp` changelog rendered as terminal Markdown |

---

## Utilities & Diagnostics

| Command | Action |
|---|---|
| `:tools [query]` | Interactive `fzf` browser over active tools, mounted CLI tool commands (`ast_edit`, `debug`, `lsp`), and inactive tools with live Markdown description & parameter schema preview (works with or without an active session; `Enter` prints details) |
| `:login [provider\|query]` | Interactive `fzf` provider picker over all `omp` login providers showing auth status (`●` logged in / `○` available) with live preview (`Enter`: run `omp login <id>`, `Ctrl-X`: log out). Exact provider IDs jump straight to `omp login <id>`. |
| `:logout [provider]` | Log out a stored provider credential via sessionless RPC (`get_logout_accounts` + `fzf` picker + `logout`) |
| `:usage [args]` | Show provider usage and rate limits (`omp usage`) |
| `:stats [args]` | Launch or print usage statistics (`omp stats`) |
| `:git [rev\|ui]` *(alias `:g`)* | Open `omp`'s native fullscreen split-diff, staging sidebar & commit composer (`omp git [rev]`). Subcommands: `:git ui` (panel UI), `:git status`, `:git branch`, `:git stash`. |
| `:diff [turn\|staged\|stat\|ref]` *(alias `:d`)* | Fast inline colored git diff (`delta`/`less -FRX` auto-paged). `:diff turn` shows only files changed since the last `:`/`:goal` turn (including new untracked files); `::diff [rev]` opens `omp git [rev]`. |
| `:commit [instructions\|flags\|--amend]` *(alias `:gc`)* | Generate commit message and commit (`omp commit`; non-flag text passed as `-c <instructions>`; `--amend` runs `git commit --amend`). Records commit SHA for `:undo`. `::commit` (`::gc`) opens visual git UI. |
| `:commit-preview [ctx]` *(alias `:cp`)* | Draft a message in the style of recent commits (`-s`/`--staged`, `-a`/`--all`, `-m <model>`), then preload an editable Git command without executing it. Prefers staged changes; otherwise the preview may include all files. |
| `:undo [commit\|turn\|file\|redo]` *(alias `:u`)* | Safe rollback with diff stat & `[y/N]` confirm (`-y` skips confirm): soft-resets last `:commit` (warns if pushed), reverts last agent turn (`:undo turn`), or restores one file. Saves pre-undo snapshot so `:undo redo` reverses it. |
| `:gs` | Compact git status showing branch, ahead/behind, staged/modified/untracked counts, and `*` markers on files modified in the last agent turn. |
| `:stash [msg\|pop\|apply\|list]` | Quick `git stash push -u` (with optional message) when dirty, `git stash list` when clean, or forwards standard `git stash` subcommands. |
| `:gb [name\|-c name\|-]` | Git branch list/switcher (`git switch`, distinct from `:branch` conversation rewind). |
| `:wt [branch\|list\|add\|clear]` *(alias `:worktree`)* | Pick, enter or create a worktree. [Worktree and session behavior](#worktrees-and-sessions). |
| `:review [ref\|turn] [focus]` | Review one commit, a range, staged edits or a turn. Bare `:review` and PR/MR references use native `/review`. For sticky review mode, use `:agent review`. |
| `:diff --ask [turn\|staged\|ref] [focus] [-- paths…]` | Send a scoped diff for review. A single ref compares that commit to the working tree. |
| `::<git-cmd>` | Double-colon UI prefix (`::diff`, `::git`, `::commit`/`::gc`, `::undo`/`::u`, `::gs`, `::stash`, `::gb`, `::wt`) to open the visual UI counterpart instead of fast CLI output. |
| `:doctor` | Run `omp-zsh doctor` inline to verify required and optional dependencies |
| `:info` *(aliases `:i`, `:session info`)* | Print current shell session ID, file path, resolved model, override, active service tier, extra workspace directories, active todo progress, and goal status |
| `:status [list\|filter]` *(aliases `:extensions`, `:ex`)* | Interactive `fzf` Extension Control Center overview of discovered extensions, plugins, MCP servers, skills, commands, rules, hooks, tools, and context files (`Enter`: inspect, `Ctrl-E`: open in `$EDITOR`; live toggling stays in `:tui /status`) |
| `:help` *(alias `:h`)* | Print inline command summary |


---

## Git panel and reviews

`:git ui [changes|commits|worktrees|stashes|branches] [query]` opens the `fzf` panel. **Ctrl-G** cycles in that order, **Esc** exits. `:git [rev]`, `::git` and `::diff [rev]` still open the native OMP viewer directly.

| Start here | Enter | Other actions |
|---|---|---|
| `::gs`, `::commit` (`::gc`) | Stage unstaged edits or unstage staged-only files | **Tab** selects multiple paths; confirm the count. **Ctrl-X** restores from the index or permanently deletes selected untracked files after confirmation. **Ctrl-R** reviews selected files. |
| `::undo` (`::u`) | View the selected commit, without resetting it | **Ctrl-R** reviews that commit. Use `:undo` separately for rollback. |
| `::wt` | Enter the checkout | Preview session IDs, source and availability. |
| `::stash` | Confirm applying a stash without dropping it | **Ctrl-X** confirms dropping it. Stashes are shared across worktrees. |
| `::gb` | Switch branch or enter its existing worktree | Preview recent history. |

**Ctrl-O** opens `omp git` and returns to the panel. OMP accepts one revision or directory, not a file filter. **Ctrl-C** asks before running `omp commit`: if nothing is staged, OMP stages everything. **Ctrl-P** preloads `:commit-preview`'s command for editing. **Ctrl-T** reviews the whole last turn.

```zsh
:review HEAD~1 check error paths
:review origin/main...HEAD
:review turn check regressions
:diff --ask staged -- src/parser.ts
:diff --ask HEAD check behavior -- 'file with spaces.ts'
```

Local reviews send up to 24 KiB of patch text, with a truncation notice, to the one-turn `review` agent in your session. A broad working-tree review covers tracked changes; name an untracked file explicitly to include its contents. `turn` includes new files since the pre-turn snapshot. Reviewing does not replace that snapshot. File and model mentions in patch text are escaped so they do not request attachments or switch models. `:review #123` and `:review !42` use OMP's GitHub/GitLab handling. A review is not a verification gate or permission to commit.

### Worktrees and sessions

- `:wt` opens Worktrees or prints the list without interactive `fzf`. `:wt list` combines this repository's linked checkouts with OMP's global managed list, including ovnfs. Session IDs come from saved session working directories, not live lease claims. `:wt list --json` preserves native OMP JSON.
- `:wt topic` enters an existing checkout for that branch or asks OMP `/wt topic` to create one. `: /wt [branch]` always requests native creation. With an active session, Zsh moves it and follows its directory. Without one, Zsh changes directory without starting a chat. Creation from a dirty tree requires confirmation: OMP can carry over changes and clean the source according to `worktree.cleanSource`.
- `:wt add -b topic ../topic HEAD` creates a linked checkout without moving the session. To check out an existing branch not yet linked, use `:wt add ../topic topic`. Bare `:wt add` asks for a path.
- `:wt clear --dry-run` previews OMP cleanup across **all projects**. `:wt clear` targets orphans; `--all` includes live entries. Cleanup requires confirmation and refuses the active directory. The plugin never removes ordinary Git worktrees through this command.

## Live Daemon, HUD & Unified Orchestration Layer (`v2-next`)

*See [docs/next.md](next.md) for daemon modes (`OMP_ZSH_DAEMON=1`), `tmux` HUD keybindings, `.omp-zsh/` state layout, and opt-in guards.*

| Command | Action |
|---|---|
| `: <prompt>` *(while running)* | Automatically steers the active `omp-zshd` turn instead of starting a competing process |
| `:steer <msg>` *(alias `:st`)* | Steer the active turn mid-flight (supports `@image` attachments) |
| `:queue <msg>` *(aliases `:q`, `:follow-up`)* | Queue a follow-up message to run once the active turn finishes |
| `:abort` | Cooperatively abort the active `omp-zshd` turn |
| `:stop` *(alias `:stop-continuation`)* | Single kill switch: halts active turn, daemon loops, active `goal`, `:tan` workers, `.omp-zsh/loops/`, and `.omp-zsh/boulder.json` |
| `:watch` *(alias `:w`)* | Re-attach to a detached or `split`-mode running turn with event replay (`Alt-B` detaches again) |
| `:approve` *(alias `:ap`)* | Claim and respond to parked tool approval prompts (`extension_ui_request`) |
| `:hud [open\|close\|toggle\|focus\|status]` | Open, close, toggle, focus (`Alt-I`), or inspect the docked `tmux` live todo & mini-composer HUD pane |
| `:daemon [status\|start\|stop\|restart]` | Inspect or control the per-shell `omp-zshd` supervisor |
| `:ops [subagents\|loops\|tan\|services]` | Unified 4-tab Operations Center (`Ctrl-G` switches tabs; `Ctrl-T` steer, `Ctrl-I` inject, `Ctrl-X` cancel/stop) |
| `:ulw <task>` *(alias `:ultrawork`)* | Ultrawork mode: end-to-end execution directive, `high` effort bump, notepad context, and `@path#start-end` expansion |
| `:ulw-plan <topic>` *(alias `:uplan`)* | Multi-stage planning pipeline (draft → gap audit → contract review) saved to `.omp-zsh/plans/<slug>.md`, synced to `local://PLAN.md`, and registered in `.omp-zsh/boulder.json` |
| `:plan show\|edit\|list\|save [slug]` | Inspect, edit or import a native proposal (`local://<slug>-plan.md` or `local://PLAN.md`) into `.omp-zsh/plans/`. Saving does not approve; editing invalidates prior decisions. |
| `:plan deep <topic>` / `:plan review [slug]` | Draft and review, or review an existing workspace checklist. Passing review records `reviewed`, not explicit approval. |
| `:plan approve [slug]` / `:plan execute [slug]` | Explicitly approve the current revision, or separately run a reviewed or approved checklist with Boulder. Neither answers native proposal prompts. |
| `:ulw-execute [plan] [--worktree] [--make-pr] [--ship] [--bg]` | Execute boulder plan tasks with accumulated notepads, independent verify gates before checking off `- [x]`, and `.omp-zsh/ledger.jsonl` receipts (`:uexec`, `:start-work`) |
| `:ralph <task> [--promise TEXT] [--max N] [--verify-gate] [--qa] [--check CMD] [--bg]` | Evidence-audited autonomous loop (alias `:loop`; also via `:goal --loop ...`; `:goal --bg ...` runs native RPC goal in background) |
| `:boulder [status\|resume\|pause\|stop\|notepad\|ledger\|clear]` | Inspect, resume across shells, read wisdom notepads, or audit `.omp-zsh/ledger.jsonl` (alias `:bd`) |
| `:verify [--plan slug] [--qa] [--check CMD] [objective]` | Standalone deterministic + `code-reviewer` / `qa-executor` / `gate-reviewer` verification gate (alias `:vg`) |
| `:stash-prompt [push\|pop\|list\|clear]` *(`Alt-S`)* | Stash or pop half-written prompts across shell turns |
| `:ctx scrollback [lines] [last_command]` *(alias `:ctx sb`)* | Preview sanitized Tier 2 terminal scrollback capture (`tmux` / `zellij` / `kitty` / `wezterm` / macOS `iTerm2`) |
| `<cmd> 2>&1 \| : <prompt>` *(also `\|&`, `\| :1`, `\| :0`, `\| :ask`, …)* | Pipe command output directly into a prompt with ANSI/alt-screen stripping, secret scrubbing, and line/byte capping (non-API terminal fallback) |
Mid-turn shortcuts during streaming: **`Alt-B`** detaches cleanly to a free Zsh prompt, **`Alt-I`** focuses the `tmux` HUD pane (or opens an inline `steer>` prompt outside `tmux`), **`Alt-S`** stashes/pops the current ZLE buffer, and **`Ctrl-C`** aborts (press twice to detach immediately). Legacy Meta, CSI-u (Kitty), and `modifyOtherKeys` sequences are all supported; `Ctrl-B` (`tmux` prefix) and `Ctrl-S` (`IXON`) are never intercepted.
## ZLE Tab Completion & Terminal Markers
- **`Tab` on `:<prefix>` (and `::<prefix>` for Git UI commands):** Opens an interactive `fzf` picker over all `omp-zsh` commands, discovered primary/all agents, and custom `.omp/commands/*.md` slash commands.
- **`Tab` on `@<prefix>` inside `:` lines:** Opens an interactive `fzf` file picker (backed by `fd` when installed, or `find`) with live file preview and inserts `@<path> `.
- **Multiline editing on `:` lines:** Press **`Shift+Enter`** (CSI-u / `modifyOtherKeys`), **`Alt+Enter`** (`Option+Enter`), **`Ctrl+Enter`**, **`Ctrl+J`**, or end a line with **`\` + `Enter`** to insert a newline inside ZLE's single multiline buffer (Up/Down navigate lines freely; plain `Enter` submits the full prompt; `:edit` opens `$VISUAL`/`$EDITOR`).
- **Large text paste collapsing (TUI-style):** Pasting large text onto a `:` line (via terminal `bracketed-paste` or `Alt-V`/`Ctrl-V`; default `≥ 6` lines or `> 400` chars) collapses into a highlighted `[Paste #N, +M lines]` / `[Paste #N, K chars]` badge in ZLE and expands verbatim in a single pass on submit (prompts `> 32 KiB` automatically pass via `--prompt-file` to avoid `ARG_MAX` limits). The 20 most recent pastes stay in shell memory so Up-arrow recall can re-expand them.
- **Drag-and-drop / `bracketed-paste` `@file` paths:** Pasting local file paths (including Windows `C:\…` paths on WSL, quoted paths with spaces, `file://` URIs, or multi-line dropped file lists) automatically wraps existing paths as `@path` / `@"path with spaces"` while leaving normal shell pastes, URLs, prose, and short code blocks untouched.
- **Clipboard screenshots & files (`Alt-V` / `Ctrl-V` on `:` lines):** Terminals only transmit text over `Ctrl+Shift+V` / `Cmd+V`. Press **`Alt-V`** (works on `:` lines or an empty prompt) or **`Ctrl-V`** (on `:` lines; normal shell `Ctrl-V` stays `quoted-insert`) to pull a clipboard screenshot (`Win+Shift+S`, macOS screenshot, Wayland/X11) or copied Explorer file list (`GetFileDropList` on WSL) inline as `@/tmp/omp-zsh-paste-….png` (auto-deleted after the turn) or `@/mnt/c/…`. Empty `bracketed-paste` events on `:` lines also fall back to clipboard image import automatically.
- **Non-`:` lines:** Delegates untouched to your pre-existing `^I` / `^V` / `^J` widgets.
- **`zsh-vi-mode`:** Automatically registers in `zvm_after_init_commands` so `accept-line`, `Tab`, multiline newline keys, `Alt-A` agent cycle, `Alt-V`/`Ctrl-V` image paste, and `bracketed-paste` bindings survive `zsh-vi-mode` initialization.
- **OSC 133 markers:** Emits `\e]133;C\a` / `\e]133;D;<exit>\a` around ZLE-dispatched `:` commands in supported terminals (configurable via `OMP_ZSH_OSC133=auto|on|off`).

### Standalone CLI (`omp-zsh`)

| Command | Action |
|---|---|
| `omp-zsh init` | Print Zsh snippet (`path` prepend + `source`) for `eval "$(omp-zsh init)"` |
| `omp-zsh install [--next] [--side-by-side] [--version <ver\|latest>] [opts]` | Install, install side-by-side (`omp-zsh-next`), or switch `omp-zsh` version/channel |
| `omp-zsh update [--check] [--next\|--stable\|--version <ver\|latest>\|--ref <ref>]` | Update in place or switch between `master`, `v2-next`, and release tags |
| `omp-zsh uninstall [--side-by-side] [opts]` | Remove hooks, symlinks, and installed files (`omp-zsh-next uninstall` removes only the side-by-side install) |
| `omp-zsh starship` | Print the `[custom.omp]` Starship configuration block |
| `omp-zsh doctor` | Verify required and optional dependencies and files |
| `omp-zsh path` | Print resolved installation directory |
| `omp-zsh version` *(or `--version` / `-v`)* | Print installed version (`1.0.3` on stable, `next(<sha>)` on `v2-next`) |
