# omp-zsh

Zsh inline `:` command integration and session-aware Starship prompt indicator for Oh My Pi (`omp`).

## Features
- **Shell-scoped sessions with TUI handoff:** Every new Zsh shell starts clean; the first `: <prompt>` creates a fresh `omp` session and subsequent `:` prompts continue it (`--resume`). Quitting interactive `omp` (launched via `:tui` or plain `omp`) automatically hands its active session back to the Zsh shell.
- **Shell command context (Tier 1):** Automatically captures recent non-sensitive shell commands (`cmd`, exit code, `cwd`, timestamp) per shell and injects only the unsent, same-repo delta into your next `: <prompt>`, `:tui`, or `omp` turn via a bundled `omp` extension—keeping prompt caches intact and raw user prompts clean.
- **Interactive inline approvals (RPC mode):** Runs inline prompts over `omp --mode rpc`, so tool approval prompts (`always-ask`, `always-ask-cached`, `write`, `tools.restrictedFolders`, critical `bash` overrides) render interactively right in your terminal via `/dev/tty` instead of failing closed.
- **Interactive model switching:** Fuzzy-search configured and recently used models via `fzf` (`:model`), with live thinking-effort selection (`Ctrl-T`), full catalog toggle (`Ctrl-A`), and `:effort` shorthand (`:model :medium`).
- **Interactive session management:** Browse, search, preview, attach, continue, or open sessions in TUI directly from the shell (`:sessions`, `:resume`, `:continue`).
- **Rich Starship prompt indicator:** Bright magenta-violet `π` icon with live context tokens, cumulative session cost, deterministic provider-colored model name, and a height-stepped solid-block thinking-effort meter (`▁▂▃▄▅▆▇█`) when in a session, plus a muted default indicator when idle.
- **Dedicated Zsh syntax highlighting:** Overrides `zsh-syntax-highlighting` on lines starting with `:` so natural-language prompts (`: ...`) are not marked as shell syntax errors, `@file` mentions and `` `inline code` `` are highlighted, and valid `:<cmd>` / `:/<cmd>` commands highlight cleanly (unknown commands show in red).
- **Clean prompt line & styled streaming output:** Keeps `: <prompt>` intact on screen and in Zsh history; streams dim-grey `Working...` / `Thinking...` spinner, dim tool traces, Markdown formatting, and `bat`-backed code highlighting.

## Prerequisites
- **Required:** `zsh`, `bun` (≥ 1.1), `omp` (Oh My Pi)
- **Optional:** `fzf` (interactive `:model` and `:sessions` pickers), `bat` (code block syntax highlighting), `starship` (live model prompt indicator), `zsh-syntax-highlighting` (custom `:` highlighting)

## Installation

### Quick install (recommended)
```sh
curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/HEAD/install.sh | sh
exec zsh
```
This installs to `~/.local/share/omp-zsh`, links `omp-zsh` and `omp-starship-model` into `~/.local/bin`, adds a marked `source` block to `~/.zshrc`, and appends `[custom.omp]` to `~/.config/starship.toml` if present.

### Install a specific version
Pass `--version <ver>` (accepts `0.5.0` or `v0.5.0`) or `--ref <branch|tag|sha>`:
```sh
# Fresh install of a pinned release
curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/HEAD/install.sh | sh -s -- --version 0.5.0

# Or switch an existing installation to any release tag (upgrade or downgrade)
omp-zsh update --version 0.5.0
```
You can also set `OMP_ZSH_VERSION=0.5.0` (or `OMP_ZSH_REF=<ref>`).

### Bun global package
```sh
bun add -g github:sternenfluss/omp-zsh
# Or pin a specific release tag:
bun add -g github:sternenfluss/omp-zsh#v0.5.0
```
Then add to `~/.zshrc`:
```zsh
eval "$(omp-zsh init)"
```

### Zsh plugin managers
The repository root contains `omp-zsh.plugin.zsh` and automatically adds `bin/` to `$PATH`:

- **Oh My Zsh:**
  ```sh
  git clone https://github.com/sternenfluss/omp-zsh.git "${ZSH_CUSTOM:-$HOME/.oh-my-zsh/custom}/plugins/omp-zsh"
  ```
  Add `omp-zsh` to `plugins=(...)` in `~/.zshrc` (or run `./install.sh --omz`).
- **Zinit:** `zinit light sternenfluss/omp-zsh` *(pin version: `zinit ice ver"v0.5.0"; zinit light sternenfluss/omp-zsh`)*
- **Zap:** `plug "sternenfluss/omp-zsh"` *(pin version: `plug "sternenfluss/omp-zsh" "v0.5.0"`)*
- **Sheldon:**
  ```toml
  [plugins.omp-zsh]
  github = "sternenfluss/omp-zsh"
  # tag = "v0.5.0"
  ```
- **Manual / local development checkout:**
  ```sh
  git clone https://github.com/sternenfluss/omp-zsh.git
  cd omp-zsh && ./install.sh --link
  ```

Run `omp-zsh doctor` at any time to verify required and optional dependencies.

### Starship prompt setup
If you use [Starship](https://starship.rs), add `${custom.omp}` to `right_format` (or `format`) and include the module block (run `omp-zsh starship` to print it):
```toml
right_format = '${custom.omp}'

[custom.omp]
command = 'omp-starship-model'
when = 'command -v omp-starship-model >/dev/null 2>&1'
format = '$output'
```

Effort height blocks: `▁` off, `▂` minimal, `▃` low, `▄` auto, `▅` medium, `▆` high, `▇` xhigh, `█` max.

### Update
```sh
omp-zsh update
# Check for updates without modifying files:
omp-zsh update --check
# Upgrade or downgrade to a specific release tag:
omp-zsh update --version 0.5.0
```
Works in place for git checkouts (default `install.sh`, Oh My Zsh, Zinit/Zap/Sheldon, or `--link`), Bun global installs, and non-git copy installs. Refuses to overwrite dirty working trees.

### Uninstall
```sh
omp-zsh uninstall
# or from a local checkout:
./uninstall.sh
```

## Inline Commands
| Command | Action |
|---|---|
| `: <prompt>` | Send prompt inline (at least one space after `:`; fresh session on first use, continues within this shell) |
| `:model` | Open interactive `fzf` model picker (`Enter` select, `Ctrl-T` +effort, `Ctrl-A` all catalog, `Ctrl-R` configured, `Ctrl-X` reset) |
| `:model <spec\|query>` | Switch directly (`provider/model[:effort]`, `:effort` shorthand, unique match, or pre-filtered `fzf` picker) |
| `:model list [query]` | List configured models (add `--all` for full catalog; alias: `:models`) |
| `:model reset` | Clear shell model override |
| `:effort [level\|reset\|pick]` | Show or set thinking effort (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `auto`, `reset`, or `pick`) |
| `:sessions [query]` | Open interactive `fzf` session picker with live conversation preview (`Enter` attach, `Ctrl-O` open TUI, `Ctrl-D` delete, `Ctrl-L` this dir, `Ctrl-A` all dirs, `Ctrl-N` new; aliases: `:session`, `:s`) |
| `:sessions list [q]` | Print recent sessions (add `--cwd` to filter to current directory; pinned sessions sort first with `★`) |
| `:resume [id\|query]` | Attach by session ID prefix, search query, or interactive picker (no arg) |
| `:continue [--any]` | Attach to the most recent session in current directory (falls back to latest global; alias: `:c`) |
| `:pin [id\|query]` / `:unpin [id\|query]` | Pin or unpin the active (or matching) session at the top of `:sessions` and `omp` TUI resume lists |
| `:delete [-f] [id\|query]` | Delete the active session (or a matching/picked session) plus its artifacts & lockfile; refuses sessions held by a running `omp` unless `-f`/`--force` (aliases: `:del`, `:rm`, `:sessions delete`) |
| `:new` | Clear current shell session so the next `:` starts fresh |
| `:clear [-f]` | Clear live model context in-place (appends `reset_boundary`, keeps session ID and history on disk) |
| `:compact [mode] [focus]` | Compact active session context (optional mode: `soft`, `remote`, `snapcompact`, `handoff`) |
| `:handoff [focus]` | Generate a handoff summary for the active session |
| `:shake [elide\|images\|thinking]` | Mechanically prune heavy tool results, images, or thinking blocks from active session |
| `:rename [title]` | Rename active session (omit title to auto-generate) |
| `:fork` | Fork active session into a new session file and switch this shell to it |
| `:btw [q\|+ q\|list\|@id]` | Ask an off-transcript side question (`:btw <q>`), follow up on active/latest topic (`:btw + <q>` or `:btw @<id\|#> <q>`), or open the interactive `fzf` topic browser (`:btw`; `Enter` select & view, `Ctrl-F` select & prefill follow-up; also `:btw list\|show\|use\|new`) |
| `:copy [code\|cmd\|link\|local]` | Copy latest (or `fzf`-picked) reply, code block, shell command, URL, or `local://` artifact to clipboard |
| `:export [--themes] [path]` | Export active session to HTML |
| `:share [--gist]` | Share active session via encrypted link (or secret gist) |
| `:dump [all\|anon] [args]` | Print Markdown transcript (`all` includes pre-`/clear` entries) or anonymize (`anon`) |
| `:context` | Show context window token usage breakdown for active session |
| `:usage [args]` | Show provider usage & rate limits (`omp usage`) |
| `:stats [args]` | Launch or print usage statistics (`omp stats`) |
| `:commit [instructions\|flags]` | Generate commit message and commit changes (`omp commit`) |
| `:tui` | Open current shell session in full interactive `omp` TUI |
| `:ctx [clear\|on\|off]` | Inspect pending shell command context, clear the shell ring buffer, or toggle capture |
| `:status` | Show current shell session ID, file, model, and override |
| `:help` | Show inline command reference |
Commands come directly after `:` with no space (`:model`); the `:/` form (`:/model`) is also supported as an alias. Chat text requires at least one space after `:` (`: explain this`, `: /review`). Prefix with a leading space (` : ...`) to run Zsh's builtin `:` directly.

## Syntax Highlighting Styles
All `omp-zsh` highlight rules can be customized via `ZSH_HIGHLIGHT_STYLES`:
- `omp-prefix` (`fg=cyan,bold`) — leading `:`
- `omp-command` (`fg=green,bold`) — valid `:<cmd>` / `:/<cmd>` meta-commands
- `omp-command-unknown` (`fg=red,bold`) — unknown commands or invalid effort levels
- `omp-subcommand` (`fg=yellow`) — subcommands (`list`, `find`, `reset`, etc.)
- `omp-flag` (`fg=cyan`) — flags (`--all`, `--cwd`, `--any`)
- `omp-model` (`fg=cyan`) & `omp-effort` (`fg=magenta,bold`) — `provider/model` and `:effort`
- `omp-prompt` (`none`), `omp-file-ref` (`fg=cyan,underline`), `omp-inline-code` (`fg=yellow`) — natural-language prompts

## Environment Variables
- `OMP_ZSH_SHOW_THINKING=1` — stream full dimmed italic thinking blocks instead of a compact single-line `Thinking...` preview.
- `OMP_ZSH_ALLOW_HOME=1` — pass `--allow-home` to `omp`.
- `OMP_ZSH_PROMPT_EFFORT_LABEL=1` — show the uppercase effort label next to the solid block in Starship (e.g. `▆ HIGH`).
- `OMP_ZSH_PROMPT_BADGE` — override the leading badge icon/text (default: `π`).
- `OMP_ZSH_INHERIT_TUI=0` — disable automatic session handoff when quitting plain `omp` (still applies to `:tui`).
- `OMP_ZSH_TERM_CONTEXT=0` — disable shell command context capture (default: `1`).
- `OMP_ZSH_TERM_CONTEXT_TUI=0` — disable handing shell command context into `:tui` / plain `omp` (default: `1`).
- `OMP_ZSH_TERM_MAX_COMMANDS` — max recent commands injected per turn (default: `5`).
- `OMP_ZSH_TERM_TTL_SECONDS` — drop commands older than this many seconds (default: `900`; `0` disables TTL).
- `OMP_ZSH_TERM_BUFFER_SIZE` — in-memory shell ring buffer capacity across repos (default: `20`).
- `OMP_ZSH_APPROVAL_MODE` — override `tools.approvalMode` (`always-ask`, `always-ask-cached`, `write`, `yolo`) for inline `:` prompts.

## Development
```sh
bun test
```
