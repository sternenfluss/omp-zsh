# omp-zsh

Zsh inline `:` command integration, interactive `fzf` pickers, inline tool approvals, and session-aware Starship prompt indicator for Oh My Pi (`omp`).

## Highlights
- **Shell-scoped sessions & TUI handoff:** Every new Zsh shell starts clean; `: <prompt>` creates and continues a session scoped to that shell. Exiting `:tui` or plain `omp` automatically hands both the active session and any model/thinking switch back to Zsh.
- **Tier 1 shell command context:** Passively records recent non-sensitive shell commands (`cmd`, exit code, `cwd`, timestamp) per shell and injects only the unsent, same-repo delta into your next turn via a bundled `omp` extension—preserving prompt prefix caching.
- **Interactive inline approvals (RPC mode):** Runs inline prompts over `omp --mode rpc`, rendering tool approval prompts directly on `/dev/tty` instead of failing closed.
- **Interactive pickers, autonomous goals, planning & git workflow:** Foreground autonomous `:goal` (`:>`) loop with clean `Ctrl-C` pause, read-only `:plan` & 2-step `:architect` (`:arch`, with `--yolo`/`--prewalk` & auto model restore), [unified Git workflow](docs/commands.md#git-panel-and-reviews) (`:git ui`, `:review`, `:diff --ask`, `:commit`, `:commit-preview`/`:cp`, reversible `:undo`, `:gs`, `:stash`, `:gb`, `:wt`, `::` UI prefix), unified git-graph session family browser (`:tree`) and rewind picker (`:branch`/`:rewind`), fuzzy-search models (`:model`, `:cm`), multi-select batch-delete sessions (`:sessions`), off-transcript side questions (`:btw`/`:;`), task board (`:todo`), skills (`:skills`), extensions (`:status`), any-path `:move`/`:dirs`, and copyable artifacts (`:copy`) via responsive `fzf`, plus `:suggest` (`:?`), `:ask` (`:sage`), `:edit` (`:ed`), `:retry` (`:r`), `:tui [prompt]` (`:+`), `:tools`, `:login`/`:logout`, `:doctor`, `:compact`, `:handoff`, `:shake`, `:clear`, `:fork`, `:rename`, `:pin`, `:export`, `:share`, `:dump`, `:context`, `:usage`, `:stats`.
- **ZLE polish:** `Tab` completion for `:<cmd>` and `@file` paths via `fzf`/`fd`, `zsh-vi-mode` (`zvm_after_init_commands`) compatibility, OSC 133 prompt/output markers, and custom `zsh-syntax-highlighting` on `:` lines.
- **Settings:** `:settings` browses the installed `omp` configuration categories with typed editing and native persistence; an `omp-zsh` category controls shell-only preferences. `:config` inspects resolved values and `:config-edit` opens the native configuration file.
- **Fast Starship indicator:** ~1–2 ms cached indicator showing `π`, live context tokens, cumulative session cost, deterministic provider-colored model name, a height-stepped thinking-effort meter (`▁▂▃▄▅▆▇█`), service tier (`⚡`/`⚡⚡`/`▽`), plus a top-line todo & goal badge (`π ☐ 1/3 ⏸ goal` / `π ✓ 6/6 ✓ goal` via `[custom.omp_todo]`).

## Documentation
- [**Inline Command Reference**](docs/commands.md) — every `:` command, aliases, flags, and `fzf` keybindings
- [**Context & Session Handling**](docs/context.md) — shell-scoped sessions, TUI handoff, Tier 1 command context, `:compact`/`:clear`/`:btw` semantics
- [**Configuration & Customization**](docs/configuration.md) — install methods, Starship setup, persistent default models, env vars, syntax-highlighting styles
- [**Architecture**](docs/architecture.md) — component layout, ZLE/RPC flows, and test suites
- [**Next Plan (`v2-next`)**](docs/next-plan.md) — dual-branch `v1.x` / `v2-next` roadmap, remaining backlog, and OpenCode / Oh My OpenAgent (`omo`) porting design
- [**`v2-next` Features Guide**](docs/next.md) — side-by-side install, daemon and HUD, [M4 setup](docs/next.md#m4-quick-start), Team Mode, Hyperplan, memory recall and predictive ZLE

## Prerequisites
- **Required:** `zsh`, `bun` (≥ 1.1), `omp` (Oh My Pi), `fzf` (≥ 0.45)
- **Optional:** `bat` (code block highlighting), `starship` (prompt indicator; standard Unicode monospace font—no Nerd Font required), `zsh-syntax-highlighting` (custom `:` highlighting)

## Quick Install
```sh
curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/HEAD/install.sh | sh
exec zsh
```
This installs to `~/.local/share/omp-zsh`, symlinks `omp-zsh` and `omp-starship-model` into `~/.local/bin`, updates `~/.zshrc`, and adds `[custom.omp]` + `[custom.omp_todo]` to `~/.config/starship.toml` if present.

Other install methods (pinned `--version 1.0.3`, **`v2-next` side-by-side or in-place upgrade**, Bun global package, Oh My Zsh, Zinit, Zap, Sheldon, `--link` dev checkout) and Starship setup live in [docs/configuration.md](docs/configuration.md) and [docs/next.md](docs/next.md).

```sh
omp-zsh doctor            # verify dependencies & files
omp-zsh update            # update in place (--check, --version 1.0.3|latest, --next, --stable)
omp-zsh uninstall         # clean removal
```

## Quick Command Overview
| Command | Action |
|---|---|
| `: <prompt>` / `:1 <prompt>` / `:0 <prompt>` / `:ask <prompt>` / `:goal <obj>` (`:>`) | Send prompt inline, saved oneshot (`:1`/`:once`, resumes via `:c` without switching active session), ephemeral `--no-session` oneshot (`:0`/`:tmp`), read-only Q&A (`:ask`/`:sage`), or foreground autonomous goal loop (`:goal`/`:>[obj]`); `:edit` (`:ed`) composes in `$EDITOR`; `:retry` (`:r`) retries failed turn |
| `:suggest <desc>` / `:?[desc]` | Generate a single runnable shell command straight into your Zsh prompt buffer for review |
| `:ok [extra]` / `:init` / `:green` | Quick go-ahead (`:ok`), generate `AGENTS.md` (`:init`), or iterate on CI failures (`:green`) |
| `:test [cmd]` / `:lint [cmd]` | Run a local check; successful checks use no tokens, and failures send bounded diagnostics to `omp` |
| `:run <cmd>` / `:!<cmd>` | Run a command and record the output in the active session without starting a model turn |
| `:paste [prompt]` | Send a clipboard image or text with an optional prompt |
| `:model` (`:m`) / `:config-model` (`:cm`) / `:modelpreset` (`:mp`) | Switch shell model (`:model`/`:m`/`:switch`), persist default (`:config-model`/`:cm [--project]`), manage presets (`:modelpreset`/`:preset`/`:mp`), set effort (`:effort`/`:ef`), or toggle `:fast`/`:slow` service tier |
| `:settings` (`:se`) / `:config` (`:cf`) / `:config-edit` (`:ce`) | Browse and edit settings by tab, inspect effective values, or open global config in `$EDITOR` |
| `:sessions` (`:s`) / `:continue` (`:c`) / `:new` (`:n`) | Interactive session picker (`:resume`/`:rs`, `:continue`/`:c`, `:pin`, `:unpin`, `:rename`/`:rn`, `:fork`/`:clone`, `:tree`/`:tr`, `:branch`/`:rewind`/`:rw`, `:delete`/`:rm`, `:new`/`:n`, `:move`/`:mv`, `:fresh`, `:trace`) |
| `:compact` (`:co`) / `:clear` / `:shake` / `:handoff` (`:ho`) | Manage active session context (`:context` for token breakdown, `:ctx` for shell trace, `:dirs`/`:add-dir`/`:ad`/`:remove-dir`/`:rd` for extra workspace roots) |
| `:btw` (`:;`) / `:todo` (`:td`) | Off-transcript side questions (`:btw` / `:;[q]`) and interactive `fzf` session task board (`:todo`/`:td`) |
| `:copy` (`:y`) / `:local` / `:browse` (`:url`, `:open`) / `:dump` / `:export` / `:share` | Copy items, open `local://` artifacts in `$EDITOR`, open session URLs in browser, dump Markdown, export HTML, or share |
| `:tools` / `:mcp` / `:ssh` / `:plugins` (`:pl`) / `:skills` (`:sk`) / `:status` (`:ex`) | Interactive `fzf` browsers for tools, SSH hosts, plugins, skills (Enter runs `/skill:<name>` or `:skill:<name>`), and Extension Control Center (`:status`/`:extensions`/`:ex`) |
| `:login` / `:logout` / `:usage` / `:stats` / `:commit` (`:gc`) / `:undo` (`:u`) / `:tui` (`:+`) / `:info` (`:i`) | Manage provider auth, view usage/stats, generate commits, rollback, open `:tui [prompt]` (`:+[prompt]`), or inspect shell state (`:info`/`:i`) |
| `:steer` (`:st`) / `:queue` (`:q`) / `:watch` (`:w`) / `:approve` (`:ap`) / `:hud` / `:daemon` | *(`v2-next`, `OMP_ZSH_DAEMON=1`)* Steer/queue mid-turn, `Alt-B` detach & `:watch`, answer parked approvals, dock `tmux` live todo HUD (`Alt-I`), and manage `omp-zshd` |
| `:ctx scrollback [lines]` / `cmd 2>&1 \| : <prompt>` | *(`v2-next`)* [Preview terminal output locally](docs/context.md#preview-terminal-output) or pipe selected output into a prompt, with or without a daemon. |
| `:team` / `:hyperplan` | *(`v2-next`)* [Coordinate specialists](docs/next.md#team-mode) using shared tasks, optional worktrees and live panes, or have five critics cross-check a plan before review. |

Export `OMP_ZSH_TEST_CMD` or `OMP_ZSH_LINT_CMD` to override detection when you omit a check command. `src/local-cmd.ts` handles check detection, failure formatting, and clipboard access.

Use `:<cmd>` for meta-commands and `: /<cmd>` (with a space) for `omp` prompt-expanding slash commands. Single-symbol shortcuts (`:>`, `:;`, `:?`, `:+`, `:!`) accept text with or without a space, and `::<git-cmd>` opens visual Git UIs. Prefix with a leading space (` : ...`) to run Zsh's builtin `:` directly. See [docs/commands.md](docs/commands.md) for full details and keybindings.

## Development
```sh
bun test
```

## License
Licensed under the [MIT License](LICENSE).
