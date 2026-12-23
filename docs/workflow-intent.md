# Workflow intent and shimmer in `omp-zsh` Next

**Design for `v2-next` · M2.1.1–3 implemented.** Baseline: Next M2 and omp 19.8.6. See the [Next plan](next-plan.md), [shipped commands](next.md), and [Magic Keyword Guard](magic-keyword-guard.md). The daemon validates session, turn and workflow snapshots at control time. ZLE and HUD attach targets to requests; invalid or stale targets are rejected instead of silently retargeted. Intent confirmation remains an interactive Zsh feature; HUD drafting, unattended replay and live working-row shimmer are still out of scope.

**Consolidate the decision before Enter, not the engines that run afterward.** A person choosing an agent, asking for more reasoning, and authorizing a background job is making three different decisions. Show the result of each decision without letting one imply another.

Examples below assume `smart` policy, an idle session, and the required tools. The guard deliberately does not decide what phrases such as “make a plan” or “keep working” ought to mean.

| Draft | What the user is choosing | What must not happen |
|---|---|---|
| `:scout map the parser` | A read-only specialist for one turn in the current session | Switch the sticky agent or spawn an independent worker |
| `: orchestrate the parser migration` | Ask omp to delegate, if `task` is available | Start an OmO loop, open a worktree, or claim a worker has started |
| `:ulw orchestrate the parser migration` | One Ultrawork turn plus a native delegation request | Inject two Ultrawork directives or keep running until a promise is met |
| `:plan deep migrate the parser` | Produce and review a saved plan | Start implementation because the review passed |
| `:goal --bg --budget 20k migrate the parser` | A session goal with a token budget, run by the daemon | Convert the token budget to an iteration cap |
| `:ralph --max 3 --verify-gate migrate the parser` | A bounded loop with an independent completion gate | Create a second, native goal |
| `:plan execute parser --bg` | Run a named workspace checklist in the background | Choose another plan or infer permission to publish |

## 1. What already exists

These are **current responsibilities**, not interchangeable implementations of the same feature.

| Owner | Existing entry points and state | Design boundary |
|---|---|---|
| [Agent registry](../src/agents.ts) and [Zsh dispatch](../omp-zsh.plugin.zsh) | `:agent`, `Alt-A`, `:agents`, bare agent names and `:<agent> <prompt>`. Profiles supply tools, instructions, model role, effort and overrides. | A sticky selection is a shell preference. A one-turn agent changes the actor, not the session. `primary` and `all` are callable; `subagent` is not a shell persona. |
| [Runner](../src/runner.ts) and shell | `: <prompt>`, `:1` (new saved session), `:0` (no session), `:new`, `:btw` (side thread). | Session isolation is separate from agent choice. `:1` and `:0` do not replace or steer the active session. |
| [OmO IntentGate](../src/next/intent-gate.ts) | `:ulw` / `:ultrawork`, optional prose triggers, effort hints, line-range expansion and the active plan's notepad context. | A directive changes how a turn is approached. It is not a scheduler, an approval, or a tool grant. |
| [Planning](../src/next/plan-workflow.ts) | Bare `:plan` selects the planning agent; `:plan <topic>` is one read-only turn. `:architect` normally asks before implementation. `:plan deep` / `:ulw-plan` runs draft, gap analysis and contract review. | Prometheus, Metis and Momus describe **stages**, not three additional sticky agents. Review, manual approval, and execution are different actions. |
| [Native goal](../src/goal.ts) | `:goal` / `:>` and `:goal --bg`; session-owned objective, budget and pause/resume/drop controls. | Foreground and daemon transports share goal semantics. A goal can continue without a new user prompt. |
| [Ralph and Boulder](../src/next/orchestrator.ts) | `:ralph` / `:loop` / `:goal --loop` repeats an objective. `:ulw-execute` / `:plan execute` / `:start-work` works through a saved checklist. Both can use `--bg`. | Ralph tests a promise and/or gate when requested. Boulder tracks a slug, remaining tasks, worktree and notepads; its gate defaults on. A saved record is not a live process. |
| [Verification](../src/next/verify-gate.ts) and [workspace state](../src/next/orch-state.ts) | `:verify`, explicit checks, code reviewer, optional QA and final gate; `.omp-zsh/ledger.jsonl`, `plans/`, `loops/`, `boulder.json`, `notepads/`. | `:review` is an agent turn, `:plan review` audits a plan, `:verify` records evidence. None substitutes for the others. |
| [Daemon](../src/daemon/server.ts), [HUD](../src/hud/hud.ts) and [Operations Center](../src/next/ops-center.ts) | Running turn, steer/queue, parked approvals, `:watch`, live `:hub` subagents, `:tan` workers and `:jobs` / `:ops`. | A `:tan` worker runs its own `--no-session` RPC process. A native subagent belongs to its parent. Watching and detaching only change who is viewing work. |

### Problems addressed by the design (M2 baseline)

- **Two matchers can change one turn.** The opt-in gate currently interprets `ultrathink` case-insensitively and can pin `xhigh`. Omp matches lowercase prose and chooses effort according to the model. Also, `:ulw` preprocesses its task before the common prompt path can process it again. Resolve native and plugin modifiers once, before adding file excerpts or notepads.
- **The effective command can differ from its label.** `:goal` checks flags to select Ralph; the foreground shell passes workflow arguments after an internal `--`, where Bun parsers treat them as positional text. The daemon parses options separately. The preview must not promise `--max`, `--check`, `--worktree` or `--verify-gate` unless the selected executor will receive them as options.
- **Busy is not an actor.** The daemon client can turn a submit into a steer with only text and images. A request such as `:ask` with a prompt must not silently lose its read-only tools and enter a writable run. Background loops also use separate RPC turns; they are not automatically steerable through the resident child.
- **A reused objective is still text.** Ralph repeats its objective, and Boulder includes plan text and findings on later turns. Omp can see these as user prompts. Detecting keywords just once in ZLE cannot make later occurrences safe or guarantee one native notice for the whole run.

## 2. One resolution contract

Use the existing command dispatcher, agent registry and IntentGate as inputs to **one typed decision per submission**. Do not add a general `:intent` command, another daemon, a persistent intent database or a model classifier. A decision is a short-lived description; execution still goes through the existing handlers.

| Part | Information resolved before dispatch |
|---|---|
| Source | Editor and draft revision; original spelling; canonical command, subcommand and options; character ranges for the command, flags, objective and mentions. Distinguish typed text, paste, generated context and replay. |
| Target | Shell and workspace, session or isolated destination, current lease and run identity, explicit worker ID or plan slug where applicable. Record whether the request starts, modifies, observes or stops work. |
| Actor | Sticky or one-turn primary, internal planning/reviewer stage, native subagent or independent worker. Resolve actual tools and model, including known restrictions, before evaluating a keyword. |
| Work | One operation: prompt, plan artifact action, native goal, Ralph, Boulder, verification, worker action, side question or control. Record foreground/background delivery separately from persistence and attachment. |
| Modifiers | Native candidates with source ranges and availability, plugin directive and effort hint, budget or iteration cap, checks and gate policy. Distinguish explicitly supplied values from defaults. |
| Decision | `send`, `confirm`, `edit`, `blocked` or `control`; plain-text effect summary, diagnostic and supported next actions. Only the selected executor may commit work. |

### Resolution order

1. **Parse the command, not the subject.** Separate `: <prompt>` from `:<command>`, preserve symbol aliases, and resolve subcommands before scanning text. Ordinary shell lines, `::` Git UI, `:!`, `:run`, local check commands and control arguments never enter the prose matcher. Keep `: /...` for upstream slash commands. Only parse known options in the command's own grammar; a user's `--` ends options. Preserve quoted arguments, multiline text, literal flag values and the raw history entry.
2. **Resolve aliases and actor.** Existing commands win. Resolve enabled names before profile aliases, using project → user → installed plugin → bundled/built-in precedence. Do not hijack a registered agent or command for a proposed magic alias. Reserve a disabled agent's name rather than converting it to a new action. When the command slot is occupied, use the guard's per-word choice in `explicit` mode; never change the agent binding.
3. **Resolve the owner and limits.** Use the active shell, session, workspace, agent allowlist and effective settings. A one-turn profile takes precedence over the sticky persona for that turn only. An explicit model/effort takes precedence over plugin hints. Keep the agent's selected model when adding an unpinned effort hint; never replace it with the shell default. Preserve approval, tier and tool restrictions. A keyword cannot enable `task`, `eval`, write access or a disabled agent.
4. **Evaluate the original prompt body once.** The [guard](magic-keyword-guard.md) owns the `native`, `smart` and `explicit` rules. Scan user-authored prompt spans, not slugs, check strings, promise text, IDs, agent names, injected excerpts or tool output. Inspect collapsed user pastes at submission without animating hidden text; report matches against the paste badge. An alias counts as its own explicit word. Preserve all other user text. Do not recursively parse a command inside a prompt.
5. **Preview, then revalidate.** A cached editor preview may be uncertain. At Enter, resolve again with current settings and target. If an edit, paste, profile, plan revision, run, session, lease or destination changed, discard old confirmation. Never silently switch from submit to steer, foreground to background or read-only to writable. Blocked or ambiguous drafts remain editable. No snapshots, history writes, workers or provider requests before acceptance.
6. **Dispatch once.** Use the same parsed options for foreground and daemon launches. Expand bounded `@path#start-end` excerpts and attach role instructions once. On retry, replay the accepted request, not command parsing, confirmations or side effects. Do not re-run the guard for generated continuations. Refresh the HUD and status from observed events, not from the preview.

The ZLE preview must remain local: use a compact projection of the same command and keyword metadata as completion/help, plus cached agent and session facts. No Bun invocation, disk scan, RPC probe or inference per keystroke. A missing capability is **unknown**, not permission. The submit path is authoritative; shared fixtures must keep Zsh, the Bun client and HUD in agreement.

## 3. Consolidation decisions

### Native words and OmO modifiers

| Trigger | Decision |
|---|---|
| `ultrathink` / `chillax` | Omp alone applies native effort and notices. Remove the plugin's duplicate `ultrathink` bump. If both occur, explain that `chillax` wins automatic effort; both notices may appear. Warn when a pinned level could stay lowered. Do not add a competing plugin effort hint. |
| `orchestrate` / `workflowz` / `jevify` | Delegate to omp (`task`, `task` + `eval`, `eval`, respectively). Multiple native requests can coexist. `workflowz` is not a shortcut for Boulder, `orchestrate` is not `:tan`, and classification does not imply `:verify`. |
| `:ulw` / `:ultrawork` | Keep the direct one-turn command. Apply the existing execution directive once, with eligible plan context and at most one `high` hint. Ralph and Boulder already supply that directive; do not inject a second copy or start a nested loop. |
| Prose `ulw` / `ultrawork`, `think hard`, `deep think`, `megathink` | Keep behind `OMP_ZSH_INTENT_GATE=1`, independent of native toggles. Preserve the existing plugin-only matcher in `native`; in `smart` allow a leading modifier and ask about other actionable mentions. In `explicit` require `:ulw` or an explicit effort selection. No plugin prose triggers in controls or generated text. |
| `plan:`, `ulw-plan`, `goal`, `ralph`, `verify`, profile names, `--bg`, `ship` in prose | Never start, switch, approve, publish, run a check or resume anything. No generic `plan` trigger. Match whole plugin tokens so `ulw-plan` cannot accidentally activate `ulw`. Offer an inert completion suggestion at most. |

Keep code and quotation rules separate: native quotes **can** match, whereas IntentGate masks quoted strings. Missing tools disable the corresponding effect, not the ordinary text. For `:ask orchestrate the review`, explain that the read-only profile lacks `task`; do not offer an animated delegation cue. For `:ulw` under a sticky read-only profile, keep the draft and ask for an explicit actor change rather than injecting execution instructions into a restricted role.

**Boundaries of the guard:** omp [matches expanded prompts](https://github.com/can1357/oh-my-pi/blob/v19.8.6/docs/magic-keywords.md). For reusable objectives, plan text or worker results that the plugin will resubmit as user prompts, show a one-time warning about possible repeated notices, with a literal-edit option before launch. In `explicit`, block unapproved visible triggers in reused material and offer to open the source for editing. If new unattended input would require confirmation, pause at the next safe boundary and surface the reason; never wait for a key in a detached process. Do not silently backtick an artifact or promise suppression inside native templates or internal continuations.

### What the editor should tell the user

| Same words, different destination | Preview and submission rule |
|---|---|
| `: orchestrate audit the API` while idle | `Current session · request delegation`. Do not display a worker count until the daemon observes workers. |
| `:queue orchestrate audit the API` | `Follow-up · delegation requested for next turn`. Use the prompt body after `:queue`, not the entire line, for leading-word detection. |
| `:ask audit the API` while a writable turn runs | `Cannot apply read-only tools to a steer`. Preserve the draft. A raw `:steer` is a different action, not an automatic fallback. |
| `:goal --loop --max 3 --bg audit the API` | `Background · Ralph · max 3 · gate off` when no gate was requested or configured. Not a native goal; do not offer goal pause/resume. |
| `:plan execute parser --ship` | `Boulder · parser · publish requested`. Keep a static warning and require an explicit decision. A keyword confirmation cannot authorize shipping. |

### Plans, goals and persistence

- **One grammar, different stop conditions.** `:>` means `:goal`; adding `--bg` changes where it runs, not who decides completion. Normalize `:loop` and `:goal --loop` to Ralph. Keep existing loop selectors such as `--promise`, `--max`, `--verify-gate`, `--qa` and `--check` on `:goal`, but show **Ralph** before submission. Reject mixed native budgets and loop limits instead of dropping either. Resolve checks and QA to an enabled gate; reject a simultaneous opt-out. Ralph defaults to five iterations, not five mandatory turns. A clean turn without a promise or gate can finish it immediately.
- **One planning vocabulary.** `:plan <topic>` proposes; `:plan save` persists; `:plan deep` / `:uplan` runs draft → optional gap review → contract review; `:plan review` records a successful contract check as `reviewed`. `:plan approve` marks that revision `approved`, `:approve` answers a parked tool request, and `:ok` is a conversational follow-up. `:plan native` delegates to resident OMP, where **Approve and execute** starts implementation directly. None means `:plan execute`. Preserve `:architect`'s normal implementation question and its explicit `--yolo` / `--prewalk` paths.
- **One checklist executor.** Normalize `:plan execute`, `:uexec`, `:start-work` and `:ulw-execute` to Boulder. `:boulder resume` rereads the saved checklist and remaining work. Preview the actual slug, worktree, verification choice and any explicit PR/shipping flags. Use an explicit slug or the active Boulder pointer; never borrow the artifact browser's latest-plan fallback for execution. An unreviewed checklist requires `:plan approve` or a successful review before execution. A decision applies only to the selected revision. Require confirmation for a disabled gate or publishing operation. Never mark a checkbox verified using an unrelated review or a no-gate result.
- **No extra controllers.** `:autoresearch` forwards to native `/autoresearch`; it is not a second plugin loop. `:vibe` remains a TUI handoff. Team Mode, Hyperplan, profile routing and future workflow skills remain roadmap items, not aliases or keywords. A transport retry is not a Ralph iteration, a reviewer stage or a fresh goal.

### Live work and control scope

Every daemon control that mutates a session owner sends a snapshot of `sessionId`, `sessionFile`, `activePromptId`, and the orchestration ID it observed. The server compares that target **inside the mutation handler** before starting a turn or forwarding steer, queue, pause, abort, lease, handoff, worker-result injection, or stop. `sync_session` and the session-acquire side of a TUI handoff use the daemon's pre-transition snapshot, while their explicit new session metadata is applied only after that snapshot is still current. A mismatch returns `stale_target`; the caller keeps its draft or reports that the view must be refreshed.

Turn starts set a pending owner before awaiting RPC child startup, so concurrent tabs cannot both pass an idle snapshot. Session synchronization and TUI lease changes reject while a run or persistent workflow owns the session. Workflow creation cannot race a busy resident turn, and one workflow cannot replace a paused goal. A paused goal retains its owner after the currently running turn settles; only a current-session goal resume or drop can release it.

`submit`, `steer`, `follow_up`, `abort`, and queue mutation target the resident turn/session. `:goal` controls target the session goal. Scoped `:jobs kill <loop-id|plan-slug>` / Operations Center stop names the selected workflow; it does not kill every job in that workspace. Broad `:stop` / `:jobs kill all` deliberately target the whole daemon/workspace, but remain guarded by the same current snapshot. Worker IDs remain the authority for independent `:tan` controls; injecting their result into the main session additionally targets the main session snapshot.

| Situation | Resolution and recovery |
|---|---|
| Idle or running resident turn | Idle plain `:` submits; while a compatible turn is running it previews **steer**, not a new turn. `:steer` / `:queue` and HUD steer / `+` target the live session. An actor change, tool restriction or launch-only directive cannot be applied by steering: keep the draft and offer to wait or use a separate session. Never silently strip those flags. |
| One-shot or side input | `:1`, `:0`, `:btw` / `:;` and HUD `;` keep their distinct destinations. Show side questions as such; do not promise main-turn keyword effects. A new isolated session is not a sandbox for filesystem writes. |
| Native goal | `:goal --bg status`, `pause`, `resume`, `drop` address that session. Pause prevents further turns, not necessarily the in-flight result. Goal command acknowledgement is not completion. Track native goal state separately from transport idleness: autonomous turns can settle without a prompt result. |
| Ralph or Boulder | Allow only one same-session execution owner. Check both the resident turn and the active orchestration, not just a `running` label. Do not route plain text into a separate loop RPC child. Offer `:ops` / `:boulder status` or an isolated turn. A restarted shell can inspect records and explicitly resume a plan; do not resurrect a Ralph loop from a stale file. |
| Subagents and side workers | `:hub` controls a native subagent by ID; historical entries are read-only. `:tan` runs independently; `:tan inject <id>` deliberately introduces output into the main session. Revalidate the ID and whether injection becomes a prompt or follow-up. `:jobs` and `:ops` list work; browsing never launches it. |
| Detach, approval, stop | `Alt-B` detaches; `:watch` attaches to the resident stream, not every job. `:abort` targets the observed resident turn. `:stop` and `:jobs kill all` are explicit broad daemon/workspace stop operations. `:jobs kill <loop-id|plan-slug>` and Operations Center stop target one loop or plan. Never delay emergency stop or approval handling for keyword confirmation; never steal a TUI-held session lease. |

Persist **work**, not draft decisions. Use the session's native goal state, daemon snapshot, existing loop records, Boulder pointer, notepads and ledger. Key confirmations to the current editor only; clear them on recall, cancel, session switch or detach. A workspace stop flag is not a live turn ID. A stale record gets a static “last known” label, never an activity animation.

The submitter includes the expected target (session, run or workflow ID and operation). The daemon checks it inside each mutation handler, not only in a preceding snapshot. A stale target is rejected before a prompt, queue change, abort, workflow launch, lease change, handoff, injection or stop can affect another owner. A resident work start is reserved before asynchronous child setup, preventing two idle snapshots from both launching. If a resident child must release the session for a loop, acknowledge release before opening another writer. Reject mixed `--budget` / `--max` or an explicitly requested check with `--no-verify` before claiming the lease.

## 4. Shimmer communicates an effect, not a match

In a draft, movement means **a deliberate, available action if submitted**. During execution, movement means **observed work in progress**. Prefer one short span per surface. Keep text labels usable without color. These are candidates for the existing two guard display settings, not new feature switches.

| Priority | Candidate | Moving span and text alternative | Static instead when… |
|---|---|---|---|
| P1 | Five native words and their proposed aliases | Native-style gradient on the confirmed word; describe the effect, e.g. `delegate` or `lower effort`. | Ambiguous, disabled, unavailable, unknown, in code, or already sent. |
| P1 | `:ulw`, `:ultrawork`, eligible leading `ulw` | Short cool sweep on the modifier; `rigorous turn`. | Mention only, restricted actor, or directive already supplied by the executor. |
| P1 | `:goal <objective>`, `:>`, `:ralph`, `:plan execute` and equivalents | One sweep on the canonical action as typed; if `--bg` is present prefer that flag. Always show the engine and bound, e.g. `background · goal · 20k` or `Ralph · max 3 · gate`. | Missing objective/target, unsafe combination, or a status/pause/drop request. |
| P1 | Active work label in runner, goal, attach or HUD | One single-color, left-to-right beam on the active label, only from reported live state. Reuse each surface's spinner/redraw timer. | Waiting for approval, retry countdown, stale state, paused, failed, done or detached. |
| P2 | `:plan deep`, `:plan review`, `:verify`, `:tan <task>` | Brief sweep when the full operation resolves; label `review plan`, `verify changes` or `side worker`. | Inspecting a saved plan, worker or ledger, or controls without a launch. |
| P2 | Resolved agent and live delivery changes | One pulse on `:scout`, `:agent plan`, `:steer` or `:queue`; label `one turn`, `sticky`, `steer now` or `after turn`. | Unknown/disabled profile, incomplete name or unchanged selection. Preserve existing agent and HUD subagent styling. |

**Precedence:** blocked input stops animation and shows the reason. During ordinary preview, ambiguous input stays stationary. During Enter review, a separately actionable command may keep its own directional sweep; the ambiguous word remains underlined and static. Choose background/loop launch → explicit actor or command → first eligible modifier and keep other matches static. Example: `:ulw orchestrate fix the parser` moves `ulw` and marks `orchestrate` statically; `:goal --bg status` moves nothing. Do not animate approvals, `--ship`, `--no-verify`, errors, budgets, literal text or destructive controls. Use a persistent plain warning for elevated consequences.

**Eligibility depends on delivery.** A keyword in a goal objective, a plan, a side question or a queued message is not proof that omp will scan it as a direct prompt. Until the corresponding route is verified against the supported binary, show a static “possible keyword” hint, not a native-effect shimmer. The independent command cue (for example, `--bg`) may still be valid.

Use `OMP_ZSH_MAGIC_HIGHLIGHT` for draft decoration. `gradient` (default) animates the omp-style color wave; `shimmer` sweeps one palette color; `static` holds the shimmer color; `off` disables decoration without changing Enter behavior. Native spans move **right to left**, plugin actions **left to right**. Keystrokes preserve the current phase, and the current pass finishes shortly after input stops. Amber warning spans never move. The one-color `OMP_ZSH_STATUS_SHIMMER` sweeps active working labels left to right; retry, approval, stale, paused, failed and completed labels stay static. `NO_COLOR`, `REDUCE_MOTION` and `TERM=dumb` disable motion. Keep Starship static; reuse each existing spinner/HUD redraw and preserve cursor, selection, history and prompt geometry.

## 5. Delivery order and exit criteria

| Step | Deliverable | Must pass before the next step |
|---|---|---|
| 1. Normalize commands | One command/alias and option specification for shell dispatch, ZLE completion, foreground and daemon parsers. Keep the current executors. | Compare actual arguments and effects for `:plan deep --fast`, `:ralph --max 3 --promise DONE`, `:goal --loop`, `:verify --check 'bun test'` and `:plan execute parser --worktree --bg`. Test both placements, `--`, quotes, malformed flags and incompatible budgets. No command execution during preview. |
| 2. Resolve actor and modifiers | One profile resolution and one IntentGate pass; integrate the [guard's acceptance checks](magic-keyword-guard.md#acceptance-checks). Start with static hints. | Match native notices on the target omp binary. Test collisions, missing tools, explicit effort, `ulw-plan` vs `ulw`, mixed native and plugin modifiers, masked pastes, quoted mentions, and no double expansion. No tool or approval escalation. |
| 3. Bind live controls | Apply the same decision to foreground, daemon, HUD and isolated turns. Keep real owners and their stop semantics. | Exercise busy/idle races, session changes after confirmation, retry, queue promotion, goal pause/resume, simultaneous worker IDs, TUI lease, parked approvals, detached completion and restart from a partially verified plan. No silent retargeting or orphaned loop. |
| 4. Add motion | Ship P1 candidates first, then P2 only after usability checks. Update help, settings and shipped guides with the actual coverage. | In controlling PTYs verify Zsh, vi mode, external highlighters, multibyte/multiline input, paste/type-ahead, resize, tmux HUD, no-color and motion-off. Capture successive frames and verify identical submitted text, history and command counts with motion on/off. No idle redraw or process on ordinary shell input. |

Use the existing `agents`, `aliases`, `orchestration`, `goal`, `daemon-hud` and `scrollback` test suites for these cases. Keep compilation of user intent separate from later M3 model routing and M4 predictive suggestions: a prediction can offer text but cannot authorize a launch.
