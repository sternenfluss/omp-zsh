# omp-zsh

Zsh inline `:` command integration and session-aware Starship prompt indicator for Oh My Pi (`omp`).

## Features
- **Shell-scoped sessions:** Every new Zsh shell starts clean; the first `: <prompt>` creates a fresh `omp` session and subsequent `:` prompts in that shell continue only that session (`--resume <session-id>`).
- **Interactive model switching:** Fuzzy-search configured and recently used models via `fzf` (`:/model`), with live thinking-effort selection (`Ctrl-T`), full catalog toggle (`Ctrl-A`), and `:effort` shorthand (`:/model :medium`).
- **Interactive session management:** Browse, search, preview, attach, continue, or open sessions in TUI directly from the shell (`:/sessions`, `:/resume`, `:/continue`).
- **Accurate session model in Starship:** Displays the active model override or live session model/thinking level from its `.jsonl` file (`● provider/model:effort`), falling back to `.omp/config.yml` or `~/.omp/agent/config.yml`.
- **Dedicated Zsh syntax highlighting:** Overrides `zsh-syntax-highlighting` on lines starting with `:` so natural-language prompts are not marked as shell syntax errors, `@file` mentions and `` `inline code` `` are highlighted, and valid `:/` commands highlight cleanly (unknown `:/foo` commands show in red).
- **Clean prompt line & styled streaming output:** Keeps `: <prompt>` intact on screen and in Zsh history; streams dim-grey `Working...` / `Thinking...` spinner, dim tool traces, Markdown formatting, and `bat`-backed code highlighting.

## Inline Commands
| Command | Action |
|---|---|
| `: <prompt>` | Send prompt inline (fresh session on first use, continues within this shell) |
| `:/model` | Open interactive `fzf` model picker (`Enter` select, `Ctrl-T` +effort, `Ctrl-A` all catalog, `Ctrl-R` configured, `Ctrl-X` reset) |
| `:/model <spec\|query>` | Switch directly (`provider/model[:effort]`, `:effort` shorthand, unique match, or pre-filtered `fzf` picker) |
| `:/model list [query]` | List configured models (add `--all` for full catalog; alias: `:/models`) |
| `:/model reset` | Clear shell model override |
| `:/sessions [query]` | Open interactive `fzf` session picker with live conversation preview (`Enter` attach, `Ctrl-O` open TUI, `Ctrl-L` this dir, `Ctrl-A` all dirs, `Ctrl-N` new; aliases: `:/session`, `:/s`) |
| `:/sessions list [q]` | Print recent sessions (add `--cwd` to filter to current directory) |
| `:/resume [id\|query]` | Attach by session ID prefix, search query, or interactive picker (no arg) |
| `:/continue [--any]` | Attach to the most recent session in current directory (falls back to latest global; alias: `:/c`) |
| `:/new` | Clear current shell session so the next `:` starts fresh |
| `:/tui` | Open current shell session in full interactive `omp` TUI |
| `:/status` | Show current shell session ID, file, model, and override |
| `:/help` | Show inline command reference |

Prefix with a leading space (` : ...`) to run Zsh's builtin `:` directly.

## Syntax Highlighting Styles
All `omp-zsh` highlight rules can be customized via `ZSH_HIGHLIGHT_STYLES`:
- `omp-prefix` (`fg=cyan,bold`) — leading `:`
- `omp-command` (`fg=green,bold`) — valid `:/...` meta-commands
- `omp-command-unknown` (`fg=red,bold`) — unknown `:/...` commands or invalid effort levels
- `omp-subcommand` (`fg=yellow`) — subcommands (`list`, `find`, `reset`, etc.)
- `omp-flag` (`fg=cyan`) — flags (`--all`, `--cwd`, `--any`)
- `omp-model` (`fg=cyan`) & `omp-effort` (`fg=magenta,bold`) — `provider/model` and `:effort`
- `omp-prompt` (`none`), `omp-file-ref` (`fg=cyan,underline`), `omp-inline-code` (`fg=yellow`) — natural-language prompts

## Environment Variables
- `OMP_ZSH_SHOW_THINKING=1` — stream full dimmed italic thinking blocks instead of a compact single-line `Thinking...` preview.
- `OMP_ZSH_ALLOW_HOME=1` — pass `--allow-home` to `omp`.
