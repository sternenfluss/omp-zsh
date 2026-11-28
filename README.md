# omp-zsh

Zsh inline `:` command integration, interactive `fzf` pickers, inline tool approvals, and session-aware Starship prompt indicator for Oh My Pi (`omp`).

## Highlights
- **Shell-scoped sessions & TUI handoff:** Every new Zsh shell starts clean; `: <prompt>` creates and continues a session scoped to that shell. Exiting `:tui` or plain `omp` automatically hands both the active session and any model/thinking switch back to Zsh.
- **Tier 1 shell command context:** Passively records recent non-sensitive shell commands (`cmd`, exit code, `cwd`, timestamp) per shell and injects only the unsent, same-repo delta into your next turn via a bundled `omp` extension—preserving prompt prefix caching.
- **Interactive inline approvals (RPC mode):** Runs inline prompts over `omp --mode rpc`, rendering tool approval prompts directly on `/dev/tty` instead of failing closed.
- **Interactive pickers & slash commands:** Fuzzy-search models (`:model`), sessions (`:sessions`), off-transcript side questions (`:btw`), and copyable artifacts (`:copy`) via `fzf`, plus `:compact`, `:handoff`, `:shake`, `:clear`, `:fork`, `:rename`, `:pin`, `:export`, `:share`, `:dump`, `:context`, `:usage`, `:stats`, `:commit`.
- **Fast Starship indicator:** ~1–2 ms cached indicator showing `π`, live context tokens, cumulative session cost, deterministic provider-colored model name, and a height-stepped thinking-effort meter (`▁▂▃▄▅▆▇█`).
- **Dedicated Zsh syntax highlighting:** Overrides `zsh-syntax-highlighting` on `:` lines so prompts, `@file` mentions, `` `code` `` spans, and `:<cmd>` / `:/<cmd>` commands highlight cleanly.

## Documentation
- [**Inline Command Reference**](docs/commands.md) — every `:` command, aliases, flags, and `fzf` keybindings
- [**Context & Session Handling**](docs/context.md) — shell-scoped sessions, TUI handoff, Tier 1 command context, `:compact`/`:clear`/`:btw` semantics
- [**Configuration & Customization**](docs/configuration.md) — install methods, Starship setup, persistent default models, env vars, syntax-highlighting styles
- [**Architecture**](docs/architecture.md) — component layout, ZLE/RPC flows, and test suites

## Prerequisites
- **Required:** `zsh`, `bun` (≥ 1.1), `omp` (Oh My Pi)
- **Optional (recommended):** `fzf` (interactive pickers), `bat` (code block highlighting), `starship` (prompt indicator), `zsh-syntax-highlighting` (custom `:` highlighting)

## Quick Install
```sh
curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/HEAD/install.sh | sh
exec zsh
```
This installs to `~/.local/share/omp-zsh`, symlinks `omp-zsh` and `omp-starship-model` into `~/.local/bin`, updates `~/.zshrc`, and adds `[custom.omp]` to `~/.config/starship.toml` if present.

Other install methods (pinned `--version 0.5.0`, Bun global package, Oh My Zsh, Zinit, Zap, Sheldon, `--link` dev checkout) and Starship setup live in [docs/configuration.md](docs/configuration.md).

```sh
omp-zsh doctor            # verify dependencies & files
omp-zsh update            # update in place (--check, --version 0.5.0)
omp-zsh uninstall         # clean removal
```

## Quick Command Overview
| Command | Action |
|---|---|
| `: <prompt>` | Send prompt inline (space required after `:`; continues within this shell) |
| `:model [spec\|list\|reset]` | Pick or switch shell model (`:effort [level\|pick\|reset]` for thinking level) |
| `:sessions [q\|list]` | Interactive session picker (`:resume`, `:continue`, `:pin`, `:unpin`, `:rename`, `:fork`, `:delete`, `:new`) |
| `:compact` / `:clear` / `:shake` / `:handoff` | Manage active session context (`:context` for token breakdown, `:ctx` for shell command trace) |
| `:btw [q\|+ q\|list\|@id]` | Off-transcript side questions, multi-turn follow-ups, and interactive topic browser |
| `:copy` / `:dump` / `:export` / `:share` | Extract replies/code/cmds/links/artifacts, print Markdown, export HTML, or share |
| `:usage` / `:stats` / `:commit` | Delegate to `omp usage`, `omp stats`, `omp commit` |
| `:tui` / `:status` / `:help` | Open current session in `omp` TUI, inspect shell state, or show help |

Both `:<cmd>` and `:/<cmd>` work for meta-commands. Prefix with a leading space (` : ...`) to run Zsh's builtin `:` directly. See [docs/commands.md](docs/commands.md) for full details and keybindings.

## Development
```sh
bun test
```
