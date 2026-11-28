# Architecture

`omp-zsh` is split into a thin Zsh ZLE/hook layer, a zero-dependency POSIX shell Starship helper, and fast Bun/TypeScript workers for RPC streaming, interactive approvals, session/model management, and shell context injection.

## Component Map

| File | Runtime | Responsibility |
|---|---|---|
| `omp-zsh.plugin.zsh` | Zsh | ZLE `accept-line` widget, `preexec`/`precmd` hooks, command dispatcher, `omp()` TUI wrapper, shell state env management, custom `zsh-syntax-highlighting` painter |
| `bin/omp-starship-model` | POSIX `sh` + `awk` | ~1–2 ms Starship prompt indicator and `--plain` active model helper with `v2:<mtime>:<size>` cache |
| `bin/omp-zsh` | POSIX `sh` | Management CLI (`init`, `install`, `update`, `uninstall`, `starship`, `doctor`, `path`, `version`) |
| `src/runner.ts` | Bun / TS | Inline prompt runner over `omp --mode rpc` (protocol v1/v2), status spinner, streaming Markdown rendering, tool trace output, `SIGINT` abort handling, session state handoff |
| `src/rpc-ui.ts` | Bun / TS | RPC v2 `rpc_chunk` frame reassembly, `@image` attachment extraction, `/dev/tty` interactive approval prompts (`select`, `confirm`, `input`, `editor`) |
| `src/rpc-cmd.ts` | Bun / TS | One-shot RPC maintenance & inspection commands (`compact`, `handoff`, `shake`, `rename`, `fork`, `btw` + `fzf` topic browser, `context`, `export-themes`) |
| `src/cli.ts` | Bun / TS | Fast local CLI commands (`models-*`, `sessions-*`, `session-*`, `effort`, `tui-sync`) and `fzf` orchestration |
| `src/session.ts` | Bun / TS | Session JSONL parsing, summaries, previews, pin store (`session-pins.json`), lease checking, safe deletion, `reset_boundary` (`/clear`), copy extraction, transcript dump, TUI exit reconciliation |
| `src/models.ts` | Bun / TS | Model discovery (`models.yml`, `agent.db` usage/recency, `omp --complete-models`), filtering, thinking-level spec parsing |
| `src/term-context.ts` | Bun / TS | Tier 1 shell command parsing, secret scrubbing, noise filtering, repo scoping, TTL/cap enforcement, `<shell_activity>` XML formatting, ack file writer |
| `src/term-context-ext.ts` | Bun / TS (`omp -e`) | Bundled `omp` extension: injects Tier 1 shell context on `before_agent_start`, commits ack on `agent_start`, and records main-session exit state on `session_shutdown` |
| `src/markdown.ts` | Bun / TS | Streaming terminal Markdown renderer with `bat`-backed fenced code highlighting |

---

## Execution Flows

### 1. Clean ZLE Prompt Dispatch (`: ...`)
1. User presses `Enter` on a line matching `:*` at `CONTEXT == start`.
2. `_omp_zsh_accept_line` saves the verbatim `: ...` line to Zsh history (`print -s`), stores it in `_OMP_ZSH_PENDING_RAW`, clears `BUFFER`, temporarily hides `PROMPT`/`RPROMPT`, and exits ZLE via `zle .accept-line`.
3. Immediately after ZLE exits, `_omp_zsh_precmd` (prepended ahead of `prompt_starship_precmd`) restores `PROMPT`/`RPROMPT`, notifies Starship `preexec` so command duration tracks accurately, and calls `_omp_zsh_dispatch "$raw"` outside ZLE — giving subprocesses normal foreground TTY control, signal handling, and clean exit status.

### 2. Inline Prompt Execution (`src/runner.ts`)
1. Spawns `omp --mode rpc` (with `--resume <id>`, `--model`, `--thinking`, `--approval-mode`, `--allow-home`, and `-e src/term-context-ext.ts` when unsent shell commands exist).
2. Negotiates RPC protocol v2 when advertised in `ready`, sends `{ type: "prompt", message, images }`, and decodes stdout frames via `RpcFrameDecoder`.
3. Routes `extension_ui_request` frames to `handleExtensionUiRequest` on `/dev/tty`, pausing the spinner while user approval is active.
4. On turn end, queries `get_state` for authoritative session ID/file/model and writes a shell-quoted state file sourced back into Zsh.

### 3. Maintenance & Local Commands
- **Local (<20 ms):** `:model`, `:effort`, `:sessions`, `:resume`, `:continue`, `:pin`, `:unpin`, `:delete`, `:clear`, `:copy`, `:dump`, `:status`, `:ctx`, `:new` operate directly on JSONL/JSON/SQLite/env via `src/cli.ts`.
- **CLI passthrough:** `:export`, `:share`, `:dump anon`, `:usage`, `:stats`, `:commit` invoke `omp` subcommands directly.
- **One-shot RPC:** `:compact`, `:handoff`, `:shake`, `:rename`, `:fork`, `:btw`, `:context`, `:export --themes` run `src/rpc-cmd.ts` against `omp --mode rpc --no-ui --resume <id>`.

---

## Testing

```sh
bun test
```

Test suites live under `tests/`:
- `tests/markdown.test.ts` — streaming Markdown & code block formatting
- `tests/models.test.ts` — model spec splitting, `models.yml` / `agent.db` loading, filtering
- `tests/rpc-ui.test.ts` — RPC chunk reassembly, image extraction, TTY UI handling
- `tests/session.test.ts` — JSONL parsing, deletion, breadcrumbs, TUI exit reconciliation
- `tests/slash-commands.test.ts` — Wave 1 command helpers, `:effort`, `:btw` parser/resolver/formatter
- `tests/starship.test.ts` — `bin/omp-starship-model` formatting, effort glyphs, compaction/reset handling, caching
- `tests/term-context.test.ts` — secret/noise filtering, repo scoping, extension injection/ack & shutdown state capture
