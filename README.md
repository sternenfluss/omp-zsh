# omp-zsh

Zsh inline `:` command integration and session-aware Starship prompt indicator for Oh My Pi (`omp`).

## Features
- **Shell-scoped sessions:** Every new Zsh shell starts clean; the first `: <prompt>` creates a fresh `omp` session and subsequent `:` prompts in that shell continue only that session (`--resume <session-id>`).
- **Accurate session model in Starship:** Displays the active session's live model and thinking level from its `.jsonl` file (`● provider/model:effort`), falling back to `.omp/config.yml` or `~/.omp/agent/config.yml` when no session is active.
- **Clean prompt line:** Keeps `: <prompt>` intact on screen and in Zsh history instead of rewriting `BUFFER` to `omp -p ...`.
- **Styled streaming output:** Dim-grey `Working...` / `Thinking...` spinner, dim tool execution traces, streaming Markdown formatting, and `bat`-backed syntax highlighting for fenced code blocks.

## Inline Commands
| Command | Action |
|---|---|
| `: <prompt>` | Send prompt inline (fresh session on first use, continues within this shell) |
| `:/new` | Clear current shell session so the next `:` starts fresh |
| `:/tui` | Open current shell session in full interactive `omp` TUI |
| `:/resume <id>` | Attach this shell to an existing session by ID prefix |
| `:/model [spec\|reset]` | Show, override, or reset model for this shell |
| `:/status` | Show current shell session ID, file, and model |
| `:/help` | Show inline command reference |

Prefix with a leading space (` : ...`) to run Zsh's builtin `:` directly.

## Environment Variables
- `OMP_ZSH_SHOW_THINKING=1` — stream full dimmed italic thinking blocks instead of a compact single-line `Thinking...` preview.
- `OMP_ZSH_ALLOW_HOME=1` — pass `--allow-home` to `omp`.
