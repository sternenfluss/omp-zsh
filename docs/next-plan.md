# `omp-zsh` Next Plan (`v2-next` / Code Name: `next`)

Design and roadmap for the next major generation of `omp-zsh` (**`v2`**, code name **`next`**), consolidating the remaining post-`v1.0.0` backlog alongside researched porting candidates from **OpenCode** and **Oh My OpenCode / Oh My OpenAgent (`omo`)**.

---

## 1. Dual-Branch Strategy (`master` / `v1.x` vs `v2-next`)

`omp-zsh` maintains two parallel development tracks after `v1.0.0`:

| Branch | Release Track | Charter | What Belongs Here |
|---|---|---|---|
| `master` | **`v1.x`** | Faithful, zero-daemon Zsh shell integration for upstream `omp` | Bug fixes, ZLE/highlighter/completion polish, upstream `omp` CLI/RPC/slash-command parity, `:git` / `:settings` / `:sessions` improvements, documentation, and housekeeping |
| `v2-next` | **`next` (`v2.x`)** | Beyond-OMP orchestration, persistent shell runtime, and multi-model agent workflows | Everything from `master` (merged/cherry-picked continuously) **plus** aggressive features that expand beyond stock `omp` capabilities: `omp-zshd` daemon, extension hook harness, Ultrawork/Ralph autonomous loops, boulder-backed plan→execute workflows, semantic category/fallback routing, Team Mode + `tmux` orchestration, pull-based scrollback, and predictive ZLE |

### Boundary Rule
- **Ships on both (`master` + `v2-next`):** Wraps an existing `omp` primitive (CLI, RPC, session JSONL, config) or improves pure Zsh/`fzf`/Git shell ergonomics without introducing a resident daemon or new orchestration state machine.
- **Ships on `v2-next` only:** Introduces a persistent per-shell runtime (`omp-zshd`), a bundled `omp` extension hook pipeline, cross-session orchestration state (`.omp-zsh/`), multi-model delegation/fallback policies, or shell-native workflows that `omp` itself does not provide.

### Merge Flow
1. Core fixes and `v1.x` features land on `master` first, then fast-forward/merge into `v2-next`.
2. `v2-next`-only subsystems live in isolated modules (`src/daemon/`, `src/next/`, `extensions/next-*`) so merging `master` → `v2-next` stays low-conflict.
3. Experimental `v2-next` features are opt-in via `OMP_ZSH_NEXT=1` or explicit command/config flags until `v2.0.0` stabilization.

---

## 2. Remaining Backlog (Carried Forward)

*All `v1.0.0` prerequisites—including `:/<cmd>` deprecation removal, 4-layer aliases, `:config-model`, `:settings`, `:agent`/`:agents`, Phase 1 Git workflow, and foreground `:goal`—are already shipped. Below are the remaining unshipped items, tagged by target track.*

### 2.1 Remaining `omp` Slash Commands & Local Polish (`v1.x` + `next`)

| `omp` Surface | Description | Upstream Mechanism | Implementation Path | Track |
|---|---|---|---|---|
| `/security <subcmd>` | OMP-native security scans | RPC (`/security`) | One-shot RPC `/security` (optional `fzf` over `scans` → `show`) | `v1.x` + `next` |
| `/setup` (`providers`) | Provider onboarding wizard | CLI (`omp setup`) | Direct CLI passthrough `:setup` → `omp setup` | `v1.x` + `next` |
| `/omfg` / `ttsr` | Inspect & test TTSR rules | CLI (`omp ttsr list\|test\|scan --json`) | `fzf` rule inspector (`Enter` view/test); complaint forging stays in `:tui` | `v1.x` + `next` |
| `/prewalk`, `/advisor`, `/extended-context`, `/skillful`, `/computer`, `/browser` | Per-session mode toggles | CLI flags (`--prewalk`, `--advisor`, `--config`) | Optional shell env toggles (`OMP_ZSH_PREWALK=1`, `OMP_ZSH_ADVISOR=1`, …) mirroring `:fast`/`:slow` (note: per-agent `prewalk`/`advisor` already work via `:agent`/`:agents`) | `v1.x` + `next` |
| Auto-`$PAGER` for long static output | Auto-pipe `:changelog full` / `:dump` into `less -FRX` when taller than terminal height | Local (`src/rpc-cmd.ts` / `src/cli.ts`) | Reuse `src/git.ts` pager helper | `v1.x` + `next` |

**Already covered or intentionally TUI-only:**
- Prompt-expanding commands (`/review [ref|#N|!N] [focus]`, `/annotate code-review [focus]`, `/ratchet [goal]`, and custom `.omp/commands/*.md`) already work inline via `: /<cmd> [args]`.
- TUI-only overlays (`/hotkeys`, `/debug`, `/extensions` live toggles, `/collab`/`/join`/`/leave`, `/live`, `/record`, `/restart`, `/exit`, `/quit`) remain in `:tui` unless upstream adds an `--open-overlay` / `--command` CLI flag.

### 2.2 Unified Git Workflow — Phase 2 & 3 (`v1.x` + `next`)

*(Phase 1 shipped in `v0.7.0`: `:git`/`:g`, `::` prefix, pre-turn `write-tree` snapshots, `:diff`/`:d`, `:commit` + `--amend` + SHA tracking, `:commit-preview`/`:cp`, reversible `:undo`, `:gs`, `:stash`, `:gb`, `:wt` passthrough.)*

- **Phase 2 — Multi-Mode `:git ui` `fzf` Panel & `:wt` Worktree Manager (`v1.x` + `next`):**
  - 5-mode `fzf` panel (`Ctrl-G` cycle: **Changes** → **Commits** → **Worktrees** → **Stashes** → **Branches**) built on `src/fzf.ts`:
    - `Tab` multi-select stage/discard with count confirm
    - `Enter` toggle/switch/`cd`
    - `Ctrl-O` → native `omp git` split-diff round-trip (returning to `:git ui`)
    - `Ctrl-C` → `omp commit`
    - `Ctrl-P` → `:commit-preview` ZLE preload
    - `Ctrl-X` → discard/drop with confirm
  - Upgrade `::commit`, `::undo`, `::gs`, `::stash`, `::gb`, `::wt` to open `:git ui <mode>` directly (`::diff` stays `omp git`).
  - Interactive `:wt [branch|add|clear]` unifying `git worktree list --porcelain` + `omp worktree list --json` (`ovnfs` + session bindings) + RPC `/wt <branch>` + Zsh `cd` sync.
- **Phase 3 — Agent-Aware Git Polish (`v1.x` + `next`):**
  - `:review [ref|turn] [focus]` shortcut + `:diff --ask` / `Ctrl-R` in `:git ui` sending selected file/commit/turn diffs to the active session or `: /review`.

### 2.3 Release & Codebase Housekeeping (`v1.x` + `next`)

- **`omp-zsh update --version latest`:** Add `git ls-remote --tags --sort=-v:refname` resolution in `bin/omp-zsh` so users can track the highest `vX.Y.Z` tag (with `--ref master` / `--ref v2-next` for edge tracks).
- **Consolidate remaining inline `fzf` wrappers:** Migrate remaining inline `spawnSync("fzf", ...)` calls in `src/rpc-cmd.ts` and `src/local-cmd.ts` onto `src/fzf.ts`.

### 2.4 Persistent Per-Shell Supervisor (`omp-zshd`) & Live Agent/Job Operations (`next` — *Implemented except upstream `:vibe`*)

Implemented via `src/daemon/`, `src/hud/`, `src/tmux/`, and `src/next/ops-center.ts`: consolidates persistent-process goals (`:goal --bg`, `:steer`, `:queue`, `:ralph`, `:ulw-execute`) and live agent/job operations (`:hub`/`:subagents`, `:jobs`, `:tan`, `:ops` 4-tab Operations Center; `:vibe` awaits upstream RPC hooks).

- **Transport & Lifecycle:** Lightweight Bun supervisor per shell owning one resident `omp --mode rpc --resume <id>` over `$XDG_RUNTIME_DIR/omp-zsh/shell-<pid>.sock`, cleaned up via `zshexit` hook + parent-PID liveness reaping. Opt-in via `OMP_ZSH_DAEMON=1` or automatically started on stateful commands.
- **Session Lease Hygiene:** `:tui` cleanly pauses/hands off the daemon's RPC lease before opening TUI and re-attaches on exit.
- **Detached Approvals (`:approve` / `:watch`):** Parks incoming `extension_ui_request` frames, raises a Starship alert badge (`⚠ approve`), and resolves via `:approve` or `:watch` (`Ctrl-C` detaches without killing the background turn).
- **Capabilities Unlocked:**
  1. **Background work:** `:goal --bg <obj>` runs a native session goal; `:ralph --bg` and `:ulw-execute --bg` run plugin loops. `:steer` / `:queue` target the resident turn, not arbitrary jobs. Pause a background goal with `:goal --bg pause`. `:autoresearch` forwards to omp; it is not a separate daemon loop.
  2. **Live `:hub` / `:subagents`:** Queries live RPC `get_subagents` + `get_subagent_messages`, adding **`Ctrl-T` steer (`steer_subagent`)**, **`Ctrl-X` cancel (`cancel_subagent`)**, and **`Enter` live stream** (avoiding `Ctrl-S` due to PTY `IXON`).
  3. **Live `:jobs`:** Shows resident work, plugin loops, Boulder plans, subagents, tangential workers and `omp ps` services. Each has its own control scope.
  4. **Background `:tan <work>`:** Starts an independent `--no-session` RPC worker. Use `:tan list|show|steer|inject|cancel`; results enter the main session only on explicit injection.
  5. **Unified 4-Tab Operations Center (`fzf`):** `Ctrl-G` cycles **Subagents** → **Loops/Boulder** → **Tan Workers** → **Services (`omp ps`)**.
  6. **Native `:vibe` Parity (Upstream Dependency):** Requires both `omp-zshd` and upstream RPC commands (`vibe_mode` / `get_vibe_workers`) over `VibeSessionRegistry`; until then `:vibe` hands off to `:tui`.

### 2.5 Planning Mode — Phase B (`v1.x` local loop / `next` full review loop — *Implemented on `v2-next`*)

*(Phase A shipped in `v0.8.0`: one-shot `:plan` + 2-step `:architect`/`:arch` with auto model restoration; sticky multi-turn read-only planning + Starship `📐 plan` pill also works via `:agent plan` / `Alt-A`.)*

- **Editable plan loop:** `:plan save` imports a named `local://<slug>-plan.md` proposal or `local://PLAN.md`. Workspace edits and verified checklist progress sync back to OMP. A successful contract review marks the revision `reviewed`; only `:plan approve` marks it `approved`. Editing invalidates the decision. `:plan execute` is a separate action.
- **Native planning and proposal review:** `:plan native on|off|status|<task>` uses OMP's resident `/plan` and live session state. When OMP proposes a plan, review the full file, refine, dismiss or explicitly approve and execute. No separate `/plan-review` command is required. See [Planning](next.md#planning).
### 2.6 Tier 2: On-Demand Terminal Scrollback Capture (`next` — *Implemented*)

Implemented via `src/next/scrollback.ts`, `src/term-context-ext.ts` (`terminal_scrollback` tool via `pi.registerTool(...)`), `src/runner.ts`, `src/daemon/`, and ZLE pipe rewriting in `omp-zsh.plugin.zsh`:

- **Backends:** `tmux` (`tmux capture-pane -p -J -S -N -t "$TMUX_PANE"`), `zellij` (`zellij action dump-screen`), `kitty` (`kitten @ get-text --extent=last_cmd_output|all`, paired with existing OSC 133 markers), `wezterm` (`wezterm cli get-text`), optional macOS `iTerm2`.
- **Hygiene:** Strip ANSI & alternate-screen frames (`\e[?1049h`..`\e[?1049l`), collapse `\r` progress overwrites, scrub secrets in-place, cap tail lines/bytes (default 120 lines / 16 KiB; configurable via `:settings` / `OMP_ZSH_SCROLLBACK*`), and preview via `:ctx scrollback [lines]`.
- **Pipe Fallback for Non-API Terminals:** Supports `cmd 2>&1 | : fix this` (and `|&`, `| :1`, `| :0`, `| :ask`, …) via ZLE rewrite without shadowing Zsh's `:` builtin.
### 2.7 Autocomplete, Next-Prompt Suggestion & 2-Tier Intent Detection (`next`)

- **Word Autocomplete (`predict_word`):** Upstream `crates/predict` (`ngram` sub-ms default, opt-in `SmolLM2-135M` Q8_0 GGUF ~10–16 ms, macOS `apple`) exposed via RPC `predict_word` / `predict_word_feedback`. Render as ZLE ghost text (`POSTDISPLAY` + async `zle -F` fd) scoped to `: ` / `:>` / `:;` so `zsh-autosuggestions` keeps normal shell commands. Needs warm `omp-zshd` or RPC sidecar for <20 ms keystroke latency.
- **Next-Prompt Suggestion:** Post-turn cache rendered in `POSTDISPLAY` on empty `: `; uses upstream RPC `predict_next_prompt` when exposed (fallback: background `omp -p --no-session --no-tools --model @smol`).
- **2-Tier Intent Detection:** Tier 0 deterministic Zsh check (`whence -w`, paths, assignments, syntax — <1 ms) → Tier 1 only on ambiguous multi-word fallback using a warm tiny local instruct model (`lfm2.5-230m` / `gemma-3-1b`) via `omp-zshd`.

### 2.8 Native OMP Composer & Working-Status Affordances (`next`)

Adopt selected features from omp 19.8 without recreating its TUI or injecting its hidden instructions. See the [Magic Keyword Guard design](magic-keyword-guard.md) for proposed policies, aliases, editor behavior, and acceptance checks.

| Candidate | Zsh surface | Contract / guardrails | Priority |
|---|---|---|---|
| **Working-row shimmer** | Reuse the existing stderr status lines in `runner.ts`, `goal.ts`, and `daemon/client.ts`; render the live label with a time-varying truecolor shimmer while keeping the current spinner, retry text, and todo trailer. | Shared renderer; preserve line ownership, width truncation, `NO_COLOR`/non-TTY behavior, and suspend/mute rules while a prompt or TUI owns the terminal. No extra animation process. | **P1** |
| **Magic Keyword Guard** | Offer `native`, `smart` (recommended), and `explicit` policies. Shimmer on intentional keywords; underline ambiguous mentions and offer to make them literal before sending. | Match native prose boundaries first. Preserve ordinary `: <prompt>` input, allow explicit aliases, and never silently rewrite text. Keep confirmation independent of animation. | **P1** |
| **Retry maintenance status** | Show `Retrying (attempt/max) in …` with the current failure reason and provider reset countdown where known. | Reuse retry state already emitted by runner/daemon; never infer retryability from spinner text. Keep Ctrl-C / `:abort` cancellation intact. | **P1** |
| **Native session-state facts** | Surface `planModeEnabled`, `fastModeSupported`, advisor state, extended context, dictation, and computer availability through `:info` or HUD only where the host supports them. | Read optional `get_state` fields; absent/unknown stays hidden. Do not shadow omp's settings or implement native modes locally. | **P2** |
| **Large-paste threshold parity** | Align the Zsh large-paste-to-`local://` threshold with `paste.autoFileThreshold` (currently 2000 lines by default; zero disables) where the setting is available. | Keep Zsh fallback behavior for unavailable settings; preserve the current preview/confirm path for rich paste attachments. | **P2** |
| **Local handoff brief** | `:handoff --local` / `:ho --local` saves a brief without calling a model and prints the saved path. | Requires OMP 19.8.3+; ordinary `:handoff [focus]` remains model-backed. | **P2 · implemented** |

**IntentGate boundary:** let omp handle native keyword effects, including `ultrathink`. The guard helps users review their draft; it does not override omp settings or guarantee suppression after template expansion. Keep `ulw` and `ultrawork` in Next's IntentGate.

### 2.9 Unified workflow intent and shimmer (`next` — M2.1.1–2 implemented)

**[Workflow intent and shimmer](workflow-intent.md)** is the design for connecting the Magic Keyword Guard to the shipped agent registry and OmO ports. Resolve the command, actor, destination, continuation owner and modifiers once; use that decision for both the pre-submit hint and dispatch. Keep the native goal, Ralph, Boulder and independent workers separate. Prose can request a native effect, never authorize a plugin loop, persistent agent switch, verification command or publication.

- **Before Enter:** show the effective action, not just the spelling. `:goal --bg` with an objective previews a background goal; `:goal --bg status` is a static control. A busy session cannot turn a read-only agent request into an unrestricted steer.
- **After Enter:** only live state can drive an activity shimmer. Keep pending approvals, warnings, stale records and completed runs static. See the [candidate priorities and motion rules](workflow-intent.md#4-shimmer-communicates-an-effect-not-a-match).
- **Scope:** deterministic resolution for existing workflows. The optional classifier in §2.7 may suggest a draft, never dispatch it. The OmO research in §3 is not a list of installed agents or magic words.

---

## 3. Ecosystem Research: OpenCode & Oh My OpenCode / Oh My OpenAgent (`omo`)

Primary sources reviewed: [OpenCode Docs (`opencode.ai/docs`)](https://opencode.ai/docs/cli), [OpenCode Commands](https://opencode.ai/docs/commands), [OpenCode Agents](https://opencode.ai/docs/agents), [OpenCode Snapshots](https://opencode.ai/docs/snapshots), [OpenCode Keybinds](https://opencode.ai/docs/cli/keybinds), [Oh My OpenAgent Docs (`ohmyopenagent.com/docs`)](https://ohmyopenagent.com/docs), and [`code-yeongyu/oh-my-opencode`](https://github.com/code-yeongyu/oh-my-opencode) (rebranded to `oh-my-openagent` / `omo`).

### 3.1 OpenCode (`v2`) — Commands, Runtime & UX Primitives

| Area | OpenCode Primitive | Notable Mechanism / Edge |
|---|---|---|
| **Runtime Architecture** | Shared background server (`opencode service`) + `--standalone` / `--server <url>` + `opencode mini` | Every local client attaches to one background daemon owning sessions, permissions, and tool execution; `opencode mini` provides a minimal non-fullscreen loop with `Ctrl-L` screen clear. |
| **Combined History & FS Snapshots** | `/undo` (`<leader>u`) & `/redo` (`<leader>r`) | Captures pre-/post-step Git trees in a **separate internal Git object database** (never creates commits or touches `.git/index`). `/undo` restores **both** conversation state and attributed file changes and puts the reverted user prompt **back into the composer** for editing; `/redo` cancels the staged rollback until a new prompt commits it. |
| **Rich Custom Commands** | `.opencode/commands/<nested>.md` + JSONC `commands` | Supports `$ARGUMENTS`, positional `$1..$N` (last placeholder consumes remainder), fallback append, **pre-submission shell injection** (`` !`git diff --cached` ``), and frontmatter `agent`, `model` (`provider/model#variant`), and `subagent: true|false` (runs in background child session and reports back to parent). Hot-reloads on edit. |
| **Context References & Prompt Ergonomics** | `@path#20-45`, `prompt.stash` / `pop` / `list`, `prompt.queue` vs steer | Line-range `@path#start-end` attachment syntax; stashing half-written prompts; Enter steers a running session while `<leader>Enter` queues for after completion; `Ctrl-B` backgrounds blocking tools. |
| **Diff Review State** | Diff scope switcher (**All / Committed / Uncommitted / Last turn / Base**) + per-file `reviewed` toggle (`m`) | Tracks which files the user has reviewed during a turn/branch review and advances automatically in single-file mode. |
| **Agent Permissions & Step Caps** | Ordered wildcard `permissions` (`action`, `resource`, `effect: allow\|ask\|deny`, last match wins) + `steps: N` | Declarative per-agent tool/path/command/subagent guardrails; on step `N`, tools are stripped and the model summarizes cleanly. |
| **Code Mode & Built-in Session/Worktree Tools** | `execute` JS sandbox over tool catalog; `opencode.session.{rename,move}`; `worktree_{create,list,remove}` | Lets the model chain parallel reads/tool calls without stuffing intermediate blobs into context, and move its own session into a freshly created worktree. |

### 3.2 Oh My OpenCode / Oh My OpenAgent (`omo`) — Orchestration Frameworks & Commands

`oh-my-opencode` evolved into `oh-my-openagent` (`omo`) across Ultimate (OpenCode plugin), Light (Codex CLI hook/component suite), and OmO Native (`omo` standalone). Its design separates **intent detection**, **planning**, **execution**, **verification**, and **lifecycle discipline**:

#### 1. Ultrawork (`ultrawork` / `ulw`) & IntentGate
- **IntentGate (`keyword-detector` hook):** Regex-based detector on user prompts (not an extra LLM classifier) for explicit mode keywords: `ultrawork`/`ulw`, `team mode`/`team-mode`/`teammode`, `hyperplan`, `hyperplan ultrawork`, plus `think`/`ultrathink` (`think-mode` hook bumps reasoning effort to `high`).
- **Ultrawork Mode (`ulw`):** Zero-ceremony "just finish it" prompt injection: forces parallel read-only exploration, notepad planning, delegated execution, verification with concrete evidence, and refusal to stop halfway.

#### 2. Ralph Loop → Persistent `/goal` & Evidence-Audited `ulw-loop`
- **Classic Ralph Loop (`/ralph-loop`, `/ulw-loop`, `/cancel-ralph`):** Self-referential development loop (`"task" [--completion-promise=TEXT] [--max-iterations=N]`) driven by a `Stop` / `session.idle` hook that keeps re-injecting continuation prompts until the model emits a verified completion promise or hits the iteration cap.
- **Evolved `/goal` & `/stop-continuation`:** Replaced `/ulw-loop` slash command in OmO Ultimate with persistent per-session `.omo/goal/<sessionID>.json` (`create_goal`, `update_goal`, `get_goal`), idle re-injection, and `/stop-continuation` (single kill-switch clearing todo continuation, active Goal, and boulder state).
- **Codex/Native `ulw-loop` Evidence Audit Trail:** Stores structured state under `.omo/ulw-loop/` and gates completion behind a dedicated **reviewer trio**: `code-reviewer` (diff, tests, risk), `qa-executor` (runs real scenarios and records surface evidence), and `gate-reviewer` (approves unless it can cite a failed success criterion).

#### 3. Structured Plan → Execute Pipeline (Prometheus / Metis / Momus → Atlas → Boulder + Notepads)
Originally named after Greek mythology (`Prometheus` planner, `Metis` gap consultant, `Momus` ruthless reviewer, `Atlas` conductor, `Sisyphus-Junior` executor), refined in OmO Native into same-session skills + plan-gated specialists:

- **Planning (`/ulw-plan`):**
  1. Parallel read-only codebase/docs research (`explore`, `librarian`, `architect`).
  2. Adaptive interview (**CLEAR intent** → asks only surviving owner-decisions; **UNCLEAR intent** → adopts best-practice defaults and forces high-accuracy review).
  3. **Gap Analysis (`plan-consultant` / Metis):** Read-only specialist catches implicit knowledge, scope creep, ambiguities, and missing acceptance criteria before writing the plan.
  4. **Decision-Complete Plan Artifact (`.omo/plans/<slug>.md`):** Drafted in `.omo/drafts/<slug>.md` (compaction-safe), finalized as column-zero `- [ ] N. <title>` checkboxes with file refs, concrete acceptance criteria, QA scenarios, and recommended executor category.
  5. **High-Accuracy Review Loop (`plan-reviewer` / Momus):** One-shot, approval-biased contract reviewer that verifies every file reference exists, tasks don't contradict, and QA scenarios specify tool/steps/expected result; loops until `APPROVE`.
  6. **Adversarial Alternative (`/hyperplan`):** Spawns hostile critics in Team Mode to cross-critique high-stakes plans before finalizing `.omo/plans/*.md`.
- **Execution (`/ulw-execute` / legacy `/start-work`):**
  - Flags: `[plan-name] [--worktree <path>] [--make-pr] [--ship]` (`--ship` stays on the job until CI + review gates pass and PR merges).
  - **Boulder State (`.omo/boulder.json`):** Multi-work registry (`active_plan`, `plan_name`, `session_ids`, `status`, `worktree_path`). Combined with `ulw-execute-continuation`, any dead/new session resumes seamlessly from unchecked checkboxes (`"Resuming 'user-auth' - 2 of 8 tasks complete"`).
  - **Wisdom Accumulation Notepads (`.omo/notepads/<plan>/`):** `learnings.md`, `decisions.md`, `issues.md`, `verification.md`, `problems.md` — extracted after each completed task and passed forward to subsequent workers so mistakes never repeat.
  - **5-Gate Checkbox Verification:** Plan reread → automated verification → manual QA artifact → adversarial QA → cleanup receipts, logged to `.omo/ulw-execute/ledger.jsonl` before flipping `- [ ]` → `- [x]`.

#### 4. Semantic Categories, Model Profiles & Escalation Lanes
- **Intent Profiles (`model_profile`):** Users choose an intent (`capable`, `deep`, or pinned `provider/model`) instead of memorizing model IDs; harness walks ordered provider fallback chains using connected providers.
- **Semantic Categories (`task(category=...)`):** Decouples *what kind of work* from *which model ID*:
  - `architect`, `ultrabrain`, `deep-low`, `deep-high`, `visual-engineering`, `artistry`, `quick`, `unspecified-low`, `unspecified-high`, `writing`.
  - **Escalation pattern:** Default `deep-low` workers run on a fast/mid reasoning model and return `ESCALATE: deep-high` when a central architectural/invariant decision cannot be settled from local evidence alone.
- **Runtime Fallback (`runtime-fallback` + `model-fallback` hooks):** Automatically fails over across a model chain on `429`/`5xx`/provider outage without aborting the turn.

#### 5. Specialized Workflows & Built-in Skills
- **`/refactor <target> [--scope=file|module|project] [--strategy=safe|aggressive]`:** LSP rename/refs + `ast-grep` structural transforms + architecture analysis + TDD verification loop.
- **`/remove-ai-slops` + `comment-checker` hook:** Strips AI-generated code smells (verbose narration comments, redundant try/catch, over-engineered wrappers); `comment-checker` runs on `PostToolUse` (`edit`/`write`) with `// @allow` escape hatch.
- **`init-deep [--create-new] [--max-depth=N]`:** Generates *hierarchical* `AGENTS.md` files across subdirectories (vs single root `AGENTS.md`).
- **`ulw-research`:** Saturation research swarm across codebase, docs, and web with claim graph and execution-backed verification for contested claims.
- **`review-work`:** Post-implementation real-surface QA + independent gate reviewer.
- **`security-research`:** Multi-agent Team Mode skill (vulnerability hunters + PoC engineers).
- **`git` (formerly `git-master`) skill:** Commit Architect (atomic multi-commit splitting by file count & repo commit style detection), Rebase Surgeon, History Archaeologist.

#### 6. Team Mode, `mass-ulw` DAGs & `tmux`/`cmux` Visualization
- **Team Mode (opt-in, 12 `team_*` tools):** Lead (current session) + up to 8 members (`category` or custom `subagent_type`), shared peer-to-peer mailbox (`team_send_message`), file-locked shared task board (`team_task_*`), graceful shutdown handshake, optional per-member Git worktrees, and optional **`tmux` / `cmux` live pane layout** streaming each member in its own pane.
- **`mass-ulw`:** Dependency-graph (`workflow` DAG) orchestration across many ordered phases.

#### 7. Kibitzer (Resident Memory-Recall Sidecar)
- One lazy, resident, **read-only** sidecar per main session receiving bounded, redacted prompt/tool events. Wakes only when a stored memory becomes relevant, verifies against workspace/transcript (capped read-only tool budget), and emits a lightweight **nudge**—never writes files or memory.

#### 8. 5-Tier Lifecycle Hook Architecture
OmO composes 58+ hooks across 5 tiers (`Session`, `Tool Guard`, `Transform`, `Continuation`, `Skill`) over `PreToolUse`, `PostToolUse`, `Message`, `Event`, `Transform`, and `Params`. Highest-leverage hooks beyond stock `omp`:
- **Continuation:** `todo-continuation-enforcer`, `ulw-execute-continuation`, `compaction-todo-preserver`, `stop-continuation-guard`.
- **Quality & Safety:** `comment-checker`, `write-existing-file-guard` (blocks overwriting unread files), `edit-error-recovery`, `json-error-recovery`.
- **Resilience:** `runtime-fallback`, `preemptive-compaction`, `compaction-context-injector`, `unstable-agent-babysitter`.
- **Context & UX:** `rules-injector` (glob-conditional `.omp/rules/` or `.claude/rules/`), `session-notification` (OS alert on idle/approval), `background-notification`, `think-mode` keyword effort bump.

---

## 4. Porting Candidates Matrix (`omp-zsh` v1.x vs `next`)

### 4.1 High-Leverage Candidates to Port

| Candidate | Proposed `omp-zsh` Surface | Inspired By | What Stock `omp` Lacks / What `omp-zsh` Adds | Track | Implementation Layer | Priority |
|---|---|---|---|---|---|---|
| **Ultrawork Mode & IntentGate** | `:ulw <task>` + opt-in detection of plugin-specific triggers (`ulw`, `ultrawork`) | OmO (`ultrawork`, `IntentGate`, `think-mode`) | Add plugin-specific mode and effort instructions before RPC dispatch; defer native keywords to omp (see §2.8). | **`next`** | Zsh dispatch + `src/next/intent-gate.ts` + extension hook | **P0** |
| **Ralph Loop / Evidence-Audited Goal Loop** | `:goal --loop` / `:ralph <task> [--promise TEXT] [--max N] [--verify-gate]` + `:stop` (`:stop-continuation`) | OmO (`/ralph-loop`, `/ulw-loop`, `/goal`, `/stop-continuation`) | Extends `v0.6.0` `:goal` with background `omp-zshd` execution, optional completion-promise verification, independent `code-reviewer` + `gate-reviewer` audit before marking done, and single `:stop` kill-switch for goal + todos + boulder | **`next`** | `omp-zshd` + `src/goal.ts` + `src/next/verify-gate.ts` | **P0** |
| **Boulder Plan → Execute Loop + Notepads** | `:ulw-plan <topic>` → `.omp-zsh/plans/<slug>.md` → `:ulw-execute [plan] [--worktree] [--make-pr] [--ship]` + `:boulder` | OmO (`/ulw-plan`, `/ulw-execute`, Prometheus/Metis/Momus/Atlas, `.omo/boulder.json`, notepads) | Full decision-complete plan interview + read-only gap-analysis & plan-review passes, cross-session `.omp-zsh/boulder.json` resume across shells/restarts, `.omp-zsh/notepads/<slug>/` wisdom accumulation, and per-checkbox verification ledger | **`next`** | `src/next/plan-workflow.ts` + `omp-zshd` + extension continuation hook | **P0** |
| **Semantic Categories, Model Profiles & Runtime Fallback** | `:profile [capable\|deep\|fast]` + `:route` / category config in `~/.omp-zsh/next.jsonc` (`ultrabrain`, `deep-low`/`deep-high`, `quick`, `visual`, `writing`) + automatic `429`/`5xx` chain failover | OmO (`model_profile`, categories, `runtime-fallback`) | Stock `omp` has static `modelRoles` (`default`/`smol`/`slow`/`plan`) without intent-based multi-provider fallback chains or automatic mid-session `429`/`5xx` failover across connected providers | **`next`** | `src/next/routing.ts` + `omp-zshd` RPC retry/fallback hook | **P1** |
| **Unified `:undo` (Conversation + FS Snapshot) + Composer Restore** | `:undo --both` / upgrade `:undo` to optionally rewind session JSONL *and* pre-turn Git tree, preloading the reverted prompt into Zsh `LBUFFER` via `print -z` | OpenCode (`/undo`, `/redo`, internal Git ODB snapshots) | `omp-zsh` already captures pre-turn `write-tree` snapshots (`src/git.ts`) and rewinds conversation (`:branch`), but keeps them separate; combining them + restoring prompt into Zsh ZLE buffer gives instant edit-and-resend | **`v1.x` + `next`** (basic ZLE restore) / **`next`** (isolated snapshot ODB) | `src/git.ts` + `omp-zsh.plugin.zsh` | **P1** |
| **Rich Custom Command Templates** | Extend `.omp/commands/*.md` discovery with frontmatter (`agent`, `model`, `subagent: true`), `$1..$N`, and opt-in `` !`cmd` `` shell expansion | OpenCode (`commands/*.md`) | Stock `omp` slash templates are simple text prompts; adding agent/model overrides, positional args, and background `subagent: true` unlocks portable team workflows | **`next`** | `src/next/commands.ts` + `omp-zshd` | **P1** |
| **Line-Range `@path#start-end` & Prompt Stash** | ZLE `@file#20-45` syntax highlighting + expansion; `:stash-prompt` / `Alt-S` ZLE prompt stash stack | OpenCode (`@path#L1-L2`, `prompt.stash`) | Fast line-bounded file injection without wasting context on whole files; stash/pop half-written `:` prompts across shell turns | **`v1.x` + `next`** | `omp-zsh.plugin.zsh` + `src/runner.ts` | **P1** |
| **Extension Lifecycle Hook Pack** | Bundled opt-in `omp` extensions configured in `~/.omp-zsh/next.jsonc`: `todo-continuation`, `comment-checker`, `write-existing-file-guard`, `rules-injector` (glob `.omp/rules/*.md`), `compaction-todo-preserver`, `session-notification` | OmO (5-tier hooks) | Turns `omp`'s extension API into a modular discipline & safety layer that runs uniformly across inline `:`, `:goal`, and `:tui` | **`next`** | `extensions/next-hooks/` | **P1** |
| **Specialized Workflows (`:refactor`, `:de-slop`, `:init-deep`, `:research`)** | `:refactor <target> [--scope] [--strategy]`, `:deslop` (`:clean-slop`), `:init-deep [--max-depth=N]`, `:research <topic>` (`:ulw-research`) | OmO (`/refactor`, `/remove-ai-slops`, `init-deep`, `ulw-research`) | High-leverage repeatable workflows leveraging `omp`'s existing `lsp`, `ast_edit`, `web_search`, and subagent `task` tools with structured verification prompts & TDD/claim-graph discipline | **`next`** (or lightweight prompt-skill aliases on `v1.x`) | `src/next/workflows/` + bundled `SKILL.md` templates | **P1** |
| **Team Mode & `tmux`/`cmux` Live Panes** | `:team create\|status\|send\|stop` + opt-in `tmux` split panes tailing live daemon/subagent streams | OmO (`team_mode`, `tmux_visualization`) | Coordinates parallel specialist workers touching overlapping modules via file-locked shared task list + mailbox + per-member worktrees, observable live in `tmux`/`cmux` panes | **`next`** | `omp-zshd` + `src/next/team/` + `extensions/team-tools.ts` | **P2** |
| **Kibitzer Memory-Recall Sidecar** | Opt-in resident read-only sidecar watching `omp-zshd` event stream and nudging from `.omp/memory` / `AGENTS.md` / past session learnings | OmO (`Kibitzer`) | Surfaces forgotten repo invariants, past failure learnings (`.omp-zsh/notepads/`), and architectural constraints without polluting every turn's system prompt | **`next`** | `omp-zshd` sidecar worker + `src/next/kibitzer.ts` | **P2** |
| **Diff Review Scope & Per-File Reviewed Tracking** | In `:git ui` Phase 2/3: switch scope (**All / Committed / Uncommitted / Last turn / Base**) and toggle `m` to mark files reviewed | OpenCode (`diff.switch_source`, `diff.mark_reviewed`) | Makes reviewing multi-file agent turns in `fzf` + `omp git` systematic | **`v1.x` + `next`** | `src/git.ts` | **P2** |
| **OS Notifications on Idle / Approval / Completion** | Desktop/terminal bell + OSC 9 / OSC 777 / `notify-send` / `osascript` / WSL toast when background `:goal`, `:tan`, or `:approve` needs attention | OmO (`session-notification`, `background-notification`) | Essential once `omp-zshd` runs background turns so users aren't polling Starship | **`next`** | `omp-zshd` event emitter | **P1** |

### 4.2 Explicit Non-Goals (Do Not Port / Already Covered by `omp`)

| Feature in OpenCode / OmO | Reason Not to Port |
|---|---|
| **Hashline Edit Tool (`hashline_edit`)** | Already native to `omp` (stock `edit` uses hashlines). |
| **Built-in LSP & AST-Grep MCP Servers** | Already native to `omp` (`lsp` and `ast_edit` tool commands). |
| **Directory `AGENTS.md` Auto-Injector** | Already native to `omp` context loading; only glob-scoped `.omp/rules/*.md` (`rules-injector`) adds new value. |
| **Full-Screen TUI Tabs / Split Panes / Themes** | `omp` already ships its own TUI (`:tui`); `omp-zsh` is Zsh-first and delegates full-screen rendering to `:tui`, `omp git`, and `tmux` panes. |
| **Standalone Browser Engine (`omowright`)** | `omp` already provides `eval` `browser` namespace; keep browser workflows delegating to `omp` rather than shipping a second browser runtime. |
| **Code Mode JS Sandbox (`execute`)** | `omp` already provides the `eval` (`py`/`js`) tool with session tool access (`await tool.<name>`). |
| **Cross-Platform Messaging Bots (Discord/Telegram OpenClaw)** | Out of scope for a Zsh shell plugin; belong in a separate server project. |

---

## 5. `v2-next` System Architecture

`v2-next` stays strictly **additive on top of stock `omp`**—no fork of `omp` is required. All beyond-OMP capabilities compose from four clean layers:

```mermaid
flowchart TB
    subgraph Shell["Zsh Shell Layer (omp-zsh.plugin.zsh)"]
        ZLE["ZLE Widgets<br/>Tab / Alt-A / Alt-V / POSTDISPLAY Ghost Text"]
        Dispatch["Dispatcher + shared intent decision (M2.1)<br/>command · actor · destination · guard"]
        Starship["Starship Indicator (~1–2ms)<br/>model · effort · todo · goal · ⚠ approve · ⚡ tan"]
    end

    subgraph Daemon["Per-Shell Supervisor (omp-zshd — $XDG_RUNTIME_DIR/omp-zsh/shell-<pid>.sock)"]
        RPC["Resident omp --mode rpc lease<br/>submit · steer · queue · :goal --bg · :tui handoff"]
        Loops["Plugin loop controller<br/>:ralph · :ulw-execute · verify gates"]
        Router["Category & Fallback Router<br/>profiles · categories · 429/5xx failover"]
        Team["Background Workers & Team Coordinator<br/>:tan · :hub · :jobs · team_* mailbox · tmux panes"]
        Kibitzer["Kibitzer Sidecar (read-only memory nudges)"]
        Notify["Approval Park & OS Notifier (OSC 9/777)"]
    end

    subgraph Ext["Bundled OMP Extension Pack (extensions/)"]
        TermExt["Tier 1 Shell Context + Tier 2 terminal_scrollback"]
        HookExt["5-Tier Discipline Hooks<br/>todo-enforcer · comment-checker · write-guard · rules"]
        WorkflowTools["Orchestration Tools<br/>goal_* · boulder_* · team_*"]
    end

    subgraph State["Workspace & User State"]
        OmpState["Stock OMP State<br/>~/.omp/agent/ (sessions JSONL, config.yml)"]
        NextState[".omp-zsh/ (Repo) & ~/.omp-zsh/ (User)<br/>next.jsonc · plans/*.md · boulder.json · notepads/ · teams/"]
    end

    ZLE --> Dispatch
    Dispatch -->|"stateless v1.x cmds"| OmpState
    Dispatch -->|"stateful next cmds"| Daemon
    Daemon --> RPC
    RPC -->|"loads extensions"| Ext
    RPC <--> OmpState
    Loops -->|"separate RPC turns under session lease"| OmpState
    Loops <--> NextState
    Router <--> NextState
    Team <--> NextState
    Kibitzer -.->|"read-only nudge"| RPC
    Notify -.-> Starship
```

### Design Invariants for `v2-next`
1. **Zero Regression on Stateless Speed:** Plain shells without `OMP_ZSH_DAEMON=1` or active background workflows keep zero background processes and ~1–2 ms Starship prompt rendering.
2. **Clean `:tui` Lease Handoff:** `omp-zshd` must release the session RPC lock before launching interactive `:tui` and re-attach cleanly on exit so JSONL writes never race.
3. **Deterministic Guardrails Over Prose:** Enforcement (read-only plan mode, unread-file write guard, comment checker, step/iteration caps, verification gates) lives in code/hooks/tool allowlists rather than prompt prose alone.
4. **Evidence-Bound Completion:** Report a verified result only when the selected gate has passed and recorded evidence. Ralph's promise and independent gate are optional; Boulder defaults to verification. Native goal completion, a successful prompt, and a plan review are not verification receipts for the implementation.
5. **Explicit Opt-In & Kill Switch:** Heavy features (IntentGate auto-keywords, Team Mode, Kibitzer, comment-checker) default off or require explicit invocation, and `:stop` (`:stop-continuation`) halts every active loop, boulder continuation, and background worker in one command.

---

## 6. Phased Delivery Plan (`v2-next`)

### Phase `Next M0` — Branch Setup & Shared Foundations (`v1.x` + `v2-next`)
- Create long-lived `v2-next` branch from `master` (`v1.0.0`); add `omp-zsh update --version latest` and `--ref v2-next` channel support.
- Finish `v1.x` shared ergonomics on `master` (merged into `v2-next`): remaining `omp` slash commands (`/security`, `/setup`, `/omfg`, mode env toggles, auto-`$PAGER`), `:git ui` Phase 2/3, `@path#start-end`, ZLE prompt stash, unified `:undo` + composer restore, and `src/fzf.ts` consolidation.

### Phase `Next M1` — `omp-zshd` Supervisor & Extension Hook Runtime (`v2-next`)
- Ship `omp-zshd` per-shell Unix-socket supervisor with `zshexit` cleanup, `:tui` lease handoff, detached `:approve`/`:watch`, OS notifications, and `<50 ms` warm turns.
- Wire live `:steer`, `:queue`, `:pause`, `:hub`/`:subagents` (`Ctrl-T` steer, `Ctrl-X` cancel), `:jobs`, `:tan`, and 4-tab Operations Center.
- Ship modular `extensions/next-hooks/` (`todo-continuation`, `compaction-todo-preserver`, `write-existing-file-guard`, `comment-checker`, `rules-injector`) + Tier 2 `terminal_scrollback` tool and pipe fallback (`cmd 2>&1 | : fix`).

### Confirmed Design & Implementation (`Next M1` — Live Todo HUD & Mid-Turn Commandline)
Implemented on `v2-next` in isolated modules (`src/daemon/`, `src/hud/`, `src/tmux/`):

1. **Default execution mode in `tmux` (`OMP_ZSH_EXEC_MODE=hybrid`):**
   - `hybrid` *(default in `tmux`)*: main Zsh pane keeps linear conversation scrollback + docked non-focus-stealing `tmux` HUD/mini-composer pane + `Alt-B` instant detach to free Zsh prompt (`: <msg>` auto-steers, `:queue`/`:q <msg>` queues follow-up, `:watch`/`:w` re-attaches, `:abort`/`:stop` aborts) + `Alt-I` focuses the HUD pane.
   - `split`: dedicated `tmux` HUD+stream pane (`hud.ts --stream`) while main Zsh pane stays immediately free after submit.
   - `inline` *(automatic outside `tmux`)*: inline todo progress transitions + enriched spinner + `Alt-I` inline steer prompt (`+` queue, `;` btw) + `Alt-B` detach.
2. **Target branch:** `v2-next` (opt-in via `OMP_ZSH_DAEMON=1`, `OMP_ZSH_NEXT=1`, or `:daemon start` / `:hud open`; plain shells keep zero background processes).
3. **HUD auto-open & autoclose (`OMP_ZSH_TMUX_TODO=auto`, `OMP_ZSH_TMUX_TODO_AUTOCLOSE=done`):** Opens lazily when todos appear, subagents start, approvals park, or a turn exceeds `1500 ms` (`always` / `off` also supported); stays open while open todos, approvals, or unsent composer drafts exist (`done` | `idle` | `never`).

### Phase `Next M2` — Unified Orchestration Layer: Ultrawork, Ralph/Goal Loops & Boulder Plan → Execute (`v2-next` — *Implemented*)
- Shipped IntentGate (`:ulw`, opt-in `OMP_ZSH_INTENT_GATE=1`, `@path#start-end` expansion, `Alt-S` `:stash-prompt`) and single `:stop` (`:stop-continuation`) kill switch (`src/next/intent-gate.ts`, `src/next/orch-state.ts`).
- Upgraded `:goal` with `--bg`, `--loop` / `:ralph` (`--promise`, `--max`, `--verify-gate`, `--qa`, `--check`), independent verification gates (`code-reviewer` + `qa-executor` + `gate-reviewer`, `:verify`), and audit receipts under `.omp-zsh/ledger.jsonl` (`src/next/verify-gate.ts`, `src/next/orchestrator.ts`).
- Shipped `:ulw-plan` + `:plan show|edit|list|save|review|approve` (`src/next/plan-workflow.ts`), `:ulw-execute` / `:boulder` (`.omp-zsh/boulder.json` cross-session resume, `.omp-zsh/notepads/<slug>/` wisdom accumulation, `--worktree` / `--make-pr` / `--ship`), live `:tan` workers, `:jobs`, 4-tab `:ops` Operations Center (`src/next/ops-center.ts`), orchestration extension tools & opt-in guards (`src/next/orch-ext.ts`), and OSC 9/777 notifications (`src/next/notify.ts`).

### Phase `Next M2.1` — Shared workflow intent (`v2-next` — in progress)

Follow the [delivery order and acceptance criteria](workflow-intent.md#5-delivery-order-and-exit-criteria) before adding routing profiles:

1. **M2.1.1 — implemented:** shared workflow parsing, option completion and foreground/background routing, including the user-supplied `--` boundary.
2. **M2.1.2 — implemented:** actor and modifier resolution, native keyword review and [ZLE previews](next.md#intent-preview-and-guarded-enter). Dynamic gradient by default; single-color directional shimmer; matching static color. `off` leaves confirmation intact.
3. **M2.1.3 — implemented:** daemon-minted session/turn/workflow snapshot targets, atomic launch reservation, owner-preserving goal pause/resume, and workflow-scoped loop stop. See [live control behavior](workflow-intent.md#3-consolidation-decisions).
4. **M2.1.4 — implemented:** `gradient` is the dynamic omp-style wave; `shimmer` is a single-color directional beam and `static` holds its color. Input edits preserve sweep phase and let the current pass finish after idle. Runner, goal, daemon attach and HUD activity labels use an independent left-to-right status shimmer, disabled for no-color/reduced-motion modes and static states. First-Enter review keeps eligible action spans moving in their input direction while ambiguous words stay static. Per the selected ZLE-compatible presentation, the Enter review message stays plain text because `zle -M` escapes ANSI and ZLE has no italic style for that message. See [shimmer behavior](workflow-intent.md#4-shimmer-communicates-an-effect-not-a-match).

### Phase `Next M3` — Semantic Categories, Fallback Routing & Workflows (`v2-next` — implemented)
- Consume M2.1's resolved actor and task; profiles select only an eligible OMP model and optional thinking level. They never switch workflow, approval mode, or foreground/background destination.
- Load project `.omp-zsh/next.jsonc` first, then `~/.omp-zsh/next.jsonc`, with `profiles` and `categories` entries. `:profile` selects a profile or category in the current shell; explicit `--model`, `:model`, and agent model settings win.
- Automatic fallback rotates through configured models only for provider rate limits and transient `5xx`/gateway failures. It reuses OMP's resident RPC child and native `/retry` session semantics; auth, bad-request, model-not-found, context, and user-abort failures do not switch models.
- [Custom commands](next.md#m3-routing-and-custom-commands) support positional arguments, slices, implicit argument append, and opt-in shell snippets. `agent`, `model`, and `subagent: true` map to the existing actor, OMP model, and daemon `:tan` worker. `:refactor`, `:deslop`, `:init-deep` and `:research` are plugin prompt shortcuts.

### Phase `Next M4` — Team Mode, `tmux` Panes, Kibitzer & Predictive ZLE (`v2-next`)
- Ship opt-in Team Mode (`:team`, 12 `team_*` tools, shared mailbox & task board, per-member worktrees, optional `tmux`/`cmux` live panes) and `:hyperplan`.
- Ship Kibitzer read-only memory-recall sidecar backed by `.omp-zsh/notepads/` and session history.
- Ship `POSTDISPLAY` ghost-text word autocomplete (`predict_word`), next-prompt suggestion cache, and 2-tier intent detection over warm `omp-zshd`.

---

## 7. References

- OpenCode CLI & TUI: <https://opencode.ai/docs/cli>, <https://opencode.ai/docs/cli/tui>
- OpenCode Commands, Agents, Tools, Snapshots & Keybinds: <https://opencode.ai/docs/commands>, <https://opencode.ai/docs/agents>, <https://opencode.ai/docs/tools>, <https://opencode.ai/docs/snapshots>, <https://opencode.ai/docs/cli/keybinds>
- Oh My OpenAgent (`oh-my-opencode` → `oh-my-openagent`) Documentation: <https://ohmyopenagent.com/docs>
- Oh My OpenCode Orchestration Guide & Built-in Commands: <https://github.com/code-yeongyu/oh-my-opencode>
