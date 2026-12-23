# Architecture

`omp-zsh` is split into a thin Zsh ZLE/hook layer, a zero-dependency POSIX shell Starship helper, and fast Bun/TypeScript workers for RPC streaming, interactive approvals, session/model management, and shell context injection.

## Component Map

| File | Runtime | Responsibility |
|---|---|---|
| `omp-zsh.plugin.zsh` | Zsh | ZLE `accept-line` & `Tab` completion widgets, `zsh-vi-mode` hook, OSC 133 markers, `preexec`/`precmd` hooks, command dispatcher, `omp()` TUI wrapper, shell state env management, custom `zsh-syntax-highlighting` painter |
| `bin/omp-starship-model` | POSIX `sh` + `awk` | ~1–2 ms Starship prompt indicator (`--todo` top-line todo+goal ticker, `--goal` standalone goal badge, `--goal-info` `:info` summary, `--plain` active model helper) with `v6:<inode>:<mtime>:<size>` incremental O(delta) cache, TUI-parity `model_usage` + subagent cost accounting, and optional ~0.2 ms `omp-zshd` `.status` badge read (`⟳`, `⚠ approve`, live todos) |
| `bin/omp-zsh` | POSIX `sh` | Management CLI (`init`, `install`, `update` with `--next`/`--stable`/`--version latest`, `uninstall` including side-by-side `omp-zsh-next`, `starship`, `doctor`, `path`, `version`) |
| `src/runner.ts` | Bun / TS | Stateless inline prompt runner over `omp --mode rpc` (protocol v1/v2), `--tools`/`--skills`/`--system-prompt`/`--append-system-prompt`/`--thinking`/`--advisor`/`--prewalk`/`--plan-yolo` forwarding, `:retry`, status spinner, streaming Markdown rendering, tool trace output, `SIGINT` abort handling, session state handoff |
| `src/agents.ts` | Bun / TS | Stateless agent registry & Phase-2 control plane: `.omp/agents/*.md` + `~/.omp/agent/agents/*.md` + plugin/bundled discovery, frontmatter parser (native `omp` + `mode`/`prompt-mode`/`badge`), flag compiler, `config.yml` `task.agent*` overrides, `:agent`/`:agents` `fzf` switchers, `:ps` `fzf` monitor, and persisted `:hub` subagent transcript browser |
| `src/git.ts` | Bun / TS | Fast inline `:diff` (`turn`/`staged`/`stat`), `:gs` with last-turn markers, `:stash`, `:gb`, `:commit-preview`/`:cp` message generator, and reversible `:undo` (`commit`/`turn`/`file`/`redo`) |
| `src/git-ui.ts`, `src/git-review.ts`, `src/worktrees.ts` | Bun / TS | `:git ui` pickers, selected Git patches for one-turn review, and combined linked/managed checkout inventory with saved sessions. Zsh applies directory changes while the resident lease is released. |
| `src/goal.ts` | Bun / TS | Foreground autonomous `:goal` loop over `omp --mode rpc` (`--config` overlay enabling `goal.continuationModes: ["rpc"]`), `status`/`resume`/`pause`/`drop`, `--budget`, turn banners, `/dev/tty` approvals, and clean `Ctrl-C` pause |
| `src/suggest.ts` | Bun / TS | One-shot `:suggest` / `:?` command generator using `omp -p --no-session --no-tools` and `modelRoles.smol` |
| `src/local-cmd.ts` | Bun / TS | Test/lint command detection, bounded failure prompt formatting, image-first clipboard import (`:paste`), `:local` artifact browser, and `:browse` (`:url`, `:open`) cross-platform URL launcher |
| `src/fzf.ts` | Bun / TS | Shared `fzf` runner (`runFzf`, `canUseInteractiveFzf`, `formatFzfHeader`, `getFzfPaneWidth`, `getFzfPreviewWindow`, `FZF_BASE_ARGS`, `shQuote`) with responsive multi-line headers & narrow-terminal preview stacking |
| `src/settings-data.ts` | Bun / TS | Live native configuration adapter: CLI-backed values, categories, enum choices and explicit layers; native validation/persistence; allowlisted shell preference validation and quoted state handoff |
| `src/settings.ts` | Bun / TS | `:settings` (`:se`) by-tab picker with top category tab bar, aligned rows, bottom details pane, typed editors, redacted previews, aligned `:config` (`:cf`) inspection, and `$EDITOR` (`:ce`) access |
| `src/tree-graph.ts` | Bun / TS | Unified multi-session git-graph DAG builder (`parentSession` + deleted-ancestor stitching via shared entry IDs), crossing-free sequential `L+1` lane rails, collapsible linear runs, monochrome role typography, and Markdown previews for `:tree` |
| `src/rpc-ui.ts` | Bun / TS | RPC v2 `rpc_chunk` frame reassembly, `@image` attachment extraction, `/dev/tty` interactive approval prompts (`select`, `confirm`, `input`, `editor`) |
| `src/rpc-cmd.ts` | Bun / TS | One-shot RPC maintenance & inspection commands (`compact`, `handoff`, `shake`, `rename`, `fork`, `:tree` git-graph browser, `:branch`/`:rewind`, `btw`, `todo` `fzf` board, `context`, `tools`, `login`, `logout`, `mcp`, `memory`, `move`, `add-dir`/`remove-dir`/`dirs`, `forget-approvals`, `changelog`, `trace`, `fresh`, `reload-plugins`, `modelpreset`, `export-themes`, `bash`) |
| `src/cli.ts` | Bun / TS | Fast local CLI commands (`models-*`, `models-change`, `sessions-*` multi-select batch delete + reopen, `session-*`, `config-role`, `effort`, `tui-sync`) and `fzf` orchestration |
| `src/session.ts` | Bun / TS | Session JSONL parsing, fast header-only `discoverSessionFamily` (`parentSession` + shared root entry IDs), summaries, previews, pin store (`session-pins.json`), YAML config role/default reads & updates (`readConfigModelRole`), batch lease checking (`checkSessionLeases`), safe deletion, `reset_boundary` (`/clear`), copy extraction, transcript dump, TUI exit reconciliation |
| `src/models.ts` | Bun / TS | Model discovery (`models.yml`, `agent.db` usage/recency, `omp --complete-models`), filtering, thinking-level spec parsing |
| `src/term-context.ts` | Bun / TS | Tier 1 shell command parsing, secret scrubbing, noise filtering, repo scoping, TTL/cap enforcement, `<shell_activity>` XML formatting, ack file writer |
| `src/term-context-ext.ts` | Bun / TS (`omp -e`) | Bundled `omp` extension: injects Tier 1 shell context on `before_agent_start`, registers Tier 2 `terminal_scrollback` tool and orchestration tools/discipline hooks (`src/next/orch-ext.ts`), commits ack on `agent_start`, and records main-session exit state on `session_shutdown` |
| `src/next/scrollback.ts` | Bun / TS (`v2-next`) | Tier 2 terminal scrollback capture (`tmux`/`zellij`/`kitty`/`wezterm`/`iTerm2`), alt-screen/ANSI/CR stripping, secret scrubbing, tail line/byte capping, and `sanitize-pipe` CLI for `cmd 2>&1 \| : <prompt>` |
| `src/next/{orch-state,intent-gate,rpc-turn,plan-workflow,verify-gate,orchestrator,ops-center,orch-ext,notify}.ts` | Bun / TS (`v2-next`) | Unified Orchestration Layer: repo-scoped `.omp-zsh/` plans/boulder/notepads/loops/ledger/stop-flag, IntentGate + `@path#start-end` expander, §2.5 `local://PLAN.md` + OmO multi-stage `:ulw-plan`, independent verification gate trio (`:verify`), `:ralph`/`:goal --loop`/`:ulw-execute`/`:boulder` loops, 4-tab `:ops` Operations Center, live `:jobs`/`:tan`, extension tools (`boulder_status`/`notepad_append`) & opt-in guards (`write-existing-file-guard`, `rules-injector`), and OSC 9/777 notifications |
| `src/markdown.ts` | Bun / TS | Streaming terminal Markdown renderer with box-drawn aligned Unicode tables, OSC-8 hyperlinks, task lists, nested bullets/blockquotes, ANSI-safe wrapping, and `bat`-backed fenced code highlighting |
| `src/daemon/protocol.ts`, `state.ts`, `ui-broker.ts`, `server.ts`, `client.ts` | Bun / TS (`v2-next`) | Per-shell Unix-socket supervisor (`omp-zshd`), resident `omp --mode rpc` lease & `:tui` handoff, async prompt ACK tracking, background `:goal --bg` / `:ralph --bg` / `:ulw-execute --bg`, background `:tan` workers, live todo/queue/subagent/orchestration state projection, single-owner `UiBroker`, atomic `.status` file, CSI-u/`modifyOtherKeys` mid-turn attach client, and daemon CLI subcommands |
| `src/next/team/` | Bun / TS (`v2-next`) | [Team Mode](next.md#team-mode): daemon-owned member sessions, per-run identities, SQLite mailbox and atomic task claims, isolated worktrees, output-only pane viewers and Hyperplan review rounds |
| `src/next/kibitzer.ts` | Bun / TS (`v2-next`) | Bounded read-only recall from workspace notes and previous sessions; hints go to the terminal, not the provider |
| `src/next/predict-editor.zsh`, `src/next/predict-bridge.ts`, `src/next/predictions.ts` | ZLE / Bun (`v2-next`) | Per-line asynchronous bridge, stale draft rejection, native word prediction, follow-up cache and local-only intent classification |
| `src/tmux/layout.ts` | Bun / TS (`v2-next`) | Adaptive non-focus-stealing `tmux` HUD dock pane manager (`split-window -d`, right vs bottom width threshold, `@omp_zsh_hud_shell` reuse, `auto`/`always`/`off` open and `done`/`idle`/`never` autoclose policies) |
| `src/hud/render.ts`, `hud.ts` | Bun / TS (`v2-next`) | Pure ANSI viewport renderer and interactive alternate-screen live todo HUD + orchestration/tan banners + bottom mini-composer (`[steer]`/`[queue]`/`[btw]`, approval banner, subagent glow, queue management) |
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
- **Local (<20 ms):** `:model`/`:m`, `:config-model`/`:cm`, `:effort`/`:ef`, `:agent`/`:a`, `:agents`/`:ag`, `:hub`/`:subagents`, `:sessions`/`:s`, `:resume`/`:rs`, `:continue`/`:c`, `:pin`, `:unpin`, `:delete`/`:rm`, `:clear`, `:copy`/`:y`, `:dump`, `:edit`/`:ed`, `:status`/`:ex`, `:ctx`, `:doctor`, `:new`/`:n`, `:diff`/`:d`, `:gs`, `:undo`/`:u`, `:stash`, `:gb` operate directly on JSONL/JSON/YAML/SQLite/Git/env via `src/cli.ts`, `src/agents.ts`, `src/git.ts`, or pure Zsh.
- **CLI passthrough:** `:export`, `:share`, `:dump anon`, `:usage`, `:stats`, `:cleanse`, `:agents unpack`, `:ps <subcmd>`, `:git` (`:g`, `::diff`), `:wt add`, `:commit` (`:gc`), `:login` invoke `omp` subcommands directly.
- **One-shot RPC / print:** `:compact`/`:co`, `:handoff`/`:ho`, `:shake`, `:rename`/`:rn`, `:fork`/`:clone`, `:btw`/`:;`, `:context`, `:tools`, `:logout`, `:wt <branch>`, `:move`, `:export --themes` run `src/rpc-cmd.ts`; `:suggest`/`:?` runs `src/suggest.ts`; `:commit-preview`/`:cp` runs `src/git.ts`; `:ask`/`:sage`, `:plan`/`:p`, `:architect`/`:arch`, `:<agent> <prompt>`, `:autoresearch`/`:ar`, and `:retry`/`:r` stream through `src/runner.ts`.
- **Settings:** `:settings` (`:se`) queries the installed binary's `omp config list` (categories/enum choices) and JSON lists (effective/global/project values). It does not import a potentially mismatched global npm package or launch an LLM. Native writes use `omp config set/reset`; shell-only preferences return quoted state to the parent Zsh. Preview snapshots are private temporary files, redacted and removed on exit. Native TUI components, defaults, conditional visibility and live theme previews are unavailable through this CLI boundary; the UI exposes this limitation instead of maintaining a duplicate schema.

---
### 4. Quick Prompts, Local Checks & Shell Execution
- **`:ok`** builds a fixed approval prompt with optional extra instructions and uses the normal inline runner.
- **`:test` / `:lint`** run the explicit check command, or ask `src/local-cmd.ts` to resolve it using `OMP_ZSH_TEST_CMD` / `OMP_ZSH_LINT_CMD` or project files. Zsh streams and captures combined output with `tee`, reading the check's own exit status from `pipestatus`. Success makes no RPC call; failure uses `src/local-cmd.ts` to format bounded output for the normal prompt runner.
- **`:run` / `:!`** pass the raw command to `src/rpc-cmd.ts`. After optional terminal confirmation, the worker issues native `bash` RPC and prints the result. `omp` records the `bashExecution` entry itself; no `prompt` RPC or model turn is sent.
- **`:paste`** uses `src/local-cmd.ts` to retrieve an image or text and write a shell-quoted prompt, summary, and optional temporary attachment path. Zsh sources the state, invokes the inline runner (whose image parser recognizes the `@path`), and removes the temporary files.

---

## Testing

```sh
bun test
```

Test suites live under `tests/`:
- `tests/agents.test.ts` — agent frontmatter parsing & reserved-name guard, discovery precedence, runner flag compilation, `config.yml` `task.agent*` overrides, `omp ps --json` parsing, persisted `:hub` discovery, Starship agent badge, and Zsh `:agent` / `:<agent>` / highlighting dispatch
- `tests/aliases.test.ts` — Layer 2–4 command aliases, `BUILTIN_META_COMMANDS` parity, highlighter recognition, normalized dispatch, and rejection of `:changemodel`/`:e`/`:/`
- `tests/daemon-hud.test.ts` — `omp-zshd` protocol/status round-trip, `DaemonStateStore` todo/subagent/queue projection & stale `get_state` race guard, single-owner `UiBroker`, adaptive `tmux` split/auto-open/autoclose policies, HUD viewport rendering, CSI-u/`modifyOtherKeys` `parseMidTurnKey`, right-aligned `formatStatusBarLine`, end-to-end warm daemon reuse/steering/approvals/lease handoff, and Zsh opt-in dispatch
- `tests/install.test.ts` — `install.sh`, `bin/omp-zsh`, and `uninstall.sh` flows: `--next --side-by-side` isolation (leaving mainline, `.zshrc`, and `starship.toml` untouched), `omp-zsh-next init` `PATH` precedence & `uninstall`, and in-place `omp-zsh update --next` / `--stable` / `--version latest` switching against local git remotes
- `tests/git.test.ts` — pre-turn `write-tree` snapshots, `:diff turn`, `:gs`, `:commit-preview` arg/message formatting, reversible `:undo` (`commit`/`turn`/`redo`)
- `tests/goal.test.ts` — `:goal` arg/budget parsing, status/banner formatting, mock-RPC multi-turn completion & `Ctrl-C` pause lifecycle, single-symbol shortcuts, `:/` removal, and `: /<cmd>` prompt passthrough
- `tests/markdown.test.ts` — streaming Markdown, box tables, wrapping, OSC-8 links & code block formatting
- `tests/models.test.ts` — model spec splitting, `models.yml` / `agent.db` loading, filtering
- `tests/omp-pickers.test.ts` — `:modelpreset`, `:skills`, `:status`/`:extensions`, `:dirs`, any-path `:move` directory picker, `:plugins`, `:ssh`
- `tests/rpc-ui.test.ts` — RPC chunk reassembly, image extraction, TTY UI handling
- `tests/session.test.ts` — JSONL parsing, multi-select batch deletion & reopen loop, `readConfigModelRole`, `runner.ts` `--prewalk`/`--plan-yolo` forwarding, breadcrumbs, TUI exit reconciliation
- `tests/slash-commands.test.ts` — slash command helpers, `:effort`, `:cm`, `:btw`, `:tools`, `:logout`, `:tree`/`:branch`
- `tests/settings-data.test.ts`, `tests/settings.test.ts`, `tests/settings-shell.test.ts` — native metadata and CRUD, redaction, shell preference validation and parent-shell state handoff, picker/CLI behavior
- `tests/starship.test.ts` — `bin/omp-starship-model` formatting, effort glyphs, todo+goal ticker, compaction/reset handling, caching
- `tests/suggest.test.ts` — `:suggest` / `:?` command cleaning, `smol` model resolution, and `omp` argument building
- `tests/team-service.test.ts`, `tests/team-tools.test.ts` — worker roles, isolation, ownership, mailbox delivery, shutdown, retention and planning failures
- `tests/kibitzer.test.ts`, `tests/predict-editor.test.ts`, `tests/predictions.test.ts` — recall provenance, disclosure boundaries, ZLE ownership, local endpoint selection and stale replies
- `tests/term-context.test.ts` — secret/noise filtering, repo scoping, extension injection/ack & shutdown state capture
- `tests/scrollback.test.ts` — Tier 2 multi-backend scrollback capture (`tmux`/`zellij`/`kitty`/`wezterm`/`iTerm2`), alt-screen/ANSI/CR & secret hygiene, line/byte caps, `terminal_scrollback` tool registration/execution, `cmd 2>&1 | : <prompt>` pipe parsing/dispatch, and `:1`/`:once` + `:0`/`:tmp` oneshot isolation
- `tests/orchestration.test.ts` — `.omp-zsh/` plan/boulder/notepad/ledger/stop-flag persistence, `local://PLAN.md` sync, IntentGate & `@path#start-end` expansion, OSC 9/777 notifications, verification gate fail-fast + reviewer trio, multi-stage `:ulw-plan` review loop, Ralph & Boulder execution loops, extension tools & `write-existing-file-guard`/`rules-injector`, and live daemon `:tan` / `orch_stop` / HUD / Starship integration
- `tests/tree-graph.test.ts` — `parentSession` & deleted-parent family stitching, sequential lane rails, depth capping, wrapped headers, confirmation guards
