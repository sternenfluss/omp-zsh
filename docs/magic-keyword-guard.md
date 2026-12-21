# Magic Keyword Guard for `omp-zsh` Next

**Status: implemented for interactive Zsh on `v2-next`.** The HUD and live working-row effects remain planned. Native behavior was reviewed against omp 19.8.4 and the [19.8.6 keyword contract](https://github.com/can1357/oh-my-pi/blob/v19.8.6/docs/magic-keywords.md).

This is the keyword-specific part of [Workflow intent and shimmer](workflow-intent.md). That design defines how agent profiles, OmO modifiers, plan and goal commands, and background work interact. The guard reviews words inside an eligible prompt; it never chooses the session, starts a loop or grants tools.

## Why a guard?

These two prompts look different to a person but match the same native trigger:

```text
: orchestrate the migration across three agents
: How does Kubernetes orchestrate containers?
```

OMP matches words, not intent. With the keyword enabled and `task` available, **both** prompts add a hidden orchestration instruction. Negation and quotation marks do not help: `: Don't orchestrate this` and `: Define "orchestrate"` also match. The notice requests a behavior; it does not guarantee that an agent will be launched.

**What works today:** use Markdown code to mention a word literally, e.g. `` : What does `orchestrate` mean? ``. To disable just that native trigger, run `omp config set magicKeywords.orchestrate false`. The guard should make these distinctions visible *before* a prompt leaves Zsh.

## Policies

| `OMP_ZSH_MAGIC_KEYWORDS` | What happens on Enter in an interactive prompt |
|---|---|
| `native` | Send ordinary prompts unchanged, without confirmation. Keep this path for upstream parity. |
| `smart` | Treat a leading run of keywords as intentional. Ask about any other distinct trigger before sending. Recommended for Next. |
| `explicit` | Require `:<keyword>` for an intentional trigger. If the command slot is occupied by an agent, workflow or another keyword, offer an explicit choice for each additional trigger. Otherwise require the alias, literal code or an edit. |

In `smart`, a leading run starts at the first non-whitespace character of the prompt body. Each word must be an exact lowercase keyword followed by whitespace or the end of the draft. This is a convenience rule, not a language classifier: `orchestrate?` is ambiguous, while `orchestrate is a verb` starts with a deliberate-looking token. Choose `explicit` if that tradeoff is unacceptable.

### Examples

Assume the relevant settings and tools are enabled. **Ask** pauses for a choice; **edit** means Enter alone cannot submit the ambiguous draft.

| Draft | `smart` | `explicit` |
|---|---|---|
| `:orchestrate split the migration` | Send | Send |
| `: orchestrate split the migration` | Send | Edit |
| `: ultrathink orchestrate the migration` | Send both | Edit |
| `: Please orchestrate this` | Ask | Edit |
| `: Do not orchestrate this` | Ask | Edit |
| `: Define "orchestrate"` | Ask | Edit |
| `:orchestrate explain chillax` | Ask about `chillax` | Edit `chillax` |
| `` : Define `orchestrate` `` | Send literally | Send literally |
| `: Orchestrate a migration` | No match | No match |
| `: Review pre-orchestrate, orchestrate.ts and orchestrate()` | No match | No match |

### Explicit aliases

The five aliases expand into ordinary prompts, not custom system instructions. For example, `:orchestrate review this` sends `orchestrate review this`. The original alias stays in shell history. An empty alias shows usage, not a model request. Tab completion includes effects and required tools without replacing user-defined agent shortcuts.

| Alias | Native effect | Required tools | Native setting under `magicKeywords` |
|---|---|---|---|
| `:orchestrate` | Request multi-agent delegation | `task` | `orchestrate` |
| `:ultrathink` | Request maximum automatic reasoning effort | None | `ultrathink` |
| `:chillax` | Request the lowest reasoning effort | None | `chillax` |
| `:workflowz` | Request a structured multi-agent workflow | `task` and `eval` | `workflow` |
| `:jevify` | Request bulk classification through `judge()` | `eval` | `jevify` |

An alias cannot override `magicKeywords.enabled`, an individual switch, or missing tools. If a prerequisite is known to be missing, explain it instead of promising activation. Most effects apply to one turn; `chillax` can lower a pinned thinking level until changed. On automatic thinking it takes precedence over `ultrathink`; do not combine it with a plugin effort bump.

If a project already defines an agent named `orchestrate`, `:orchestrate <task>` still invokes that agent. In `explicit` mode, `: orchestrate <task>` then offers a separate **Use keyword: orchestrate** action for that collision. The same choice is available for `:ulw orchestrate <task>` or `:queue orchestrate <task>` where the command slot already has a job. It authorizes only that word for that destination in the current draft; Enter alone cannot accept it. Do not nest command prefixes, change the agent registry, or grant blanket approval for the workflow.

## Editor behavior

- **Intentional:** shimmer on the keyword itself. An optional static gradient uses the same palette without animation.
- **Ambiguous:** amber underline and a short explanation of the possible effect. Do not rely on color alone.
- **Literal or disabled:** no activation cue. Preserve normal code, file-reference, and paste highlighting.

For example, on the first Enter in `smart` mode:

```text
: How does Kubernetes orchestrate containers?
  orchestrate may request multi-agent delegation.
  Enter: send as written · Alt-L: make literal · edit to cancel
```

The first Enter does not submit or write history. A second deliberate Enter sends the unchanged draft in `smart` mode only. `Alt-L` visibly wraps the ambiguous occurrences in Markdown backticks and returns to editing without sending. Any edit, history recall, or change of prompt resets confirmation. Do not consume type-ahead or a pasted newline as consent. In `explicit` mode, **Edit** in the examples means return to the draft with the alias, literal option and, when the command slot is occupied, per-word choice. Enter cannot bypass the guard.

Group repeated occurrences by keyword: one intentional occurrence already requests that effect for the turn. For different keywords, name every unresolved effect before sending. Never rewrite the draft silently, insert invisible characters, or change global omp configuration for a single turn.

**Alt-K** authorizes the displayed word when an explicit alias would collide. Type another character or recall a different history entry to invalidate confirmation. In scripts and noninteractive dispatch, no keypress is requested.

### Display settings

| Setting | Values | Scope |
|---|---|---|
| `OMP_ZSH_MAGIC_HIGHLIGHT` | `shimmer`, `gradient` (default), `static`, `off` | `shimmer` sweeps one palette color; `gradient` animates the omp-style color wave; `static` holds the shimmer color. Native motion is right to left; plugin actions are left to right. `off` does not disable confirmation. |
| `OMP_ZSH_STATUS_SHIMMER` | `shimmer`, `off` | Left-to-right single-color sweep on active working labels. `NO_COLOR`, `REDUCE_MOTION`, and `TERM=dumb` disable motion. |

Use ZLE `region_highlight`, never ANSI escapes in `BUFFER`. Animate only while an eligible word is visible in the focused editor. Fall back to static styling for reduced motion or limited color support; retain the text hint with `NO_COLOR`. Stop redraws on accept, cancel, or handoff. Preserve other highlighters, selection, cursor position, multiline editing, and queued shell input. No model call or process launch per keystroke.

Share motion settings and the one-moving-span limit with [workflow commands and live status](workflow-intent.md#4-shimmer-communicates-an-effect-not-a-match). An effect preview is not evidence that the model has actually delegated work. Ambiguous spans stay underlined and stationary; during Enter review, a separate explicit action span may keep moving.

## Matching and scope

1. **Find native candidates first.** Match exact lowercase prose words, including words next to quotes and sentence punctuation. Exclude identifiers, paths, immediate calls, inline and fenced code, and HTML/XML sections using the native boundaries. Capitalization is significant. Only then apply the selected intent policy.
2. **Guard the interactive draft, not every shell line.** ZLE checks `: <prompt>`, the five aliases and user-authored prompts or objectives in agent, one-shot, goal, loop, worker, steer and queue commands. A flag value such as `--check 'echo orchestrate'` is not a prompt. Ordinary shell commands, `:run`, `:!`, the separate HUD editor and noninteractive dispatch do not use this widget. Long drafts (over 1,600 characters) skip live decoration but still get the Enter check.
3. **Separate Next's IntentGate.** Omp owns native effort words. The plugin no longer pins `xhigh` for `ultrathink`; the optional plugin-specific `ulw` / `ultrawork` modifiers respect explicit effort selections.
4. **Keep omp authoritative.** The 19.8.4 RPC `prompt`, `steer`, and `follow_up` messages have no per-message keyword suppression flag. OMP scans expanded prompts, so templates or commands can introduce matches the editor cannot see. `explicit` is a draft guard, not a guarantee about downstream expansion. If keyword settings or tool availability are unknown, describe the effect as possible, not confirmed.

## Acceptance checks

- Exercise the examples above against the native matcher and inspect the resulting hidden notices, not just colors. Include a disabled keyword, missing `task`, and a globally disabled keyword setting.
- In a real Zsh PTY, verify that confirmation submits exactly once, literalization is visible and editable, and cancel or a changed draft cannot reuse a previous confirmation. Check pasted input, type-ahead, multiline text, and non-ASCII text before a keyword.
- Verify that disabling animation leaves the guard functional, disabling the guard preserves native prompts, and enabling IntentGate does not reintroduce a second effort change.

## Upstream references (omp 19.8.4)

[Keyword behavior and settings](https://github.com/can1357/oh-my-pi/blob/v19.8.4/docs/magic-keywords.md) · [Prose matcher](https://github.com/can1357/oh-my-pi/blob/v19.8.4/packages/coding-agent/src/session/magic-keywords.ts) · [Keyword effects and prerequisites](https://github.com/can1357/oh-my-pi/blob/v19.8.4/packages/coding-agent/src/modes/magic-keywords.ts) · [RPC command types](https://github.com/can1357/oh-my-pi/blob/v19.8.4/packages/coding-agent/src/modes/rpc/rpc-types.ts)
