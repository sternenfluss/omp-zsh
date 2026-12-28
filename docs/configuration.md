# Configuration, Installation & Customization

## Prerequisites

- **Required:** `zsh`, `bun` (≥ 1.1), `omp` (Oh My Pi), `fzf` (≥ 0.45 for `transform-prompt`/`transform-header` actions; tested through `0.75.0`)
- **Optional:**
  - `bat` — syntax-highlighted fenced code blocks in streamed replies
  - `starship` — live session/model/token/cost/effort/todo/goal prompt indicator
  - `zsh-syntax-highlighting` — custom highlighting for `: <prompt>` and `:<cmd>` lines
Run `omp-zsh doctor` to inspect your environment.

---

## Installation Methods

### Quick install (recommended)
```sh
curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/HEAD/install.sh | sh
exec zsh
```
Installs into `${XDG_DATA_HOME:-~/.local/share}/omp-zsh`, links `omp-zsh` and `omp-starship-model` into `~/.local/bin`, adds a marked `source` block to `~/.zshrc`, and appends `[custom.omp]` to `~/.config/starship.toml` if present.

### Pinned release version
```sh
curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/HEAD/install.sh | sh -s -- --version 1.0.3
# or switch an existing installation (also supports --version latest):
omp-zsh update --version 1.0.3
```
Environment variables `OMP_ZSH_VERSION=1.0.3` or `OMP_ZSH_REF=<branch|tag|sha>` are also supported.

### `v2-next` channel (side-by-side or in-place upgrade)

Install `v2-next` **side-by-side** without touching your existing `master` / `v1.x` installation (`~/.local/share/omp-zsh`, `~/.local/bin/omp-zsh`, `~/.zshrc`, and `starship.toml` all remain untouched):
```sh
curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/v2-next/install.sh | sh -s -- --next --side-by-side
# Activate in the current shell only:
eval "$(omp-zsh-next init)" && export OMP_ZSH_DAEMON=1
# Update or remove the side-by-side install independently:
omp-zsh-next update
omp-zsh-next uninstall
```

Or **upgrade an existing mainline install** in place to `v2-next` (and switch back anytime):
```sh
omp-zsh update --ref v2-next      # works from any existing v1.x install
omp-zsh update --next             # shorthand once on v2-next
omp-zsh update --stable           # return to master mainline
omp-zsh update --version latest   # pin to highest vX.Y.Z release tag
```
See [docs/next.md](next.md) for full `v2-next` usage, keybindings, and architecture.

### Bun global package
```sh
bun add -g github:sternenfluss/omp-zsh
# Or pin a tag:
bun add -g github:sternenfluss/omp-zsh#v1.0.3
```
Add to `~/.zshrc`:
```zsh
eval "$(omp-zsh init)"
```

### Zsh plugin managers
- **Oh My Zsh:**
  ```sh
  git clone https://github.com/sternenfluss/omp-zsh.git "${ZSH_CUSTOM:-$HOME/.oh-my-zsh/custom}/plugins/omp-zsh"
  ```
  Add `omp-zsh` to `plugins=(...)` in `~/.zshrc` (or run `./install.sh --omz`).
- **Zinit:** `zinit light sternenfluss/omp-zsh` *(pin: `zinit ice ver"v1.0.3"; zinit light sternenfluss/omp-zsh`)*
- **Zap:** `plug "sternenfluss/omp-zsh"` *(pin: `plug "sternenfluss/omp-zsh" "v1.0.3"`)*
- **Sheldon:**
  ```toml
  [plugins.omp-zsh]
  github = "sternenfluss/omp-zsh"
  # tag = "v1.0.3"
  ```
- **Local development checkout:**
  ```sh
  git clone https://github.com/sternenfluss/omp-zsh.git
  cd omp-zsh && ./install.sh --link
  ```

### Update & Uninstall
```sh
omp-zsh update                  # update in place (git, Bun global, or copy install)
omp-zsh update --check          # check without modifying files
omp-zsh update --next           # switch/update to v2-next
omp-zsh update --stable         # switch/update to master mainline
omp-zsh update --version latest # switch to highest vX.Y.Z tag
omp-zsh uninstall               # remove hooks, symlinks, and installed files
```

---

## Starship Prompt Setup

Add `${custom.omp}` to `right_format` (or `format`) in `~/.config/starship.toml` (run `omp-zsh starship` to print this block):

```toml
right_format = '${custom.omp}'

[custom.omp]
command = 'omp-starship-model'
when = 'command -v omp-starship-model >/dev/null 2>&1'
format = '$output'

# Optional top-line todo & goal badge (renders automatically inside `$all` when active session has todos or a goal)
[custom.omp_todo]
command = 'omp-starship-model --todo'
when = 'test -n "$OMP_ZSH_SESSION_FILE" && command -v omp-starship-model >/dev/null 2>&1'
format = '($output )'
```

`OMP_ZSH_PROMPT_TODO` and `OMP_ZSH_PROMPT_GOAL` control **embedding in the model indicator**, not the separate `--todo` module. Both use the active session. A background `:goal --bg` exposes its session to the shell without requiring `:watch`. To troubleshoot, compare `:info` with `starship prompt` and `starship prompt --right`. For a dedicated top-line badge use the block above; for a single right-side badge, omit `[custom.omp_todo]` and export both switches as `1` in `.zshrc`.

### Indicator Format
- **Active session (`[custom.omp]`):** bright magenta-violet `π`, latest context token count (e.g. `24.3k`), cumulative session cost (e.g. `$0.42`), deterministic provider-colored `provider/model`, height-stepped thinking-effort block, and optional service-tier glyph (`⚡` fast, `⚡⚡` ultra, `▽` slow).
- **Todo & goal badge (`[custom.omp_todo]`):** hidden when idle or when the session has neither todos nor a goal. Renders todos (`☐ 1/3` amber while open, `✓ 3/3` muted when all completed) followed directly by goal status when present (`◎ goal [25%]` cyan while active, `⏸ goal [25%]` yellow when paused, `⚠ goal [100%]` red when budget-limited, `✓ goal` muted when complete) on a single `π` badge (e.g. `π ✓ 6/6 ⏸ goal`, or uniformly muted `π ✓ 6/6 ✓ goal` when everything is done). Respects `OMP_ZSH_PROMPT_BADGE`, `OMP_ZSH_PROMPT_TODO_ICON`, and `OMP_ZSH_PROMPT_GOAL_ICON`, and shares the same incremental session cache as `[custom.omp]`. Set `OMP_ZSH_PROMPT_TODO_GOAL=0` if you prefer a separate `[custom.omp_goal]` running `omp-starship-model --goal`, or set `OMP_ZSH_PROMPT_TODO=1` / `OMP_ZSH_PROMPT_GOAL=1` to embed them inside `[custom.omp]`.
- **Idle (no session):** muted `π`, configured default (or active `OMP_ZSH_MODEL_OVERRIDE`), and active service-tier glyph when set.

### Thinking Effort Glyph Scale
| Level | Glyph |
|---|---|
| `off` | `▁` |
| `minimal` | `▂` |
| `low` | `▃` |
| `auto` | `▄` |
| `medium` | `▅` |
| `high` | `▆` |
| `xhigh` | `▇` |
| `max` | `█` |
| `persistent` | `∞` |

Set `OMP_ZSH_PROMPT_EFFORT_LABEL=1` to append the uppercase level name next to the glyph (e.g. `▆ HIGH`). Respects `NO_COLOR`.

### Fonts & Glyphs
`omp-zsh` uses **standard BMP Unicode glyphs only** (Greek `π`, Block Elements `▁`–`█`, Box Drawing `┌─┐`/`├─╮`/`┆`, Geometric Shapes `◎`/`▽`/`●`, Misc Symbols `☐`/`✓`/`⚡`/`⚠`/`⏸`, and Braille spinners). **No Nerd Font or Private Use Area font is required**—any modern Unicode-capable monospace font (e.g., Cascadia Mono/Code, JetBrains Mono, Fira Code, Iosevka, MesloLGS, DejaVu Sans Mono) renders all indicators cleanly.

- Legacy/minimal bitmap fonts missing Block Elements or `◎`/`☐` may display missing-glyph boxes (`□`); switch to a Unicode monospace font.
- On some terminal font stacks (e.g., Windows Terminal or macOS color-emoji fallback), `⏸`, `⚡`, or `⚠` may render as wide color emoji if the primary monospace font lacks monochrome glyphs for those code points. If you prefer plain monochrome/ASCII indicators, override them via `OMP_ZSH_PROMPT_BADGE`, `OMP_ZSH_PROMPT_TODO_ICON`, and `OMP_ZSH_PROMPT_GOAL_ICON`.

---

## Persistent Default Model

`:model` (`:m`, `:switch`) and `:effort` (`:ef`) apply to the **current shell** via `OMP_ZSH_MODEL_OVERRIDE`. To persist a default across all new shells, use `:config-model` (alias `:cm`):

- **Global default** (`~/.omp/agent/config.yml`):
  ```zsh
  :cm                              # interactive fzf picker -> saves global default
  :cm anthropic/claude-sonnet-4-5:high
  :cm :xhigh                       # update thinking effort on current default & save
  :cm list                         # show current global & project defaults
  ```
- **Project-local default** (`<cwd>/.omp/config.yml`):
  ```zsh
  :cm --project                    # or :cm -p (fzf picker -> saves project default)
  :cm -p openai/gpt-5.2:medium
  :cm -p reset                     # remove project override (fall back to global)
  ```
  Project `modelRoles.default` overrides the global default automatically in both `omp` and `omp-starship-model`. Sibling `modelRoles` entries (`smol`, `tiny`, `plan`, comments) are preserved intact.

---
## Interactive Settings

`:settings` provides a searchable browser over the installed `omp` configuration, without requiring an active conversation. Native edits use `omp config set/reset`, retaining upstream validation and atomic persistence. These writes target **global** config; they do not clear project, environment, or active shell model/agent overrides. Resumed-session settings may also take precedence over changed defaults.

`:config` displays resolved settings, while `:config-edit` (`:ce`) opens the native config file. These inspection/edit shortcuts follow [ForgeCode's configuration workflow](https://github.com/tailcallhq/forgecode/blob/main/shell-plugin/lib/actions/config.zsh), without adopting its unrelated model/provider configuration schema.

The **omp-zsh** category is justified because inline display, Starship badges and shell-context capture are not native TUI settings. Its controls change existing environment variables in the **current shell only**. Persistent preferences remain explicit exports in `.zshrc`; no second config file or automatic dotfile editing is introduced. Use `:settings omp-zsh` to jump directly there. See [command syntax and picker keys](commands.md#settings--configuration).

## Environment Variables

### Display & Prompt
| Variable | Default | Description |
|---|---|---|
| `OMP_ZSH_SHOW_THINKING` | `0` | Set to `1` to stream full dimmed italic thinking blocks instead of a single-line `Thinking...` status |
| `OMP_ZSH_MAGIC_KEYWORDS` | `smart` | Next Zsh [keyword guard](magic-keyword-guard.md): `smart` confirms ambiguous words, `explicit` requires deliberate selection, `native` passes through. |
| `OMP_ZSH_COMMAND_SHELL` | `0` | Set to `1` only for trusted [command templates](next.md#m3-routing-and-custom-commands) to run their local shell snippets. |
| `OMP_ZSH_MAGIC_HIGHLIGHT` | `gradient` | Intent preview: `shimmer` sweeps one color (native right-to-left, plugin left-to-right), `gradient` sweeps a moving gradient, `static` holds the shimmer color, `off` disables decoration. Independent of confirmation. |
| `OMP_ZSH_STATUS_SHIMMER` | `shimmer` | Left-to-right single-color sweep on active working labels; `off` disables it. `NO_COLOR`, `REDUCE_MOTION`, and `TERM=dumb` also disable motion. |
| `OMP_ZSH_INTENT_GATE` | `0` | Enable Next's optional prose modifiers; does not enable or disable native omp notices. |
| `OMP_ZSH_PROMPT_BADGE` | `π` | Override leading Starship badge icon/text |
| `OMP_ZSH_PROMPT_EFFORT_LABEL` | `0` | Set to `1` to show uppercase effort label beside the height block |
| `OMP_ZSH_PROMPT_TODO` | `0` | Set to `1` to embed the todo progress badge (`☐ 1/3` / `✓ 3/3`) directly inside `[custom.omp]` (useful when `format` omits `$all`) |
| `OMP_ZSH_PROMPT_TODO_ICON` | unset | Override the todo badge icon in `omp-starship-model --todo` (defaults: `☐` open, `✓` all completed) |
| `OMP_ZSH_PROMPT_TODO_GOAL` | `1` | Append goal status directly after todos inside `omp-starship-model --todo` (`[custom.omp_todo]`); set to `0` to keep `--todo` strictly todos |
| `OMP_ZSH_PROMPT_GOAL` | `0` | Set to `1` to embed the goal status badge (`◎ goal` / `⏸ goal` / `⚠ goal` / `✓ goal`) directly inside `[custom.omp]` right after todos |
| `OMP_ZSH_PROMPT_GOAL_ICON` | unset | Override the goal badge icon in `omp-starship-model --goal` (defaults: `◎` active, `⏸` paused, `⚠` budget-limited, `✓` complete) |
| `OMP_ZSH_OSC133` | `auto` | Emit OSC 133 `C`/`D` prompt/output boundary markers around `:` commands (`auto`, `on`, or `off`) |
| `OMP_ZSH_AGENT` | unset (`build`) | Active shell-scoped primary agent managed by `:agent` / `Alt-A`; displayed as a Starship badge when non-default |
| `OMP_ZSH_AGENT_BADGE` | auto | Optional glyph displayed next to `OMP_ZSH_AGENT` in Starship (auto-derived from agent frontmatter `badge:` or built-in defaults) |
| `OMP_ZSH_AGENT_CYCLE_KEY` | `^[a` (`Alt-A`) | ZLE keybinding to cycle primary agents (`build → plan → ask → <custom>`); set to `""` to disable |
| `OMP_ZSH_PASTE_IMAGE_KEY` | `^[v` (`Alt-V`) | ZLE keybinding to paste clipboard images/screenshots/files inline as `@path` (`Ctrl-V` also triggers on `:` lines); set to `""` to disable |
| `OMP_ZSH_NEWLINE_KEY` | unset | Optional extra ZLE keybinding to insert a newline (`Shift+Enter`, `Ctrl+Enter`, `Alt+Enter`, `Ctrl+J`, and trailing `\` + `Enter` are bound by default) |
| `OMP_ZSH_PASTE_COLLAPSE_LINES` | `6` | Collapse non-path pastes on `:` lines with at least this many lines into `[Paste #N, +M lines]` (`0` disables line threshold) |
| `OMP_ZSH_PASTE_COLLAPSE_CHARS` | `400` | Collapse non-path pastes on `:` lines exceeding this many characters into `[Paste #N, K chars]` (`0` disables char threshold) |
| `NO_COLOR` | unset | Disable ANSI color escapes in `omp-starship-model` |

### Execution & Approvals
| Variable | Default | Description |
|---|---|---|
| `OMP_ZSH_SERVICE_TIER` | unset | Active service tier (`priority`, `ultrafast`, `flex`) managed by `:fast` / `:slow` and forwarded via `--service-tier` |
| `OMP_ZSH_APPROVAL_MODE` | unset | Override `tools.approvalMode` (`always-ask`, `always-ask-cached`, `write`, `yolo`) for inline `:` prompts |
| `OMP_ZSH_ALLOW_HOME` | `0` | Set to `1` to pass `--allow-home` to `omp` |
| `OMP_ZSH_TEST_CMD` / `OMP_ZSH_LINT_CMD` | unset | Override auto-detected project commands for `:test` and `:lint` |
| `OMP_ZSH_AUTO_RETRY` | `1` | Automatically retry transient rate-limit (`429`), provider `5xx`/overloaded, and network errors with exponential backoff; status rows show a sanitized failure reason and countdown honoring `Retry-After` when available |
| `OMP_ZSH_RETRY_BASE_WAIT` | `2` | Initial exponential backoff wait in seconds before the first retry |
| `OMP_ZSH_RETRY_MAX_WAIT` | `1200` | Maximum exponential backoff wait cap in seconds (default: `1200` = 20 minutes); also clamps `Retry-After` headers |
| `OMP_ZSH_RETRY_MAX_ATTEMPTS` | `12` | Maximum automatic retry attempts per turn on transient errors (`0` disables retries) |

### TUI & Shell Command Context
| Variable | Default | Description |
|---|---|---|
| `OMP_ZSH_INHERIT_TUI` | `1` | Set to `0` to disable wrapping plain `omp` (handoff still applies to `:tui`) |
| `OMP_ZSH_TERM_CONTEXT` | `1` | Set to `0` to disable Tier 1 shell command capture |
| `OMP_ZSH_TERM_CONTEXT_TUI` | `1` | Set to `0` to stop passing pending shell context into `:tui` / plain `omp` |
| `OMP_ZSH_TERM_MAX_COMMANDS` | `5` | Max recent commands injected per turn |
| `OMP_ZSH_TERM_TTL_SECONDS` | `900` | Drop commands older than this many seconds (`0` disables TTL) |
| `OMP_ZSH_TERM_BUFFER_SIZE` | `20` | In-memory shell ring buffer capacity across repos |

### Terminal output capture

On `v2-next`, `:settings omp-zsh` controls the pane backend and limits for the current shell. Use exports for persistence. Changes apply to the next turn, not one already running. A change that needs a fresh RPC child must wait until native planning is off. [Preview and pipe examples](context.md#preview-terminal-output).

| Variable | Default | Effect |
|---|---|---|
| `OMP_ZSH_SCROLLBACK` | `1` | Set to `0` to disable the pane tool and local pane preview. Explicit pipes still work. |
| `OMP_ZSH_SCROLLBACK_BACKEND` | `auto` | `tmux`, `zellij`, `kitty`, `wezterm`, `iterm2` or `off`. A forced backend still requires an identified pane. |
| `OMP_ZSH_SCROLLBACK_MAX_LINES` | `120` | Default tail length. If explicitly set, also caps tool requests and previews. Range: 1–500. |
| `OMP_ZSH_SCROLLBACK_MAX_BYTES` | `16384` | UTF-8 payload limit in bytes, 512–131072. |
| `OMP_ZSH_PIPE_MAX_LINES`, `OMP_ZSH_PIPE_MAX_BYTES` | Inherit the pane limits | Optional separate caps for explicit pipes, with the same ranges. |

### M4 settings (`v2-next`)

Use `OMP_ZSH_DAEMON=1` and export these before loading the plugin. See [M4 quick start](next.md#m4-quick-start) for a first team and [predictive ZLE](next.md#predictive-zle) for keybindings and model requirements.

| Variable | Default | Effect |
|---|---|---|
| `OMP_ZSH_TEAM` | `0` | Allow ordinary lead turns to initiate a team without a preceding `:team create`. |
| `OMP_ZSH_KIBITZER` | `0` | Show local, source-labelled recall hints; no additional model request. |
| `OMP_ZSH_PREDICT_WORD` | `0` | Enable native word completions in prompt drafts. Uses a sessionless local OMP process when no matching chat is running. |
| `OMP_ZSH_PREDICT_NEXT` | Follow `composer.predictions` (on in OMP 19.8.14) | Allow one additional billed request on the active model after eligible turns. Shift-Right or Alt-Right accepts a matching suggestion without sending. `0` opts out in Zsh; `1` still respects OMP's opt-out. |
| `OMP_ZSH_INTENT_MODEL` | unset | Exact `provider/model` for ambiguous prose. Only a configured loopback OpenAI-compatible endpoint is eligible. |

### Persistent Daemon & Live HUD (`v2-next`)
| Variable | Default | Description |
|---|---|---|
| `OMP_ZSH_DAEMON` | `0` (`1` when `OMP_ZSH_NEXT=1`) | Set to `1` to enable per-shell `omp-zshd` persistent RPC supervisor (live todos, mid-turn steering/queue, warm turns, `:tui` lease handoff) |
| `OMP_ZSH_EXEC_MODE` | `hybrid` (in `tmux`), `inline` (else) | Execution mode under `omp-zshd`: `hybrid` (main scrollback + docked `tmux` HUD), `split` (immediate Zsh prompt + streaming HUD pane), or `inline` |
| `OMP_ZSH_TMUX_TODO` | `auto` | When to auto-open the docked `tmux` HUD pane: `auto` (on todos, subagents, approvals, or turn >1.5 s), `always`, or `off` |
| `OMP_ZSH_TMUX_TODO_AUTOCLOSE` | `done` | When to autoclose the `tmux` HUD pane: `done` (after idle with no open todos/approvals/draft), `idle`, or `never` |
| `OMP_ZSH_TMUX_AUTO_DELAY_MS` | `1500` | Milliseconds before `OMP_ZSH_TMUX_TODO=auto` opens the HUD pane for a running turn without todos |
| `OMP_ZSH_HUD_POSITION` | `auto` | Dock split direction: `auto` (right when window width ≥ 130 cols, else bottom), `right`, or `bottom` |
| `OMP_ZSH_HUD_SIZE` | auto | Override HUD pane width (right) or height (bottom) in terminal cells |
| `OMP_ZSH_HUD_FOCUS_KEY` | `^[i` (`Alt-I`) | ZLE keybinding to focus/open the `tmux` HUD pane (also works mid-turn as HUD focus / inline steer); set to `""` to disable |

---

## `zsh-vi-mode` Compatibility

`omp-zsh` automatically registers its widget binder (`_omp_zsh_bind_widgets`) in `zvm_after_init_commands`, so `zsh-vi-mode` will not clobber `accept-line` interception or `Tab` (`^I`) completion on `:` lines in `viins`/`emacs` keymaps.

---

## Zsh Syntax Highlighting Styles

When `zsh-syntax-highlighting` is installed, `omp-zsh` wraps `_zsh_highlight_highlighter_main_paint` so lines starting with `:` are highlighted as `omp-zsh` syntax rather than shell errors. Customize any style via `ZSH_HIGHLIGHT_STYLES`:

| Style Key | Default | Matches |
|---|---|---|
| `omp-prefix` | `fg=cyan,bold` | Leading `:` (and `::` Git UI prefix) |
| `omp-command` | `fg=green,bold` | Valid `:<cmd>` commands and aliases |
| `omp-agent` | `fg=yellow,bold` | Recognized one-shot `:<agent> <prompt>` agent names (e.g. `:scout`, `:reviewer`, custom `.omp/agents/*.md`) |
| `omp-command-unknown` | `fg=red,bold` | Unknown commands or invalid effort/subcommand tokens |
| `omp-subcommand` | `fg=yellow` | Subcommands (`list`, `find`, `reset`, `soft`, `elide`, `all`, `anon`, `show`, `use`, etc.) |
| `omp-flag` | `fg=cyan` | Flags (`--all`, `--cwd`, `--any`, `--themes`, `--gist`, `-f`, etc.) |
| `omp-model` | `fg=cyan` | `provider/model` specs |
| `omp-effort` | `fg=magenta,bold` | `:effort` suffixes and effort levels |
| `omp-arg` | `none` | General command arguments |
| `omp-prompt` | `none` | Natural-language prompt body |
| `omp-file-ref` | `fg=cyan,underline` | `@file` mentions inside prompts |
| `omp-paste-ref` | `fg=magenta,bold` | Collapsed `[Paste #N, +M lines]` / `[Paste #N, K chars]` markers inside prompts |
| `omp-inline-code` | `fg=yellow` | Matched `` `inline code` `` spans inside prompts |
