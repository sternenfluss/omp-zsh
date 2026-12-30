# `v2-next` Features Guide — `omp-zshd`, Live Todo HUD & Unified Orchestration Layer

This guide covers the **`v2-next`** development track through M4: the resident daemon, [planning](#planning), [routing and custom commands](#m3-routing-and-custom-commands), [Team Mode and Hyperplan](#team-mode), [Kibitzer](#kibitzer) and [predictive ZLE](#predictive-zle). See the [roadmap](next-plan.md) for the remaining backlog.
---

## 1. Installing or Upgrading to `v2-next`

You can run `v2-next` either **side-by-side** (leaving your `master` / `v1.x` install completely untouched) or by **upgrading your existing mainline install** in place.

### Option A: Side-by-Side Install (Keep `master` / `v1.x` Intact)

```sh
curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/v2-next/install.sh \
  | sh -s -- --next --side-by-side
```

What `--side-by-side` does:
- Clones `v2-next` into `${XDG_DATA_HOME:-~/.local/share}/omp-zsh-next` (leaves `~/.local/share/omp-zsh` untouched).
- Symlinks `~/.local/bin/omp-zsh-next` only (leaves `~/.local/bin/omp-zsh` and `~/.local/bin/omp-starship-model` untouched).
- Leaves `~/.zshrc` and `~/.config/starship.toml` completely unmodified.

Activate `v2-next` in a single shell whenever you want to test it:

```zsh
eval "$(omp-zsh-next init)"
export OMP_ZSH_DAEMON=1
```

`omp-zsh-next init` prepends `~/.local/share/omp-zsh-next/bin` ahead of `$PATH` in that shell only, so both `omp-zsh` and Starship's `omp-starship-model` resolve to the `v2-next` checkout without affecting any other open shell.

Manage your side-by-side install independently:

```sh
omp-zsh-next --version    # prints next(<short-sha>)
omp-zsh-next update       # pull latest v2-next commits
omp-zsh-next doctor       # check branch, commit, tmux, and daemon files
omp-zsh-next uninstall    # removes ~/.local/share/omp-zsh-next & omp-zsh-next symlink only
```

The Next prerelease is `v2.0.0-next.0`. Pin it with `--version 2.0.0-next.0`, or use `--next` to follow the branch. `--version latest` selects only stable `vX.Y.Z` tags. Git installs tracking `v2-next` display `next(<short-sha>)`.

From a local `v2-next` checkout, you can also link side-by-side:

```sh
./install.sh --link --side-by-side
```

### Option B: Upgrade an Existing Mainline Install In Place

From any existing `v1.x` (`master`) git installation:

```sh
omp-zsh update --ref v2-next
exec zsh
```

Once on `v2-next`, shorthand channel switches are built into `omp-zsh update`:

```sh
omp-zsh update --next             # track & pull latest v2-next
omp-zsh update --stable           # switch back to master mainline (alias: --mainline)
omp-zsh update --version latest   # switch to the highest vX.Y.Z release tag
```

### Option C: Fresh `v2-next` Install or Bun Global

```sh
# Fresh default install tracking v2-next
curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/v2-next/install.sh | sh -s -- --next

# Bun global package
bun add -g github:sternenfluss/omp-zsh#v2-next
```

---

## 2. Enabling & Execution Modes

`omp-zshd` is opt-in so plain shells remain zero-daemon:

```zsh
export OMP_ZSH_DAEMON=1    # or OMP_ZSH_NEXT=1 (set OMP_ZSH_DAEMON=0 to explicitly disable)
```

Starting `:daemon start` or `:hud open` also enables the daemon for the current shell automatically. You can toggle all M1 preferences interactively in `:settings omp-zsh`.

| `OMP_ZSH_EXEC_MODE` | Where It Runs | Behavior |
|---|---|---|
| `hybrid` *(default in `tmux`)* | Inside `tmux` | Main Zsh pane keeps linear conversation scrollback + right-aligned live reminder bar (`todo · Alt-B detach · Alt-I HUD`). A non-focus-stealing docked `tmux` HUD pane opens automatically per `OMP_ZSH_TMUX_TODO`. Press `Alt-B` anytime to detach to a free Zsh prompt while the turn keeps running. |
| `split` | Inside `tmux` | Submits the prompt to `omp-zshd`, opens the docked `tmux` HUD pane with `--stream` output + todos + mini-composer, and returns your main Zsh prompt immediately (<50 ms). |
| `inline` *(default outside `tmux`)* | Any terminal | Streams in the main pane with inline todo progress lines, right-aligned reminder bar (`Alt-B detach · Alt-I steer`), `Alt-I` inline mid-turn steer prompt (`+ ` queue, `; ` btw), and `Alt-B` detach. |

### HUD Auto-Open & Autoclose Policy

| Variable | Default | Options & Behavior |
|---|---|---|
| `OMP_ZSH_TMUX_TODO` | `auto` | `auto`: lazily opens the HUD pane when todos appear, subagents start, approvals park, or a turn runs past `OMP_ZSH_TMUX_AUTO_DELAY_MS` (default `1500` ms). `always`: opens immediately on turn start. `off`: manual `:hud open` only. |
| `OMP_ZSH_TMUX_TODO_AUTOCLOSE` | `done` | `done`: stays open while any open todo, parked approval, running turn, or unsent composer draft exists; closes gracefully (`OMP_ZSH_TMUX_AUTOCLOSE_MS`, default `6000` ms) after idle with no open todos. `idle`: closes after turn settles (unless draft/approval active). `never`: stays open until closed manually or shell exits. |
| `OMP_ZSH_HUD_POSITION` | `auto` | `auto`: right split (`-h`) when `tmux` window width ≥ 130 cols, bottom split (`-v`) otherwise. `right` or `bottom` forces direction. |
| `OMP_ZSH_HUD_SIZE` | auto | Explicit HUD width (columns for `right`) or height (lines for `bottom`). |
| `OMP_ZSH_HUD_FOCUS_KEY` | `^[i` (`Alt-I`) | ZLE keybinding to focus/open the HUD pane from the Zsh prompt (also binds CSI-u & `modifyOtherKeys` variants automatically). |

---

## 3. Daily Usage & Keybindings

### Terminal output after upgrading

Run `:ctx` in the shell that produced the output. Check the `scrollback:` target, then use `:ctx sb 20` for a local preview. Changing focus to a HUD or another pane does not change the source of a pending request. A warm daemon picks up a new target or a tighter limit on the next turn.

| Symptom | What to do |
|---|---|
| `scrollback: <none>` | Check `OMP_ZSH_SCROLLBACK` and the backend in `:settings omp-zsh`. Forcing a backend cannot substitute for a missing pane ID. Use `cmd 2>&1 \| : explain this` if no pane API is available. |
| Zellij rejects `--pane-id` | Upgrade to Zellij 0.44 or newer, or pipe the output. Older versions only capture the focused pane. |
| `last_command` returns nothing | Check kitty shell integration. For a wider scope, explicitly request `:ctx sb 20` instead. |
| A changed setting would restart OMP during native planning | Finish planning or use `:plan native off` before retrying. The plugin will not silently drop plan mode. |

See [what reaches the provider](context.md#preview-terminal-output) and [how to set separate pane and pipe limits](configuration.md#terminal-output-capture).

### Intent preview and guarded Enter

`smart` mode treats a leading run of lowercase magic words in `: <prompt>` as intentional. `: orchestrate the change` sends on Enter. `: How does Kubernetes orchestrate workloads?` pauses before submission. Press **Enter again** to send as written or **Alt-L** to wrap the ambiguous words in backticks and keep editing. Editing cancels confirmation. Neither the first Enter nor a queued newline grants permission. The guard checks the expanded contents of collapsed text pastes before saving the compact draft to history.

- `:ultrathink <task>`, `:chillax <task>`, `:orchestrate <task>`, `:workflowz <task>` and `:jevify <task>` send an ordinary native keyword prompt. Agent names and aliases retain precedence. If a named agent is disabled or subagent-only, its name stays reserved.
- Set `OMP_ZSH_MAGIC_KEYWORDS=explicit` to require an alias. When the command slot is taken (e.g. `:ulw orchestrate …`), **Alt-K** authorizes one named native word, then Enter reviews the draft again. `native` skips ambiguity confirmation. None of these settings disables omp's own matcher. For a literal mention use `` `orchestrate` ``.
- `OMP_ZSH_INTENT_GATE=1` separately enables plugin modifiers (`ulw`, `ultrawork`, `think hard`, `deep think`, `megathink`). `:ulw` is always explicit. A read-only profile cannot be upgraded to an execution agent. Native effort words stay with omp; a plugin hint never replaces a selected model or pinned effort.
- `OMP_ZSH_MAGIC_HIGHLIGHT=gradient` is the default animated preview. Plugin keywords have distinct palettes: `ulw` uses orange to gold, `ultrawork` rose to orange, `think hard` blue, `deep think` violet and `megathink` mint to cyan. Workflow commands also have their own colors. `shimmer` sweeps one palette color across the eligible span; `static` holds that same color; `off` disables decoration without disabling review. Native spans move **right to left** and plugin actions move **left to right**. Keystrokes update the preview without restarting its phase; after input pauses, the current sweep finishes and stops. Ambiguous matches stay underlined and stationary. `NO_COLOR` suppresses color; `REDUCE_MOTION` and limited-color terminals use static styling.

Change `OMP_ZSH_MAGIC_HIGHLIGHT` and `OMP_ZSH_STATUS_SHIMMER` with `:settings` or `:config set`. Put exports in `.zshrc` for persistence. Live decoration reuses Zsh's `zpty` preview child and each working surface's existing redraw timer; ordinary shell input gets no animation process. ZLE's Enter review message remains plain text, while an eligible, unambiguous input span keeps its direction-coded sweep during review. HUD, noninteractive calls and native template expansion are not guarded by ZLE. See [keyword policy](magic-keyword-guard.md) and the [workflow design](workflow-intent.md).

### M3 routing and custom commands

`:profile list` lists configured profiles and semantic categories. Use `:profile <name>`, `:profile category <name>`, `:profile status`, and `:profile off` to control shell-local routing. Configuration is plugin-owned, separate from OMP's native `config.yml`:

```jsonc
{
  "categories": {
    "deep-high": { "models": ["provider/strong:high", "provider/backup:high"] },
    "quick": ["provider/fast:low", "provider/backup:low"]
  },
  "profiles": {
    "review": { "category": "deep-high" },
    "docs": { "model": "provider/writer:medium" }
  }
}
```

Project `.omp-zsh/next.jsonc` takes precedence over `~/.omp-zsh/next.jsonc`. This is separate from OMP's `--profile` (isolated storage). Use `provider/model` IDs for warm RPC switches. Each routed turn carries its own fallback list; explicit `--model`, `:model`, or an agent's model bypass the list. OMP handles its own retries first. The plugin only switches on retryable throttling and server/gateway errors, within the normal `OMP_ZSH_AUTO_RETRY` limits. A rejected model change stops the turn instead of retrying on the previous model.

Custom `.omp/commands/*.md` files use OMP's prompt-template placeholders and can opt into model or agent routing:

```markdown
---
description: Review an area
model: provider/reviewer:high
---
Review $1. Include any related details from $@[2:].
```

Save this as `.omp/commands/check-area.md` and invoke `:check-area "login flow" retries tests`. Shell commands, named agents and magic aliases take precedence over templates. Use `: /name` to send a native slash prompt to OMP. `agent` and `model` may be combined; `subagent: true` launches a separate `:tan` worker.

Shell snippets (`` !`command` ``) are disabled by default. Only set `OMP_ZSH_COMMAND_SHELL=1` for trusted templates: their snippets run locally before the prompt reaches OMP, outside OMP's tool approval flow. Template arguments are passed as positional parameters, not evaluated as shell code.

`:refactor`, `:deslop`, `:init-deep` and `:research` are plugin prompt shortcuts, not native slash commands. OMP owns the turn, tools and approvals.

### Workflow arguments

Foreground and background commands use the same grammar. Press Tab on an option prefix such as `:ralph --ma`. Keep each check or multi-word promise quoted. Use `--` for literal text including `--bg` or `--max`. `:goal --loop` and loop-only flags select Ralph, not a native goal. `--check` and `--qa` enable verification; combining either with `--no-verify` or a loop limit with a native token budget is an error.

```zsh
:plan deep --fast "Migrate the parser"
:ralph --max 3 --promise 'tests pass' --check 'bun test tests/models.test.ts' fix the parser
:goal --loop --bg --max=3 -- explain the --budget option
:plan execute parser --worktree --bg
```

### Planning

Choose who should implement the plan:

- **OMP:** `:plan native on` starts native mode in the resident session. `:plan native <task>` enters it and sends a task. Use `:plan native status` for the live state and `:plan native off` to leave without implementing. `: /plan on`, `: /plan off` and `: /plan <task>` also work. This needs an OMP build that advertises native planning (including 19.8.11) and a daemon; `OMP_ZSH_DAEMON=0` disables it. Reopening a session doesn't restore native mode.
- **Boulder:** `:plan deep <topic>` drafts a checklist, audits gaps and reviews the contract. `--fast` skips the gap audit; `--no-review` saves without review. Inspect it with `:plan show`, edit with `:plan edit`, and start implementation separately with `:plan execute`.

When OMP proposes a plan, the terminal shows the file and its contents. **1** approves and starts implementation in OMP. **2** or Enter selects **Refine plan**. **q** or Esc dismisses the request. Refinement and dismissal keep planning active: send feedback using `: <feedback>`. An unreadable or changed proposal cannot be approved from a stale preview. For a detached request, use `:approve` or `:watch`.

`:plan save <slug>` imports the newest session proposal (`local://<slug>-plan.md` or `local://PLAN.md`) into `.omp-zsh/plans/<slug>.md`, or uses the latest assistant reply if there's no native plan. The workspace keeps the status and revision; OMP gets Markdown without plugin metadata. If OMP changes the linked proposal, `:plan show` displays it and `:plan save` reimports it. If both copies changed, use a different slug to keep both.

Only a passing `:plan review` or deep review marks a plan `reviewed`. A failed, cancelled or exhausted deep review leaves the last draft for inspection. `:plan approve` explicitly approves the saved revision without starting work. Boulder requires a successful review or explicit approval before executing a new checklist. After an edit, or for an older plan with no revision recorded, review or approve again.

### Live-work controls (M2.1.3)

The daemon rejects controls made from an outdated session, turn or workflow snapshot. A prompt, queue edit, abort, goal operation, TUI lease transition, handoff, worker-result injection and workflow stop can only affect the target that the client observed. Work starts reserve the session during process startup, so two tabs cannot both launch from an idle status.

`:stop` and `:jobs kill all` are deliberate broad stops. `:jobs kill <loop-id|plan-slug>` and Operations Center's loop stop target one saved workflow; single-item stop does not write the workspace-wide stop flag. A stopped turn or paused goal still requires its own appropriate resume path. A stale stop reports an error and changes nothing.

### Mid-Turn & Daemon Commands

| Command | Action |
|---|---|
| `: <msg>` *(while turn is running)* | Automatically steers the active turn in `omp-zshd` (instead of spawning a competing process) |
| `:steer <msg>` *(alias `:st`)* | Explicitly steer an active turn mid-flight (supports `@image` attachments) |
| `:queue <msg>` *(aliases `:q`, `:follow-up`)* | Queue a follow-up message to run after the active turn settles |
| `:btw <question>` *(alias `:;`)* | While a turn is running in `omp-zshd`, streams an off-transcript side answer concurrently over the resident RPC connection |
| `:abort` | Cooperatively abort the active turn in `omp-zshd` |
| `:stop` *(alias `:stop-continuation`)* | Single kill switch: halts active turn, daemon loops, active `goal`, `:tan` workers, persisted `.omp-zsh/loops/`, and `.omp-zsh/boulder.json` |
| `:watch` *(alias `:w`)* | Re-attach to a detached or `split`-mode running turn with event replay (`Alt-B` detaches again) |
| `:approve` *(alias `:ap`)* | Claim and answer parked `extension_ui_request` tool approvals from the shell |
| `:hud [open\|close\|toggle\|focus\|status]` | Open, close, toggle, focus, or inspect the docked `tmux` HUD pane |
| `:daemon [status\|start\|stop\|restart]` | Inspect or control the per-shell `omp-zshd` supervisor |
| `:hub [list\|steer <id> <msg>\|cancel <id>]` | Live subagent browser in Operations Center when `omp-zshd` is running (`Ctrl-T` steer, `Ctrl-X` cancel, `Ctrl-G` tabs); falls back to persisted subagent browser when daemon is stopped |
| `:tan <task> \| list \| show \| steer \| inject \| cancel` | Spawn and manage background tangential RPC workers inside `omp-zshd` (Starship `⚡ tan N`, HUD summary) |
| `:jobs [kill <id\|all>]` | Live view of daemon turns, orchestration loops, boulder plans, subagents, `:tan` workers, and `omp ps` services |
| `:ops [subagents\|loops\|tan\|services]` | Unified 4-tab `fzf` Operations Center (`Ctrl-G` cycles tabs, `Ctrl-T` steer, `Ctrl-I` inject, `Ctrl-X` cancel/stop) |
| `:ulw <task>` *(alias `:ultrawork`)* | Ultrawork mode: end-to-end execution directive, `high` effort bump, active boulder/notepad context, and `@path#start-end` line-range expansion |
| `:ulw-plan <topic>` *(alias `:uplan`)* | Multi-stage planning pipeline (draft → gap audit → contract review loop) persisting `.omp-zsh/plans/<slug>.md`, syncing session `local://PLAN.md`, and registering `.omp-zsh/boulder.json` |
| `:plan show\|edit\|list\|save\|review\|approve\|deep\|execute` | Editable `local://PLAN.md` & `.omp-zsh/plans/*.md` lifecycle (`$VISUAL`/`$EDITOR` round-trip, checkbox normalization, Momus contract review) |
| `:ulw-execute [plan] [--worktree] [--make-pr] [--ship] [--bg]` | Execute boulder plan tasks one by one with wisdom notepads (`.omp-zsh/notepads/<slug>/`), independent verification gates before flipping `- [ ]` → `- [x]`, and audit receipts in `.omp-zsh/ledger.jsonl` |
| `:goal --bg [--budget 50k] <objective>` | Run a native goal in the background. Use `:goal --bg status` to inspect it and `:watch` to follow it. `:goal --bg pause` stops further turns, not work already in flight. Continue a paused goal with `:goal --bg resume`. The daemon keeps ownership while paused and checks the current session before pause, resume or drop. |
| `:ralph <task> [--promise TEXT] [--max N] [--verify-gate] [--qa] [--check CMD] [--bg]` | Evidence-audited autonomous loop (also reachable via `:goal --loop ...`) |
| `:boulder [status\|resume\|pause\|stop\|notepad\|ledger\|clear]` | Inspect, resume across shell restarts, view accumulated notepads, or inspect `.omp-zsh/ledger.jsonl` receipts |
| `:verify [--plan slug] [--qa] [--check CMD] [objective]` | Run standalone deterministic + `code-reviewer` / `qa-executor` / `gate-reviewer` verification audit |
| `:stash-prompt [push\|pop\|list\|clear]` *(`Alt-S`)* | OpenCode-style prompt stash stack for saving and restoring half-written `:` prompts across shell turns |
| `:log [-a\|-r\|list] [query]` | Searchable chronological conversation log view of the active branch (`Ctrl-T` toggles between `:log` and `:tree`; searches full message bodies using case-insensitive, space-separated substring terms, all required) |
| `:redo [N] [-n\|--no-prefill]` | Go back `N` turns (default `1`) in-place within the current session (`navigate_tree`, no fork, no new session) and preload the prompt into ZLE |

### M4 quick start

Enable only what you need **before** the plugin is sourced in `.zshrc`. Start a fresh interactive shell after changing the editor or daemon configuration.

```zsh
export OMP_ZSH_DAEMON=1
# Optional: allow the model to create teams. Not needed for :team create.
export OMP_ZSH_TEAM=1
export OMP_ZSH_KIBITZER=1
export OMP_ZSH_PREDICT_WORD=1
```

Run `:team help` to inspect the commands without starting a worker. For a read-only trial, run `:team create audit 'reader:scout=Locate the test entrypoints' --panes tmux`, inspect `:team status`, then run `:team stop`. Omit `--panes tmux` outside tmux. A member without `--worktrees` works in your checkout. A task claim coordinates work; it does not lock files or sandbox a worker.

**Compatibility:** OMP 19.8.14 provides the composer predictions, RPC sessions, extension tools and word prediction used here. The plugin coordinates [OmO-style teams](https://github.com/code-yeongyu/oh-my-openagent/blob/68d298948374f2a550dc4138df2317b7c96139ec/docs/guide/team-mode.md); no OmO installation is needed. `tmux` and `cmux` are optional. `cmux` requires `new-split --surface … --command … --focus false`; when unavailable the team still runs without viewers. [Next-prompt predictions](#predictive-zle) follow OMP's settings and can incur additional usage.

### Team Mode

With `OMP_ZSH_DAEMON=1`, create a team explicitly, or export `OMP_ZSH_TEAM=1` to expose team creation to ordinary lead turns. An active team enables the tools for its lead. Native planning and restricted tool profiles do not get a wider tool set. Team Mode does not replace OMP's native task agents or `:tan`.

```zsh
:team create audit 'reader:scout=Trace the parser' reviewer:review
:team task add Review error paths --owner reviewer
:team send reader Check the tokenizer too
:team status
:team task list
:team task update 1 completed --notes 'Verified the malformed-input case'
:team shutdown reviewer
:team stop
```

- `:team create <name> [member[:agent][=prompt] …] [--worktrees] [--panes tmux|cmux]` starts one team in this shell. Quote a whole assignment with spaces. Members without an assignment wait for mail. Default agent: `task`. Up to eight members, four concurrent turns, one serial session per member. Background turns do not grant unattended approval.
- With no inline members, OMP Zsh reads `.omp-zsh/teams/<name>/config.json` in the workspace, then under `$HOME`. Example: `{"members":[{"name":"reader","subagent_type":"scout"},{"name":"builder","category":"deep"}]}`. Choose an existing [routing category](#m3-routing-and-custom-commands) or an agent, not both. `model`, `prompt` and `worktreePath` are optional per member. `:team list` shows declarations and the active team.
- `:team send '*' <message>` broadcasts as lead. `:team status` shows replies, inbox, worker errors and checkout paths. `:team --json status` returns structured data. Use `:team task get <id>`, `:team task claim <id> [member]` and `:team task update <id> open|claimed|blocked|completed [notes]`. Members can claim open work, not take a peer's claim. The board and mailbox live for the team's lifetime, not across runs.
- `:team shutdown <member> [reason]` requests a graceful stop; a member or the lead can `approve` or `reject` it. `:team delete` requires every member to have stopped. `:team stop` or `:team delete --force` aborts the team; `:stop` also cancels the other active workflows. Teams expire after two hours. Stop the team before moving its lead session.
- Worktrees start detached at `HEAD`, not with your uncommitted edits. Only untouched checkouts created for this run are removed. Changed, committed or ignored files keep the checkout on disk. Pane viewers show output only. If the selected multiplexer is unavailable, use `:team status`.

The 12 lead tools are `team_create`, `team_list`, `team_status`, `team_delete`, `team_send_message`, `team_shutdown_request`, `team_approve_shutdown`, `team_reject_shutdown`, `team_task_create`, `team_task_list`, `team_task_get` and `team_task_update`. Workers cannot create, delete or initiate shutdown of teams.

**Adversarial planning:** `:hyperplan --slug migration review the storage migration` runs five independent investigations, five peer critiques and a synthesis before the regular draft, gap audit and contract review. A successful first pass takes 14 model turns. Finish any active team first. `--fast` and `--no-review` are unavailable here. Ctrl-C cancels the run and waits for the workers to stop. Inspect the result with `:plan show migration`: a passing review records `reviewed`, not explicit approval or execution. Use [managed planning](#planning) to revise, approve or execute it.

### Kibitzer

`export OMP_ZSH_KIBITZER=1` enables local, read-only recall during daemon turns. Bounded searches cover workspace notepads, `AGENTS.md`, `.omp/memory` and recent same-project session history. A matching observation appears with its source in the terminal, at most once per turn. It is not inserted into the model conversation. No additional model is called.

### Predictive ZLE

With the daemon running, next-prompt suggestions follow OMP's `composer.predictions` (**on by default** in 19.8.14). Each eligible completed prompt can make **one additional billed request** using the active model and conversation. OMP records usage, but the suggestion isn't a chat message and cannot run tools. There is no separate smol request. Unsupported hosts skip the suggestion.

After a turn, `OMP: predicting…` appears below the prompt while generation is pending. If a suggestion arrives before you type, `OMP: next prompt ready` invites you to type `:` then Space. History stays available while you wait and if OMP declines to suggest anything.

Type `: ` or the start of a matching follow-up. **Cyan ghost text** is an OMP next prompt; word completions stay gray and shell history keeps its own style. With `NO_COLOR`, next prompts are bold and underlined. If OMP predicts `Review the diff`, typing `: Review ` leaves only `the diff` highlighted. **Shift-Right** or **Alt-Right** inserts that remainder for editing. Both also accept word completions and intent hints. Only Enter submits. Without a suggestion, each shortcut keeps its normal action. Tab and Right keep their existing bindings.

Set shell options **before sourcing the plugin and starting the daemon**. The editor never starts a daemon just to offer a hint.

| Setting | Behavior |
|---|---|
| `composer.predictions: false` | Disable next-prompt inference in OMP and Zsh. |
| `composer.predictionAlternatives: true` | Ask for up to four alternatives in the same request. The first matching choice appears. After accepting, press Shift-Right or Alt-Right again to cycle through them before editing. |
| `composer.predictionTimeoutMs` | OMP's prediction deadline (default 15,000 ms). |
| `OMP_ZSH_PREDICT_NEXT=0` | Disable next prompts only in Zsh. Unset or `1` follows OMP; it never overrides a native opt-out. |
| `OMP_ZSH_PREDICT_WORD=1` | Enable native word completion and feedback in `: `, `:>` and `:;` drafts. OMP's `spelling.autocomplete` defaults to `auto` (local n-gram); `off` disables it. |
| `OMP_ZSH_INTENT_MODEL=provider/model` | For ambiguous bare prose only, show a hint to prepend `: `. Requires an exact model entry in the agent directory's `models.yml`, with `api: openai-completions` and a loopback `baseUrl` accepting unauthenticated requests. Known commands, assignments, paths and shell syntax stay local to Zsh. |

To try word completion, enable `OMP_ZSH_PREDICT_WORD=1` before sourcing the plugin, then type `: expla` and pause. This works before the first prompt and after `:new`. Without a matching resident, the first word starts a local, sessionless OMP process for that line. It doesn't start a chat, send a model prompt or save a transcript. Only next-prompt suggestions require a completed resident turn, and OMP can decline to suggest one.

Load `zsh-autosuggestions` before `omp-zsh`. Matching OMP suggestions take priority over its history in prompt drafts; ordinary commands keep shell history completion. Moving off the end of the line hides the hint. Bare-shell intent hints are independent and never submit a draft.

### Keybindings

**During foreground streaming (`hybrid` / `inline` / `:watch`):**
Supports legacy `ESC` Meta, CSI-u (Kitty keyboard protocol), and xterm `modifyOtherKeys`.
- **`Alt-B`** — Detach cleanly to a free Zsh prompt without stopping the turn (`Ctrl-B` is never touched so `tmux` prefix works normally; `Ctrl-S` is never touched to avoid PTY `IXON`/`XOFF`).
- **`Alt-I`** — Focus (and open if closed) the `tmux` HUD pane in `hybrid` mode, or open an inline one-line `steer>` prompt (`+ ` queues follow-up, `; ` sends `/btw`, `Esc` cancels) outside `tmux`.
- **`Ctrl-C`** — First press sends cooperative `abort`; second press detaches immediately (exit `130`).

**Inside the docked `tmux` HUD pane (`src/hud/hud.ts`):**
- **`Enter`** — Submit composer text (in `[steer]` mode: steers while running or starts a new turn when idle; supports quick prefixes `+ <msg>` to queue and `; <q>` for `/btw`).
- **`Tab`** — Cycle composer mode: `[steer]` → `[queue]` → `[btw]`.
- **`Ctrl-T`** — Toggle walking-viewport compact todos vs full expanded todo list.
- **`Ctrl-P`** — Promote oldest queued follow-up message to steering.
- **`Ctrl-K`** — Pop newest removable queued message (`followUp`, or non-live `steering`).
- **`Ctrl-A`** — Claim and answer the oldest parked approval directly in the HUD pane (or `Home` when no approvals are pending).
- **`Ctrl-X`** — Abort active turn.
- **`Alt-←` / `Alt-B` / `Esc` (when empty)** — Return focus to the main Zsh pane.
- **`Ctrl-D` (when empty) / `Ctrl-C`** — Close the HUD pane (leaves `omp-zshd` running).

### Starship Prompt Badges

When `omp-zshd` is active for the current shell, `bin/omp-starship-model` reads the atomic `shell-<pid>.status` file (~0.2 ms, zero forks) and surfaces:
- `⟳` (cyan) — detached background turn running (`⟳ ⚡N` when `N` subagents are active)
- `🪨 <slug> done/total` / `♾ iter/max` / `◎ goal` (magenta) — active boulder execution, Ralph loop, or background goal
- `⚡ tan N` (yellow) — `N` running background `:tan` tangential workers
- `⚠ approve` (bold red) — one or more tool approvals parked; run `:approve` or press `Ctrl-A` in the HUD
- Live `☐ done/total` todo counts even before JSONL flushes to disk
---

## 4. Implementation & Architecture (M1)

All `v2-next` subsystems live in isolated directories (`src/daemon/`, `src/tmux/`, `src/hud/`) to keep merges from `master` low-conflict.

```mermaid
flowchart LR
    Zsh["Zsh Shell (omp-zsh.plugin.zsh)<br/>:submit · :steer · :queue · :watch · :approve · :tui"]
    Attach["Attach Client (src/daemon/client.ts)<br/>StreamingMarkdown · Right-aligned bar · Alt-B/Alt-I"]
    HUD["tmux HUD Pane (src/hud/hud.ts)<br/>Live Todos · Subagents · Queue · Mini-Composer"]
    Starship["Starship (bin/omp-starship-model)<br/>~0.2 ms POSIX read of .status"]

    subgraph Daemon["Per-Shell Supervisor (src/daemon/server.ts — omp-zshd)"]
        Sock["Unix Socket<br/>shell-&lt;pid&gt;.sock"]
        State["DaemonStateStore<br/>src/daemon/state.ts"]
        Broker["Single-Owner UiBroker<br/>src/daemon/ui-broker.ts"]
        StatusFile["Atomic shell-&lt;pid&gt;.status"]
    end

    Omp["Resident omp --mode rpc<br/>(--resume &lt;id&gt;, protocol v2)"]

    Zsh --> Attach
    Attach <--> Sock
    HUD <--> Sock
    Sock <--> State
    Sock <--> Broker
    State --> StatusFile
    Broker --> StatusFile
    StatusFile -.-> Starship
    Daemon <--> Omp
```

### Module Breakdown

| File | Responsibility |
|---|---|
| `src/daemon/protocol.ts` | NDJSON client/server frame types, `$XDG_RUNTIME_DIR/omp-zsh/shell-<pid>.{sock,status,log}` path resolution, flat `key=value` `.status` serializer/parser, and `computeSpawnSignature()` |
| `src/daemon/state.ts` | Pure state projection (`DaemonStateStore`) for `get_state`, `todo` `TodoToolDetails`, `queue_update`, `subagent_lifecycle`/`subagent_progress`, `message_update`, `btw_delta`/`btw_record`, `prompt_result`, `session_settled`, replay ring buffer (250 frames), plus upstream-parity `todoMatchesAnyDescription()` and `selectCollapsedTodos()` |
| `src/daemon/ui-broker.ts` | Single-owner `UiBroker` ensuring at most one client owns `/dev/tty` for any interactive `extension_ui_request`; automatically releases claims back to `parked` and rebroadcasts if the claiming client detaches or disconnects |
| `src/daemon/protocol.ts` | Snapshot-bound `DaemonTarget` for session, file, prompt and workflow identity; all workflow and transport owners use the same version |
| `src/daemon/server.ts` | Per-shell supervisor with atomic turn admission, stale-target rejection, separate persistent workflow ownership, scoped loop/plan stop and safe TUI leases |
| `src/daemon/client.ts` | Reusable `DaemonConnection` + CLI entrypoint (`submit`, `watch`, `steer`, `queue`, `abort`, `btw`, `approve`, `hud`, `release-lease`, `acquire-lease`, `sync-session`, `subagents`, `start`/`stop`/`status`), `parseMidTurnKey()` (legacy/CSI-u/`modifyOtherKeys`), `formatStatusBarLine()` (right-aligned, narrow-safe footer), and `AttachSpinner` with partial-line suspend guard |
| `src/tmux/layout.ts` | Pure split planner (`chooseHudSplit`), `shouldAutoOpenHud()` / `shouldAutocloseHud()`, pane discovery/reuse via `@omp_zsh_hud_shell`, non-focus-stealing `split-window -d`, and pane focus/close helpers |
| `src/hud/render.ts` | Pure ANSI frame builder (`renderHudLines`, `buildHudScreenBuffer`) for header, approval alert banner, phase-grouped walking-viewport todos with subagent glow (`⚡`), queue chips, subagent list, `/btw` preview, split stream tail, and pinned bottom mini-composer |
| `src/hud/hud.ts` | Interactive alternate-screen terminal HUD connecting to `omp-zshd` over Unix socket with debounced redraw, `SIGWINCH` resize handling, raw-mode composer + shortcuts, in-pane approval modal (`Ctrl-A`), and autoclose grace timer |
| `src/next/scrollback.ts` | Tier 2 pull-based terminal scrollback capture (`tmux`, `zellij`, `kitty`, `wezterm`, macOS `iTerm2`), alt-screen/ANSI/CR stripping, in-place secret scrubbing, line/byte tail capping, and `sanitize-pipe` CLI for `cmd 2>&1 \| : <prompt>` fallback |
| `src/next/orch-state.ts` | Repo-scoped `.omp-zsh/` state store: plans with frontmatter & column-zero checkboxes, `local://PLAN.md` two-way sync, `boulder.json`, `notepads/<slug>/*.md`, `loops/*.json`, `ledger.jsonl`, and atomic `stop.flag` kill switch |
| `src/next/workflow-options.ts` | Shared workflow argument grammar, option completion and objective selection |
| `src/next/intent-review.ts`, `src/next/intent-editor.zsh`, `src/next/intent-preview.ts` | Draft review, pre-submit guard and optional editor rendering |
| `src/next/magic-keywords.ts`, `src/next/prepare-turn.ts`, `src/next/intent-gate.ts` | Native candidate detection, agent flags, plugin modifiers and bounded `@path#start-end` expansion |
| `src/next/plan-workflow.ts` | Unified §2.5 editable plan artifact loop (`show`/`edit`/`list`/`save`/`approve`/`review`) and OmO multi-stage `:ulw-plan` pipeline (Prometheus → Metis gap analysis → Momus review loop) |
| `src/next/verify-gate.ts` | Independent verification gate: Gate 0 deterministic Git diff + local check fail-fast, `code-reviewer`, optional `qa-executor`, and `gate-reviewer` writing receipts to `.omp-zsh/ledger.jsonl` and `verification.md` |
| `src/next/orchestrator.ts` | Unified autonomous loop & Boulder execution controller (`:ralph`, `:goal --loop`, `:ulw-execute`, `:boulder`, `--worktree`, `--make-pr`, `--ship`) |
| `src/next/ops-center.ts` | Unified 4-tab Operations Center (`:ops`), live `:hub`, and live `:jobs` (`Subagents` · `Loops & Boulder` · `Tan Workers` · `Services`) |
| `src/next/team/` | Lead/member tools, shared mailbox and task claims, worker sessions, pane viewers, safe worktree cleanup and `:hyperplan` critic rounds |
| `src/next/kibitzer.ts` | Same-project evidence search and per-session suppression of repeated nudges |
| `src/next/predict-editor.zsh`, `predict-bridge.ts`, `predictions.ts` | ZLE draft ownership, asynchronous suggestion transport, native word feedback, per-turn follow-up cache and loopback-only classifier |
| `src/next/orch-ext.ts` | Bundled `omp -e` orchestration tools (`boulder_status`, `notepad_append`) and opt-in discipline hooks (`OMP_ZSH_WRITE_GUARD=1`, `OMP_ZSH_RULES_INJECTOR=1`) |
| `src/next/notify.ts` | Non-blocking OSC 9 / OSC 777 / tmux DCS passthrough terminal & optional desktop notifications (`OMP_ZSH_NOTIFY=1`) |
| `src/term-context-ext.ts` | Bundled `omp -e` extension hosting Tier 1 `<shell_activity>`, Tier 2 `terminal_scrollback`, orchestration tools, and discipline hooks |

### Oneshot Modes & Orchestration Settings (`v2-next`)
- **`:1 <prompt>`** (`:once`, `:oneshot`) runs a stateless isolated turn in a new saved session without changing `OMP_ZSH_SESSION_ID` or colliding with a background `omp-zshd` turn; `:continue` (`:c`) / `:continue -` (`:c -`) / `:resume <id>` resumes it anytime.
- **`:0 <prompt>`** (`:tmp`, `:temp`, `:ephemeral`) runs ephemerally with `omp --no-session` so nothing is saved to disk.
- **Opt-in Orchestration & Discipline Settings (`:settings omp-zsh`):** `OMP_ZSH_INTENT_GATE`, `OMP_ZSH_VERIFY_GATE`, `OMP_ZSH_NOTIFY`, `OMP_ZSH_WRITE_GUARD`, `OMP_ZSH_RULES_INJECTOR` (all default `0` so plain shells stay zero-overhead).

### Key Invariants
1. **Zero overhead on plain shells:** Without `OMP_ZSH_DAEMON=1` / `OMP_ZSH_NEXT=1` or an active `shell-$$.sock`, Zsh dispatches directly to `src/runner.ts` and `bin/omp-starship-model` skips daemon parsing after a single `[ -f ... ]` stat.
2. **No `running` → `idle` race on cold spawn:** `spawnOmpChild()` drains initial `get_state` before `submit` marks `status = "running"`, and `DaemonStateStore` refuses `get_state` `isStreaming: false` transitions while `activePromptId` is active.
3. **Clean `:tui` session lease handoff:** `_omp_zsh_run_omp_interactive` calls `release-lease` before launching `omp` TUI (aborting cleanly if a background turn is still running) and `acquire-lease` on exit so JSONL writes never race.
4. **Clean terminal output & zero scrollback corruption:** No DECSTBM scroll regions; `AttachSpinner` suspends whenever stdout lacks a trailing newline, clears its line before writing stdout/stderr, and redraws underneath line-buffered Markdown output.
5. **Async prompt ACK resilience (`omp v19.4.1+`):** `OmpZshDaemon` tracks `prompt`/`abort_and_prompt` ACKs asynchronously (`pendingPromptAcks`) and ignores stale `session_settled` frames from prior autonomous turns while an explicit `activePromptId` awaits its `prompt_result`.
