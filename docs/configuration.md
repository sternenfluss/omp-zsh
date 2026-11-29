# Configuration, Installation & Customization

## Prerequisites

- **Required:** `zsh`, `bun` (≥ 1.1), `omp` (Oh My Pi), `fzf`
- **Optional:**
  - `bat` — syntax-highlighted fenced code blocks in streamed replies
  - `starship` — live session/model/token/cost/effort prompt indicator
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
curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/HEAD/install.sh | sh -s -- --version 0.5.7
# or switch an existing installation:
omp-zsh update --version 0.5.7
```
Environment variables `OMP_ZSH_VERSION=0.5.7` or `OMP_ZSH_REF=<branch|tag|sha>` are also supported.

### Bun global package
```sh
bun add -g github:sternenfluss/omp-zsh
# Or pin a tag:
bun add -g github:sternenfluss/omp-zsh#v0.5.7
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
- **Zinit:** `zinit light sternenfluss/omp-zsh` *(pin: `zinit ice ver"v0.5.7"; zinit light sternenfluss/omp-zsh`)*
- **Zap:** `plug "sternenfluss/omp-zsh"` *(pin: `plug "sternenfluss/omp-zsh" "v0.5.7"`)*
- **Sheldon:**
  ```toml
  [plugins.omp-zsh]
  github = "sternenfluss/omp-zsh"
  # tag = "v0.5.7"
  ```
- **Local development checkout:**
  ```sh
  git clone https://github.com/sternenfluss/omp-zsh.git
  cd omp-zsh && ./install.sh --link
  ```

### Update & Uninstall
```sh
omp-zsh update            # update in place (git, Bun global, or copy install)
omp-zsh update --check    # check without modifying files
omp-zsh uninstall         # remove hooks, symlinks, and installed files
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

# Optional top-line todo and goal badges (render automatically inside `$all` when active session has todos/goal)
[custom.omp_todo]
command = 'omp-starship-model --todo'
when = 'test -n "$OMP_ZSH_SESSION_FILE" && command -v omp-starship-model >/dev/null 2>&1'
format = '($output )'

[custom.omp_goal]
command = 'omp-starship-model --goal'
when = 'test -n "$OMP_ZSH_SESSION_FILE" && command -v omp-starship-model >/dev/null 2>&1'
format = '($output )'
```

### Indicator Format
- **Active session (`[custom.omp]`):** bright magenta-violet `π`, latest context token count (e.g. `24.3k`), cumulative session cost (e.g. `$0.42`), deterministic provider-colored `provider/model`, height-stepped thinking-effort block, and optional service-tier glyph (`⚡` fast, `⚡⚡` ultra, `▽` slow).
- **Todo badge (`[custom.omp_todo]`):** hidden when idle or at 0 todos; colored (`π ☐ 1/3`) while tasks remain open and muted (`π ✓ 3/3`) when all tasks are completed (respects `OMP_ZSH_PROMPT_BADGE` and `OMP_ZSH_PROMPT_TODO_ICON`). Shares the same ~1–2 ms `mtime:size` cache as `[custom.omp]`. In a clean Starship config (using `$all`), `[custom.omp_todo]` sits on the top prompt line automatically while `${custom.omp}` stays in `right_format`. If your `format` omits `$all`, either place `${custom.omp_todo}` explicitly or set `OMP_ZSH_PROMPT_TODO=1` to embed the badge inside `[custom.omp]`.
- **Goal badge (`[custom.omp_goal]`):** placed right after `[custom.omp_todo]` (hidden when idle or when the session has no goal); shows cyan `π ◎ goal [25%]` while active, yellow `π ⏸ goal [25%]` when paused, red `π ⚠ goal [100%]` when budget-limited, and muted `π ✓ goal` when complete (respects `OMP_ZSH_PROMPT_BADGE` and `OMP_ZSH_PROMPT_GOAL_ICON`). Shares the same `v4:` ~1–2 ms cache as `[custom.omp]` and `[custom.omp_todo]`. Set `OMP_ZSH_PROMPT_GOAL=1` to embed the badge directly inside `[custom.omp]` right after todos.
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

Set `OMP_ZSH_PROMPT_EFFORT_LABEL=1` to append the uppercase level name next to the glyph (e.g. `▆ HIGH`). Respects `NO_COLOR`.

---

## Persistent Default Model

`:model` and `:effort` apply to the **current shell** via `OMP_ZSH_MODEL_OVERRIDE`. To persist a default across all new shells, use `:changemodel` (alias `:cm`):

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

## Environment Variables

### Display & Prompt
| Variable | Default | Description |
|---|---|---|
| `OMP_ZSH_SHOW_THINKING` | `0` | Set to `1` to stream full dimmed italic thinking blocks instead of a single-line `Thinking...` status |
| `OMP_ZSH_PROMPT_BADGE` | `π` | Override leading Starship badge icon/text |
| `OMP_ZSH_PROMPT_EFFORT_LABEL` | `0` | Set to `1` to show uppercase effort label beside the height block |
| `OMP_ZSH_PROMPT_TODO` | `0` | Set to `1` to embed the todo progress badge (`☐ 1/3` / `✓ 3/3`) directly inside `[custom.omp]` (useful when `format` omits `$all`) |
| `OMP_ZSH_PROMPT_TODO_ICON` | unset | Override the todo badge icon in `omp-starship-model --todo` (defaults: `☐` open, `✓` all completed) |
| `OMP_ZSH_PROMPT_GOAL` | `0` | Set to `1` to embed the goal status badge (`◎ goal` / `⏸ goal` / `⚠ goal` / `✓ goal`) directly inside `[custom.omp]` right after todos |
| `OMP_ZSH_PROMPT_GOAL_ICON` | unset | Override the goal badge icon in `omp-starship-model --goal` (defaults: `◎` active, `⏸` paused, `⚠` budget-limited, `✓` complete) |
| `OMP_ZSH_OSC133` | `auto` | Emit OSC 133 `C`/`D` prompt/output boundary markers around `:` commands (`auto`, `on`, or `off`) |
| `NO_COLOR` | unset | Disable ANSI color escapes in `omp-starship-model` |
### Execution & Approvals
| Variable | Default | Description |
|---|---|---|
| `OMP_ZSH_SERVICE_TIER` | unset | Active service tier (`priority`, `ultrafast`, `flex`) managed by `:fast` / `:slow` and forwarded via `--service-tier` |
| `OMP_ZSH_APPROVAL_MODE` | unset | Override `tools.approvalMode` (`always-ask`, `always-ask-cached`, `write`, `yolo`) for inline `:` prompts |
| `OMP_ZSH_ALLOW_HOME` | `0` | Set to `1` to pass `--allow-home` to `omp` |
| `OMP_ZSH_TEST_CMD` / `OMP_ZSH_LINT_CMD` | unset | Override auto-detected project commands for `:test` and `:lint` |
### TUI & Shell Command Context
| Variable | Default | Description |
|---|---|---|
| `OMP_ZSH_INHERIT_TUI` | `1` | Set to `0` to disable wrapping plain `omp` (handoff still applies to `:tui`) |
| `OMP_ZSH_TERM_CONTEXT` | `1` | Set to `0` to disable Tier 1 shell command capture |
| `OMP_ZSH_TERM_CONTEXT_TUI` | `1` | Set to `0` to stop passing pending shell context into `:tui` / plain `omp` |
| `OMP_ZSH_TERM_MAX_COMMANDS` | `5` | Max recent commands injected per turn |
| `OMP_ZSH_TERM_TTL_SECONDS` | `900` | Drop commands older than this many seconds (`0` disables TTL) |
| `OMP_ZSH_TERM_BUFFER_SIZE` | `20` | In-memory shell ring buffer capacity across repos |

---

## `zsh-vi-mode` Compatibility

`omp-zsh` automatically registers its widget binder (`_omp_zsh_bind_widgets`) in `zvm_after_init_commands`, so `zsh-vi-mode` will not clobber `accept-line` interception or `Tab` (`^I`) completion on `:` lines in `viins`/`emacs` keymaps.

---

## Zsh Syntax Highlighting Styles

When `zsh-syntax-highlighting` is installed, `omp-zsh` wraps `_zsh_highlight_highlighter_main_paint` so lines starting with `:` are highlighted as `omp-zsh` syntax rather than shell errors. Customize any style via `ZSH_HIGHLIGHT_STYLES`:

| Style Key | Default | Matches |
|---|---|---|
| `omp-prefix` | `fg=cyan,bold` | Leading `:` |
| `omp-command` | `fg=green,bold` | Valid `:<cmd>` / `:/<cmd>` commands |
| `omp-command-unknown` | `fg=red,bold` | Unknown commands or invalid effort/subcommand tokens |
| `omp-subcommand` | `fg=yellow` | Subcommands (`list`, `find`, `reset`, `soft`, `elide`, `all`, `anon`, `show`, `use`, etc.) |
| `omp-flag` | `fg=cyan` | Flags (`--all`, `--cwd`, `--any`, `--themes`, `--gist`, `-f`, etc.) |
| `omp-model` | `fg=cyan` | `provider/model` specs |
| `omp-effort` | `fg=magenta,bold` | `:effort` suffixes and effort levels |
| `omp-arg` | `none` | General command arguments |
| `omp-prompt` | `none` | Natural-language prompt body |
| `omp-file-ref` | `fg=cyan,underline` | `@file` mentions inside prompts |
| `omp-inline-code` | `fg=yellow` | Matched `` `inline code` `` spans inside prompts |
