# omp-zsh: Inline `:` commands and session-aware prompt integration for Oh My Pi (omp)

typeset -g _OMP_ZSH_DIR="${0:A:h}"
if [[ -d "${_OMP_ZSH_DIR}/bin" ]] && (( ${path[(Ie)${_OMP_ZSH_DIR}/bin]} == 0 )); then
  path+=("${_OMP_ZSH_DIR}/bin")
fi

# Shell-scoped session state (starts clean in every new shell so the first `:`
# prompt creates a fresh session instead of hijacking an old one).
if [[ "${OMP_ZSH_OWNER_PID:-}" != "$$" ]]; then
  export OMP_ZSH_OWNER_PID="$$"
  export OMP_ZSH_SESSION_ID=""
  export OMP_ZSH_SESSION_FILE=""
  export OMP_ZSH_MODEL=""
  export OMP_ZSH_MODEL_OVERRIDE=""
  export OMP_ZSH_BTW_ID=""
  export OMP_ZSH_SERVICE_TIER=""
  typeset -ga OMP_ZSH_EXTRA_DIRS=()
  typeset -g OMP_ZSH_LAST_TURN_ROOT=""
  typeset -g OMP_ZSH_LAST_TURN_TREE=""
  typeset -g OMP_ZSH_LAST_TURN_HEAD=""
  typeset -g OMP_ZSH_LAST_COMMIT_SHA=""
  typeset -g OMP_ZSH_UNDO_REDO_ROOT=""
  typeset -g OMP_ZSH_UNDO_REDO_TREE=""
  typeset -g OMP_ZSH_PLAN_RETURN_MODEL=""
  export OMP_ZSH_AGENT=""
  export OMP_ZSH_AGENT_BADGE=""
  typeset -g OMP_ZSH_PREV_AGENT=""
  typeset -g OMP_ZSH_PREV_SESSION_ID=""
  typeset -g OMP_ZSH_PREV_SESSION_FILE=""
  typeset -ga _OMP_ZSH_AGENT_NAMES=()
  typeset -ga _OMP_ZSH_PENDING_PASTE_FILES=()
  typeset -gA _OMP_ZSH_PASTE_STORE=()
  typeset -gi _OMP_ZSH_PASTE_SEQ=0
fi
if (( ! ${+OMP_ZSH_EXTRA_DIRS} )); then
  typeset -ga OMP_ZSH_EXTRA_DIRS=()
fi
if (( ! ${+_OMP_ZSH_AGENT_NAMES} )); then
  typeset -ga _OMP_ZSH_AGENT_NAMES=()
fi
if (( ! ${+_OMP_ZSH_PENDING_PASTE_FILES} )); then
  typeset -ga _OMP_ZSH_PENDING_PASTE_FILES=()
fi
if (( ! ${+_OMP_ZSH_PASTE_STORE} )); then
  typeset -gA _OMP_ZSH_PASTE_STORE=()
  typeset -gi _OMP_ZSH_PASTE_SEQ=0
fi
# Shell-local terminal command context ring buffer (Tier 1: metadata only).
# Kept non-exported so each shell maintains its own isolated history & watermarks.
zmodload -F zsh/datetime p:EPOCHSECONDS 2>/dev/null || true
if (( ! ${+_OMP_ZSH_TERM_SEQ} )); then
  typeset -g _OMP_ZSH_TERM_SEQ=0
  typeset -ga _OMP_ZSH_TERM_SEQS=()
  typeset -ga _OMP_ZSH_TERM_COMMANDS=()
  typeset -ga _OMP_ZSH_TERM_EXIT_CODES=()
  typeset -ga _OMP_ZSH_TERM_CWDS=()
  typeset -ga _OMP_ZSH_TERM_ROOTS=()
  typeset -ga _OMP_ZSH_TERM_TIMESTAMPS=()
  typeset -gA _OMP_ZSH_TERM_SENT_SEQ=()
  typeset -g _OMP_ZSH_TERM_PENDING_CMD=""
  typeset -g _OMP_ZSH_TERM_PENDING_CWD=""
  typeset -g _OMP_ZSH_TERM_PENDING_ROOT=""
  typeset -g _OMP_ZSH_TERM_PENDING_TS=""
fi

_omp_zsh_dim() {
  print -r -- $'\e[2;38;5;245m'"$1"$'\e[0m'
}

_omp_zsh_err() {
  print -u2 -r -- $'\e[31m'"$1"$'\e[0m'
}

_omp_zsh_remember_prev_session() {
  local prev_id="$1" prev_file="$2" next_id="$3"
  if [[ -n "$prev_id" && "$prev_id" != "$next_id" ]]; then
    OMP_ZSH_PREV_SESSION_ID="$prev_id"
    OMP_ZSH_PREV_SESSION_FILE="$prev_file"
  fi
}

_omp_zsh_reset_session() {
  local quiet=0
  [[ "$1" == "--quiet" ]] && quiet=1
  _omp_zsh_remember_prev_session "$OMP_ZSH_SESSION_ID" "$OMP_ZSH_SESSION_FILE" ""
  export OMP_ZSH_SESSION_ID=""
  export OMP_ZSH_SESSION_FILE=""
  export OMP_ZSH_MODEL=""
  export OMP_ZSH_BTW_ID=""
  OMP_ZSH_PLAN_RETURN_MODEL=""
  _omp_zsh_daemon_sync_session_if_running
  (( ! quiet )) && _omp_zsh_dim "Cleared shell session. Next ':' prompt starts a new omp session."
}

_omp_zsh_daemon_dir() {
  if [[ -n "${OMP_ZSH_DAEMON_DIR:-}" ]]; then
    print -r -- "$OMP_ZSH_DAEMON_DIR"
  elif [[ -n "${XDG_RUNTIME_DIR:-}" ]]; then
    print -r -- "${XDG_RUNTIME_DIR}/omp-zsh"
  else
    print -r -- "${TMPDIR:-/tmp}/omp-zsh-${UID}"
  fi
}

_omp_zsh_daemon_socket_path() {
  print -r -- "$(_omp_zsh_daemon_dir)/shell-$$.sock"
}

_omp_zsh_daemon_status_path() {
  print -r -- "$(_omp_zsh_daemon_dir)/shell-$$.status"
}

_omp_zsh_daemon_is_running() {
  local sock="$(_omp_zsh_daemon_socket_path)"
  [[ -S "$sock" ]] || return 1
  local st_file="$(_omp_zsh_daemon_status_path)"
  if [[ -f "$st_file" ]]; then
    local line dpid=""
    while IFS= read -r line; do
      case "$line" in
        daemon_pid=*) dpid="${line#daemon_pid=}"; break ;;
      esac
    done < "$st_file"
    if [[ -n "$dpid" ]]; then
      kill -0 "$dpid" 2>/dev/null && return 0
      return 1
    fi
  fi
  return 0
}

_omp_zsh_daemon_is_turn_running() {
  local st_file="$(_omp_zsh_daemon_status_path)"
  [[ -f "$st_file" ]] || return 1
  local line dpid="" st=""
  while IFS= read -r line; do
    case "$line" in
      daemon_pid=*) dpid="${line#daemon_pid=}" ;;
      status=*) st="${line#status=}" ;;
    esac
  done < "$st_file"
  [[ "$st" == "running" && -n "$dpid" ]] && kill -0 "$dpid" 2>/dev/null
}

_omp_zsh_daemon_enabled() {
  [[ "${OMP_ZSH_DAEMON:-}" == "0" ]] && return 1
  [[ "${OMP_ZSH_DAEMON:-}" == "1" || "${OMP_ZSH_NEXT:-}" == "1" ]] && return 0
  _omp_zsh_daemon_is_running
}

_omp_zsh_daemon_sync_session_if_running() {
  _omp_zsh_daemon_is_running || return 0
  bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" sync-session \
    --shell-pid "$$" \
    --session "${OMP_ZSH_SESSION_ID:-}" \
    --session-file "${OMP_ZSH_SESSION_FILE:-}" \
    --model "${OMP_ZSH_MODEL_OVERRIDE:-${OMP_ZSH_MODEL:-}}" \
    --cwd "$PWD" >/dev/null 2>&1 || true
}

_omp_zsh_daemon_with_lease_released() {
  local had_daemon=0 rc=0
  if _omp_zsh_daemon_is_running; then
    had_daemon=1
    if ! bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" release-lease --shell-pid "$$"; then
      return 1
    fi
  fi
  {
    "$@"
    rc=$?
  } always {
    if (( had_daemon )); then
      bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" acquire-lease \
        --shell-pid "$$" \
        --session "${OMP_ZSH_SESSION_ID:-}" \
        --session-file "${OMP_ZSH_SESSION_FILE:-}" \
        --model "${OMP_ZSH_MODEL_OVERRIDE:-${OMP_ZSH_MODEL:-}}" \
        --cwd "$PWD" >/dev/null 2>&1 || true
    fi
  }
  return $rc
}

_omp_zsh_daemon_zshexit() {
  _omp_zsh_daemon_is_running || return 0
  bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" stop --shell-pid "$$" --quiet >/dev/null 2>&1 || true
}

_omp_zsh_print_help() {
  print -r -- $'\e[1;36momp-zsh inline commands\e[0m'
  local -a entries=(
    ": <prompt>"                      "Send prompt inline (requires a space after ':'; continues in this shell)"
    ":1 <prompt>"                     "Oneshot in a new saved session without switching (':c' to resume; aliases: :once, :oneshot)"
    ":0 <prompt>"                     "Ephemeral oneshot with --no-session (nothing saved to disk; aliases: :tmp, :temp, :ephemeral)"
    ":ask [prompt]"                   "Read-only Q&A mode (bare :ask switches sticky agent; alias: :sage)"
    ":plan [-m M] [prompt]"           "Read-only planning turn (bare :plan switches sticky agent; restores model on :ok; alias: :p)"
    ":architect [opts] <p>"           "2-step plan -> [y/e/N] -> implement (--yolo, --prewalk, --into M; alias: :arch)"
    ":suggest <desc>"                 "Generate a runnable Zsh command into your buffer (alias: :?[desc])"
    ":edit [draft]"                   "Compose a multiline prompt in \$VISUAL/\$EDITOR (alias: :ed)"
    ":retry"                          "Retry the last turn in the active session (alias: :r)"
    ":ok [extra]"                     "Send a quick go-ahead prompt"
    ":init [args]"                    "Generate AGENTS.md for the current codebase (/init)"
    ":green [args]"                   "Iterate on CI failures until the branch is green (/green)"
    ":autoresearch [args]"            "Autonomous optimization loop (/autoresearch [goal|off|clear]; alias: :ar)"
    ":skill:<name> [args]"            "Run a skill command (/skill:<name>; or :skill <name> [args])"
    ":test [cmd]"                     "Run tests locally; send failures to omp"
    ":lint [cmd]"                     "Run lint locally; send failures to omp"
    ":run [-y] <cmd>"                 "Run in the active session without a model turn (alias: :!<cmd>)"
    ":paste [prompt]"                 "Send clipboard image or text with an optional prompt"
    ":model"                          "Interactive model picker (fzf: Enter select, Ctrl-T +effort, Ctrl-A all; aliases: :m, :switch)"
    ":model <spec|query>"             "Switch model (provider/model[:effort], :effort shorthand, or search; aliases: :m, :switch)"
    ":model list [query]"             "List configured models (add --all for full catalog; alias: :models)"
    ":model reset"                    "Clear shell model override"
    ":config-model [-p] [m]"          "Persist default model globally or per-project (--project; alias: :cm)"
    ":modelpreset [cmd]"              "Interactive fzf model presets (list|save|switch|delete; aliases: :preset, :mp)"
    ":effort [lvl|reset]"             "Show or set thinking effort (off|minimal|low|medium|high|xhigh|max|auto|pick; alias: :ef)"
    ":fast [on|ultra|off]"            "Toggle fast/priority service tier (shown in prompt & :info)"
    ":slow [on|off|status]"           "Toggle slow/flex service tier (shown in prompt & :info)"
    ":settings [tab|query]"           "Browse native omp settings by tab and shell-only omp-zsh preferences (alias: :se)"
    ":config [list|get|set|reset]"    "Inspect or change configuration (native writes are global; alias: :cf)"
    ":config-edit"                    "Open global omp config in \$VISUAL/\$EDITOR (alias: :ce)"
    ":sessions [query|-]"             "Interactive session picker or '-' previous session (aliases: :session, :s)"
    ":sessions list [q]"              "List recent sessions (add --cwd for current directory)"
    ":resume [id|query|-]"            "Attach to session by ID prefix, search, '-' previous, or picker (alias: :rs)"
    ":continue [--any|-]"             "Attach to most recent session in cwd or '-' previous (alias: :c)"
    ":pin / :unpin [id|q]"            "Pin or unpin active (or matching) session at top of session lists"
    ":delete [-f] [id|q]"             "Delete active (or named/picked) session and its artifacts (aliases: :del, :rm)"
    ":new [prompt]"                   "Clear current shell session (and optionally send prompt immediately; alias: :n)"
    ":clear [-f]"                     "Clear live model context in-place (append reset_boundary, keep session)"
    ":compact [mode] [msg]"           "Compact session context (optional mode: soft|remote|snapcompact|handoff; alias: :co)"
    ":handoff [focus]"                "Generate a handoff summary for the current session (alias: :ho)"
    ":shake [mode]"                   "Prune heavy history (elide|images|thinking)"
    ":rename [title]"                 "Rename current session (omit title to auto-generate; alias: :rn)"
    ":fork"                           "Fork current session into a new session and switch to it (alias: :clone)"
    ":tree [-a|-e|-c|--log] [id]"     "Interactive git-graph family tree (-a raw, -e expanded, -c current, --log; alias: :tr)"
    ":log [-a|-r|list] [query]"       "Searchable chronological log of the current conversation (Ctrl-T: :tree)"
    ":branch [-i] [id|#N]"            "Rewind to a previous message in a new session (Ctrl-I in-place; aliases: :rewind, :rw)"
    ":redo [N] [-n]"                  "Go back N turns (default 1) in the same session without forking"
    ":btw [q|+ q|list|@id]"           "Side question, follow-up ('+'), or interactive topic picker (alias: :;[q])"
    ":goal [--budget N] <obj>"        "Foreground autonomous goal loop (status|resume|pause|drop; alias: :>[obj])"
    ":todo [subcmd]"                  "Interactive fzf task board (Enter start/done, Ctrl-D/X/R/N/E) or subcmd (alias: :td)"
    ":local [name]"                   "Browse session local:// artifacts via fzf and open in \$EDITOR"
    ":browse [url|query]"             "Open last or fzf-picked URL from session in browser (aliases: :url, :open)"
    ":copy [kind]"                    "Copy reply, code, cmd, link, local artifact, transcript, or all to clipboard (alias: :y)"
    ":export [--themes] [p]"          "Export active session to HTML"
    ":share [--gist]"                 "Share active session via encrypted link"
    ":dump [all|anon]"                "Print Markdown transcript (all includes pre-/clear) or anonymize"
    ":context"                        "Show context window token usage breakdown for active session"
    ":dirs / :add-dir / :remove-dir"  "Manage extra workspace directories via fzf (aliases: :ad, :rd)"
    ":move [path]"                    "Move active session to another directory (fzf picker if omitted; alias: :mv)"
    ":fresh"                          "Reset provider stream state for active session"
    ":trace"                          "Show session trace dashboard URL"
    ":tools [query]"                  "Interactive fzf tool browser with descriptions & schemas (session or default)"
    ":mcp [subcmd]"                   "Manage MCP servers via RPC (list|add|remove|test|enable|disable|reload)"
    ":ssh [subcmd]"                   "Interactive fzf SSH host browser or omp ssh subcommand"
    ":plugins [subcmd]"               "Interactive fzf plugin browser (:marketplace/:mk, :reload-plugins/:rp; aliases: :plugin, :pl)"
    ":skills [subcmd]"                "Interactive fzf skills browser (Enter runs /skill:<name>, Ctrl-F search; aliases: :skill, :sk)"
    ":agent [name|-|reset]"           "Switch active primary agent (fzf picker, Alt-A cycle, or :<agent> <prompt>; alias: :a)"
    ":agents [ui|unpack]"             "Interactive fzf agents hub (overrides, edit, unpack) or omp agents CLI (alias: :ag)"
    ":hub / :subagents"               "Browse persisted subagent transcripts via fzf (history mode)"
    ":cleanse [args]"                 "Detect & fix diagnostics with parallel subagents (omp cleanse)"
    ":ps [args]"                      "Interactive fzf monitor for omp ps daemon services (or subcommand)"
    ":jobs / :tan / :vibe"            "Show status/guidance for persistent-process omp commands"
    ":memory [subcmd]"                "Long-term memory diagnostics/maintenance (view|stats|diagnose|clear|sync; alias: :mm)"
    ":forget-approvals"               "Clear remembered tool approvals (alias: :fa)"
    ":changelog [args]"               "Show omp changelog (alias: :news)"
    ":usage [args]"                   "Show provider usage and rate limits (omp usage)"
    ":stats [args]"                   "Launch or print usage statistics (omp stats)"
    ":git [rev|ui]"                   "Open omp fullscreen split-diff UI (:git ui for panel; alias: :g)"
    ":diff [turn|staged|…]"           "Fast inline git diff (:diff turn = last agent turn; ::diff opens omp git; alias: :d)"
    ":commit [instr|flags]"           "Generate commit message & commit (omp commit; --amend; ::commit UI; alias: :gc)"
    ":commit-preview [ctx]"           "Generate commit message & preload git commit into prompt buffer (alias: :cp)"
    ":undo [commit|turn|…]"           "Safe rollback of last :commit, last agent turn, or file (:undo redo reverses; alias: :u)"
    ":gs"                             "Compact git status with last-turn (*) markers"
    ":stash [msg|pop|list]"           "Quick git stash push -u / pop / list"
    ":gb [name|-c name]"              "Git branch list / switch (distinct from :branch rewind)"
    ":wt [list|add|clear]"            "Manage Git & ovnfs worktrees (omp worktree)"
    ":tui [prompt]"                   "Open current shell session in full interactive omp TUI (alias: :+[prompt])"
    ":steer <msg>"                    "Steer an active omp-zshd turn mid-flight (alias: :st; ': <msg>' also auto-steers)"
    ":queue <msg>"                    "Queue a follow-up message after the active turn finishes (aliases: :q, :follow-up)"
    ":abort"                          "Abort the active omp-zshd turn"
    ":stop"                           "Single kill switch: halt active turn, loops, boulder, goal, and :tan workers (:stop-continuation)"
    ":watch"                          "Re-attach to a detached/background omp-zshd turn (Alt-B detaches again; alias: :w)"
    ":approve"                        "Claim and answer parked tool approvals from omp-zshd (alias: :ap)"
    ":hud [open|close|toggle|focus]"  "Manage docked tmux live todo & mini-composer HUD pane (Alt-I focuses)"
    ":daemon [status|start|stop]"     "Manage per-shell omp-zshd persistent RPC supervisor (opt-in: OMP_ZSH_DAEMON=1)"
    ":ulw <task>"                     "Ultrawork mode: rigorous end-to-end execution with high effort & notepad context (:ultrawork)"
    ":ulw-plan <topic>"               "Multi-stage plan pipeline (draft → gap analysis → review) saved to .omp-zsh/plans/ (:uplan)"
    ":ulw-execute [plan] [flags]"     "Execute boulder plan tasks with verify gates, notepads, --worktree, --make-pr, --ship (:uexec)"
    ":ralph <task> [flags]"           "Evidence-audited autonomous loop (--promise, --max, --verify-gate, --bg; alias: :loop)"
    ":boulder [status|resume|…]"      "Inspect/resume/pause boulder plan, notepads, and audit ledger (alias: :bd)"
    ":verify [objective|flags]"       "Run independent code-reviewer + gate-reviewer verification audit (alias: :vg)"
    ":ops [tab]"                      "4-tab Operations Center (Subagents · Loops/Boulder · Tan · Services; Ctrl-G tabs)"
    ":tan <task|list|show|steer|…>"   "Run or manage background tangential RPC workers in omp-zshd"
    ":jobs [kill <id|all>]"           "Live view of daemon turns, loops, boulder, subagents, :tan workers, and omp ps"
    ":stash-prompt [push|pop|list]"   "Stash or pop half-written prompts across shell turns (Alt-S)"
    ":ctx [clear|on|off|scrollback]"  "Inspect pending shell context, terminal scrollback, clear buffer, or toggle capture"
    ":login [provider|q]"             "Interactive fzf provider login picker (Enter: login, Ctrl-X: logout)"
    ":logout [provider]"              "Log out of an LLM provider"
    ":doctor"                         "Check omp-zsh installation and dependencies"
    ":info"                           "Show shell session ID, file, model, tier, extra dirs, todos, and goal (aliases: :i, :session info)"
    ":status [filter]"                "Interactive fzf Extension Control Center overview (aliases: :extensions, :ex)"
    ":help"                           "Show this help (alias: :h)"
  )
  local max_w=0 cmd desc
  for cmd desc in "${entries[@]}"; do
    (( ${#cmd} > max_w )) && max_w=${#cmd}
  done
  for cmd desc in "${entries[@]}"; do
    printf '  %-*s  %s\n' "$max_w" "$cmd" "$desc"
  done
  print -r -- $'\e[2;38;5;245m  Note: ::<git-cmd> opens visual UI (e.g. ::diff, ::commit). Symbol shortcuts (:>, :;, :?, :+, :!) accept text with or without a space. Newlines: Shift+Enter, Alt+Enter, Ctrl+J, or trailing \\ + Enter. Large pastes collapse to [Paste #N, ...] and expand on Enter. Use ": /<cmd>" (with a space) for omp slash prompts. Prefix with a space (" : ...") for Zsh builtin ":".\e[0m'
}

_omp_zsh_prune_stale_session() {
  if [[ -n "$OMP_ZSH_SESSION_FILE" && ! -f "$OMP_ZSH_SESSION_FILE" ]]; then
    # While a detached omp-zshd turn is still running, omp may not have flushed the new JSONL yet.
    _omp_zsh_daemon_is_turn_running && return 1
    local short_id="${OMP_ZSH_SESSION_ID[1,8]:-session}"
    export OMP_ZSH_SESSION_ID=""
    export OMP_ZSH_SESSION_FILE=""
    export OMP_ZSH_MODEL=""
    export OMP_ZSH_BTW_ID=""
    _omp_zsh_dim "Active session (${short_id}) was deleted on disk. Cleared shell session."
    return 0
  fi
  return 1
}

_omp_zsh_breadcrumb_paths() {
  emulate -L zsh
  setopt localoptions extendedglob
  local bc_dir="${PI_CODING_AGENT_DIR:-${HOME}/.omp/agent}/terminal-sessions"
  local -a cands=()
  local clean stripped

  if [[ -n "${TTY:-}" && "$TTY" != "not a tty" ]]; then
    stripped="${TTY#/dev/}"
    clean="${stripped//[^a-zA-Z0-9._-]##/-}"
    [[ -n "$clean" ]] && cands+=("${bc_dir}/${clean}")
  fi
  if [[ -n "${ZELLIJ_PANE_ID:-}" ]]; then
    local zraw
    [[ -n "${ZELLIJ_SESSION_NAME:-}" ]] && zraw="zellij-${ZELLIJ_SESSION_NAME}-${ZELLIJ_PANE_ID}" || zraw="zellij-${ZELLIJ_PANE_ID}"
    clean="${zraw//[^a-zA-Z0-9._-]##/-}"
    cands+=("${bc_dir}/${clean}")
  fi
  if [[ -n "${TMUX_PANE:-}" ]]; then
    clean="tmux-${TMUX_PANE//[^a-zA-Z0-9._-]##/-}"
    cands+=("${bc_dir}/${clean}")
    local tnum="${TMUX_PANE#%}"
    clean="tmux-${tnum//[^a-zA-Z0-9._-]##/-}"
    cands+=("${bc_dir}/${clean}")
  fi
  if [[ -n "${CMUX_SURFACE_ID:-}" ]]; then
    clean="cmux-${CMUX_SURFACE_ID//[^a-zA-Z0-9._-]##/-}"
    cands+=("${bc_dir}/${clean}")
  fi
  if [[ -n "${KITTY_WINDOW_ID:-}" ]]; then
    clean="kitty-${KITTY_WINDOW_ID//[^a-zA-Z0-9._-]##/-}"
    cands+=("${bc_dir}/${clean}")
  fi
  if [[ -n "${WEZTERM_PANE:-}" ]]; then
    clean="wezterm-${WEZTERM_PANE//[^a-zA-Z0-9._-]##/-}"
    cands+=("${bc_dir}/${clean}")
  fi
  if [[ -n "${TERM_SESSION_ID:-}" ]]; then
    clean="apple-${TERM_SESSION_ID//[^a-zA-Z0-9._-]##/-}"
    cands+=("${bc_dir}/${clean}")
  fi
  if [[ -n "${WT_SESSION:-}" ]]; then
    clean="wt-${WT_SESSION//[^a-zA-Z0-9._-]##/-}"
    cands+=("${bc_dir}/${clean}")
  fi

  local -aU unique_cands=("${cands[@]}")
  (( ${#unique_cands[@]} > 0 )) && print -rl -- "${unique_cands[@]}"
}

_omp_zsh_breadcrumb_sig() {
  local p="$1"
  [[ -f "$p" ]] || return 1
  local st
  st=$(stat -c '%y|%s' "$p" 2>/dev/null || stat -f '%m|%z' "$p" 2>/dev/null || true)
  local -a lines=("${(@f)$(<"$p")}")
  local f2="${lines[2]:-}"
  local is_fresh="0"
  local l
  for l in "${lines[@]:2}"; do
    [[ "$l" == "fresh" ]] && is_fresh="1"
  done
  print -r -- "${st}|${f2}|${is_fresh}"
}

_omp_zsh_sync_from_tui() {
  local was_tui="$1"
  local tui_exit_file="$2"
  shift 2
  local -A before_sigs=("$@")

  local -a paths=("${(@f)$(_omp_zsh_breadcrumb_paths)}")
  local changed_path=""
  local p sig
  for p in "${paths[@]}"; do
    [[ -n "$p" && -f "$p" ]] || continue
    sig=$(_omp_zsh_breadcrumb_sig "$p") || continue
    if [[ "${before_sigs[$p]:-}" != "$sig" ]]; then
      changed_path="$p"
      break
    fi
  done

  local bc_file=""
  local is_fresh=0
  if [[ -n "$changed_path" ]]; then
    local -a lines=("${(@f)$(<"$changed_path")}")
    bc_file="${lines[2]:-}"
    local l
    for l in "${lines[@]:2}"; do
      [[ "$l" == "fresh" ]] && is_fresh=1
    done
  fi

  local state_file
  state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 0
  local -a sync_args=(
    tui-sync
    --active "$OMP_ZSH_SESSION_ID"
    --active-file "$OMP_ZSH_SESSION_FILE"
    --override "$OMP_ZSH_MODEL_OVERRIDE"
    --state-file "$state_file"
  )
  [[ -n "$tui_exit_file" && -s "$tui_exit_file" ]] && sync_args+=(--tui-exit-file "$tui_exit_file")
  [[ -n "$bc_file" ]] && sync_args+=(--bc-file "$bc_file")
  (( is_fresh )) && sync_args+=(--bc-fresh)
  (( was_tui )) && sync_args+=(--was-tui)

  if bun "${_OMP_ZSH_DIR}/src/cli.ts" "${sync_args[@]}" 2>/dev/null; then
    if [[ -s "$state_file" ]]; then
      _omp_zsh_apply_session_state "$state_file"
    else
      _omp_zsh_prune_stale_session || true
    fi
  else
    _omp_zsh_prune_stale_session || true
  fi
  rm -f "$state_file"
  return 0
}

_omp_zsh_now_epoch() {
  if [[ -n "${EPOCHSECONDS:-}" ]]; then
    print -r -- "$EPOCHSECONDS"
  else
    date +%s
  fi
}

_omp_zsh_find_repo_root() {
  local dir="${1:-$PWD}"
  while [[ -n "$dir" && "$dir" != "/" ]]; do
    if [[ -e "${dir}/.git" ]]; then
      print -r -- "$dir"
      return 0
    fi
    dir="${dir:h}"
  done
  [[ -e "/.git" ]] && print -r -- "/"
  return 0
}

_omp_zsh_term_is_sensitive() {
  emulate -L zsh
  setopt localoptions nocasematch
  local raw="$1"
  [[ "$raw" == [[:space:]]* ]] && return 0
  [[ "$raw" =~ '(^|[[:space:];(&|])(export[[:space:]]+|typeset[[:space:]]+(-[a-zA-Z]+[[:space:]]+)*)?[A-Za-z0-9_]*(API_KEY|ACCESS_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|AUTH_TOKEN|CREDENTIALS|CLIENT_SECRET|SESSION_SECRET)[[:space:]]*=' ]] && return 0
  [[ "$raw" =~ 'Authorization[[:space:]]*:[[:space:]]*(Bearer|Basic|Token)' ]] && return 0
  [[ "$raw" =~ '[A-Za-z][A-Za-z0-9+.-]*://[^/[:space:]:@]+:[^/[:space:]@]+@' ]] && return 0
  [[ "$raw" =~ '^[[:space:]]*(gh[[:space:]]+auth|omp[[:space:]]+(auth|login|token)|op[[:space:]]+|pass([[:space:]]|$)|aws[[:space:]]+configure|docker[[:space:]]+login|npm[[:space:]]+login|bun[[:space:]]+login|ssh-add|gpg[[:space:]]+.*--passphrase|security[[:space:]]+add-)' ]] && return 0
  [[ "$raw" =~ '(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})' ]] && return 0
  return 1
}

_omp_zsh_term_is_noisy() {
  emulate -L zsh
  local raw="$1"
  local code="${2:-0}"
  local trimmed="${raw#"${raw%%[![:space:]]*}"}"
  [[ -z "$trimmed" ]] && return 0
  local first="${trimmed%%[[:space:]]*}"
  case "$first" in
    :*|omp|clear|reset|cls|exit|logout|history)
      return 0
      ;;
    command)
      local rest="${trimmed#command}"
      rest="${rest#"${rest%%[![:space:]]*}"}"
      [[ "${rest%%[[:space:]]*}" == "omp" ]] && return 0
      ;;
  esac
  if [[ "$code" == "0" ]]; then
    case "$first" in
      pwd|ls|ll|la|l|lsd|cd|z|pushd|popd|fg|bg|jobs)
        return 0
        ;;
    esac
  fi
  return 1
}

_omp_zsh_term_collect_delta() {
  local session_id="$1"
  _OMP_ZSH_DELTA_COUNT=0
  _OMP_ZSH_DELTA_SEQS=""
  _OMP_ZSH_DELTA_COMMANDS=""
  _OMP_ZSH_DELTA_EXIT_CODES=""
  _OMP_ZSH_DELTA_CWDS=""
  _OMP_ZSH_DELTA_ROOTS=""
  _OMP_ZSH_DELTA_TIMESTAMPS=""
  _OMP_ZSH_DELTA_CWD="$PWD"
  _OMP_ZSH_DELTA_ROOT="$(_omp_zsh_find_repo_root "$PWD")"

  [[ "${OMP_ZSH_TERM_CONTEXT:-1}" == "1" ]] || return 1
  (( ${#_OMP_ZSH_TERM_COMMANDS[@]} > 0 )) || return 1

  local watermark=0
  [[ -n "$session_id" ]] && watermark="${_OMP_ZSH_TERM_SENT_SEQ[$session_id]:-0}"
  local ttl="${OMP_ZSH_TERM_TTL_SECONDS:-900}"
  local max_cmds="${OMP_ZSH_TERM_MAX_COMMANDS:-5}"
  local now="$(_omp_zsh_now_epoch)"

  local -a d_seqs=() d_cmds=() d_codes=() d_cwds=() d_roots=() d_ts=()
  local i total=${#_OMP_ZSH_TERM_COMMANDS[@]}
  local seq cmd code cwd root ts
  for (( i = 1; i <= total; i++ )); do
    seq="${_OMP_ZSH_TERM_SEQS[$i]}"
    (( seq > watermark )) || continue
    ts="${_OMP_ZSH_TERM_TIMESTAMPS[$i]}"
    if (( ttl > 0 && ts > 0 && (now - ts) > ttl )); then
      continue
    fi
    cwd="${_OMP_ZSH_TERM_CWDS[$i]}"
    root="${_OMP_ZSH_TERM_ROOTS[$i]}"
    if [[ -n "$_OMP_ZSH_DELTA_ROOT" ]]; then
      if [[ -n "$root" ]]; then
        [[ "$root" == "$_OMP_ZSH_DELTA_ROOT" ]] || continue
      else
        [[ "$cwd" == "$_OMP_ZSH_DELTA_CWD" ]] || continue
      fi
    else
      [[ -z "$root" && "$cwd" == "$_OMP_ZSH_DELTA_CWD" ]] || continue
    fi
    cmd="${_OMP_ZSH_TERM_COMMANDS[$i]}"
    code="${_OMP_ZSH_TERM_EXIT_CODES[$i]}"
    d_seqs+=("$seq")
    d_cmds+=("$cmd")
    d_codes+=("$code")
    d_cwds+=("$cwd")
    d_roots+=("$root")
    d_ts+=("$ts")
  done

  local count=${#d_cmds[@]}
  (( count > 0 )) || return 1

  if (( count > max_cmds )); then
    local start=$(( count - max_cmds + 1 ))
    d_seqs=("${d_seqs[@]:$((start - 1))}")
    d_cmds=("${d_cmds[@]:$((start - 1))}")
    d_codes=("${d_codes[@]:$((start - 1))}")
    d_cwds=("${d_cwds[@]:$((start - 1))}")
    d_roots=("${d_roots[@]:$((start - 1))}")
    d_ts=("${d_ts[@]:$((start - 1))}")
    count=${#d_cmds[@]}
  fi

  local _old_ifs="$IFS" _sep=$'\x1f'
  IFS="$_sep"
  _OMP_ZSH_DELTA_SEQS="${d_seqs[*]}"
  _OMP_ZSH_DELTA_COMMANDS="${d_cmds[*]}"
  _OMP_ZSH_DELTA_EXIT_CODES="${d_codes[*]}"
  _OMP_ZSH_DELTA_CWDS="${d_cwds[*]}"
  _OMP_ZSH_DELTA_ROOTS="${d_roots[*]}"
  _OMP_ZSH_DELTA_TIMESTAMPS="${d_ts[*]}"
  IFS="$_old_ifs"
  _OMP_ZSH_DELTA_COUNT=$count
  return 0
}

_omp_zsh_term_apply_ack() {
  local ack_file="$1"
  local fallback_sid="$2"
  [[ -n "$ack_file" && -s "$ack_file" ]] || return 0
  local -a lines=("${(@f)$(<"$ack_file")}")
  local ack_seq="${lines[1]:-0}"
  local ack_sid="${lines[2]:-$fallback_sid}"
  if [[ "$ack_seq" == <-> && -n "$ack_sid" ]]; then
    local prev="${_OMP_ZSH_TERM_SENT_SEQ[$ack_sid]:-0}"
    if (( ack_seq > prev )); then
      _OMP_ZSH_TERM_SENT_SEQ[$ack_sid]="$ack_seq"
    fi
  fi
}

_omp_zsh_term_clear() {
  _OMP_ZSH_TERM_SEQS=()
  _OMP_ZSH_TERM_COMMANDS=()
  _OMP_ZSH_TERM_EXIT_CODES=()
  _OMP_ZSH_TERM_CWDS=()
  _OMP_ZSH_TERM_ROOTS=()
  _OMP_ZSH_TERM_TIMESTAMPS=()
}

_omp_zsh_ctx_cmd() {
  local raw_arg="$1"
  local sub="${raw_arg%%[[:space:]]*}"
  local rest="${raw_arg#"$sub"}"
  rest="${rest#"${rest%%[![:space:]]*}"}"
  case "$sub" in
    clear|reset)
      _omp_zsh_term_clear
      _omp_zsh_dim "Cleared shell command context buffer."
      return 0
      ;;
    off|disable)
      export OMP_ZSH_TERM_CONTEXT=0
      _omp_zsh_dim "Disabled shell command context capture for this shell."
      return 0
      ;;
    on|enable)
      export OMP_ZSH_TERM_CONTEXT=1
      _omp_zsh_dim "Enabled shell command context capture for this shell."
      return 0
      ;;
    scrollback|sb)
      local -a sb_args=(capture)
      if [[ -n "$rest" ]]; then
        local -a sb_parts=("${(Q)${(z)rest}[@]}")
        sb_args+=("${sb_parts[@]}")
      fi
      bun "${_OMP_ZSH_DIR}/src/next/scrollback.ts" "${sb_args[@]}"
      return $?
      ;;
    ""|status|list|ls)
      local enabled="yes"
      [[ "${OMP_ZSH_TERM_CONTEXT:-1}" != "1" ]] && enabled="no"
      local tui_enabled="yes"
      [[ "${OMP_ZSH_TERM_CONTEXT_TUI:-1}" != "1" ]] && tui_enabled="no"
      local cur_root="$(_omp_zsh_find_repo_root "$PWD")"
      local wm="0"
      [[ -n "$OMP_ZSH_SESSION_ID" ]] && wm="${_OMP_ZSH_TERM_SENT_SEQ[$OMP_ZSH_SESSION_ID]:-0}"
      print -r -- "context:    ${enabled} (tui: ${tui_enabled}, max: ${OMP_ZSH_TERM_MAX_COMMANDS:-5}, ttl: ${OMP_ZSH_TERM_TTL_SECONDS:-900}s)"
      print -r -- "scope:      ${cur_root:-$PWD}"
      print -r -- "buffered:   ${#_OMP_ZSH_TERM_COMMANDS[@]} (seq: ${_OMP_ZSH_TERM_SEQ}, sent watermark: ${wm})"
      local sb_info sb_backend="" sb_target="" sb_lines="" sb_bytes=""
      if sb_info=$(bun "${_OMP_ZSH_DIR}/src/next/scrollback.ts" detect 2>/dev/null); then
        IFS=$'\t' read -r sb_backend sb_target sb_lines sb_bytes <<< "$sb_info"
      fi
      if [[ -n "$sb_backend" && "$sb_backend" != "none" ]]; then
        print -r -- "scrollback: ${sb_backend}${sb_target:+ (${sb_target})} (pull tool active, max: ${sb_lines} lines / ${sb_bytes}B)"
      else
        print -r -- "scrollback: <none> (use 'cmd 2>&1 | : <prompt>' pipe fallback)"
      fi
      if _omp_zsh_term_collect_delta "$OMP_ZSH_SESSION_ID"; then
        print -r -- "pending (${_OMP_ZSH_DELTA_COUNT}):"
        local -a p_cmds=("${(@s:$'\x1f':)_OMP_ZSH_DELTA_COMMANDS}")
        local -a p_codes=("${(@s:$'\x1f':)_OMP_ZSH_DELTA_EXIT_CODES}")
        local -a p_cwds=("${(@s:$'\x1f':)_OMP_ZSH_DELTA_CWDS}")
        local k
        for (( k = 1; k <= ${#p_cmds[@]}; k++ )); do
          local suffix=""
          [[ -n "${p_cwds[$k]}" && "${p_cwds[$k]}" != "$PWD" ]] && suffix=" (${p_cwds[$k]})"
          print -r -- "  [exit ${p_codes[$k]}] ${p_cmds[$k]}${suffix}"
        done
      else
        print -r -- "pending:    <none>"
      fi
      return 0
      ;;
    *)
      _omp_zsh_err "Usage: :ctx [status|clear|on|off|scrollback [lines]]"
      return 1
      ;;
  esac
}

_omp_zsh_is_omp_subcommand() {
  case "$1" in
    acp|agents|anonymize|auth|auth-broker|auth-gateway|bash|bench|browser-relay|cleanse|clip|collab|commit|completions|compress|config|dry-balance|find|gallery|gc|git|grep|grievances|if-bench|images|install|join|login|models|play|plugin|predict|ps|read|render|say|search|session|setup|sh|share|shell|skill|ssh|stats|stream|tiny-models|token|toks|ttsr|update|usage|worktree|zsh|help)
      return 0
      ;;
  esac
  return 1
}

_omp_zsh_run_omp_interactive() {
  local was_tui="$1"
  shift
  local had_daemon=0
  if _omp_zsh_daemon_is_running; then
    had_daemon=1
    if ! bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" release-lease --shell-pid "$$"; then
      return 1
    fi
  fi
  local -a paths=("${(@f)$(_omp_zsh_breadcrumb_paths)}")
  local -A before_sigs=()
  local p sig
  for p in "${paths[@]}"; do
    [[ -n "$p" && -f "$p" ]] || continue
    sig=$(_omp_zsh_breadcrumb_sig "$p") && before_sigs[$p]="$sig"
  done

  local skip_ext=0 a
  for a in "$@"; do
    case "$a" in
      --) break ;;
      --no-extensions|--no-tools) skip_ext=1; break ;;
    esac
  done

  local ack_file="" tui_exit_file="" rc
  local ext_path="${_OMP_ZSH_DIR}/src/term-context-ext.ts"
  if (( ! skip_ext )); then
    tui_exit_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-tui-exit.XXXXXX") || tui_exit_file=""
    local -x _OMP_ZSH_TUI_EXIT_STATE_FILE="$tui_exit_file"
    if [[ "${OMP_ZSH_TERM_CONTEXT:-1}" == "1" && "${OMP_ZSH_TERM_CONTEXT_TUI:-1}" == "1" ]] \
      && _omp_zsh_term_collect_delta "$OMP_ZSH_SESSION_ID"; then
      ack_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-ack.XXXXXX") || ack_file=""
      local -x _OMP_ZSH_TERM_SEQS="$_OMP_ZSH_DELTA_SEQS"
      local -x _OMP_ZSH_TERM_COMMANDS="$_OMP_ZSH_DELTA_COMMANDS"
      local -x _OMP_ZSH_TERM_EXIT_CODES="$_OMP_ZSH_DELTA_EXIT_CODES"
      local -x _OMP_ZSH_TERM_CWDS="$_OMP_ZSH_DELTA_CWDS"
      local -x _OMP_ZSH_TERM_ROOTS="$_OMP_ZSH_DELTA_ROOTS"
      local -x _OMP_ZSH_TERM_TIMESTAMPS="$_OMP_ZSH_DELTA_TIMESTAMPS"
      local -x _OMP_ZSH_TERM_CURRENT_CWD="$_OMP_ZSH_DELTA_CWD"
      local -x _OMP_ZSH_TERM_CURRENT_ROOT="$_OMP_ZSH_DELTA_ROOT"
      local -x _OMP_ZSH_TERM_ACK_FILE="$ack_file"
      command omp -e "$ext_path" "$@"
      rc=$?
    else
      command omp -e "$ext_path" "$@"
      rc=$?
    fi
  else
    command omp "$@"
    rc=$?
  fi

  _omp_zsh_sync_from_tui "$was_tui" "$tui_exit_file" "${(@kv)before_sigs}"
  [[ -n "$tui_exit_file" ]] && rm -f "$tui_exit_file"
  if [[ -n "$ack_file" ]]; then
    _omp_zsh_term_apply_ack "$ack_file" "$OMP_ZSH_SESSION_ID"
    rm -f "$ack_file"
  fi
  if [[ -n "${OMP_ZSH_SESSION_FILE:-}" && -f "$OMP_ZSH_SESSION_FILE" ]]; then
    "${_OMP_ZSH_DIR}/bin/omp-starship-model" >/dev/null 2>&1 || true
  fi
  if (( had_daemon )); then
    bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" acquire-lease \
      --shell-pid "$$" \
      --session "${OMP_ZSH_SESSION_ID:-}" \
      --session-file "${OMP_ZSH_SESSION_FILE:-}" \
      --model "${OMP_ZSH_MODEL_OVERRIDE:-${OMP_ZSH_MODEL:-}}" \
      --cwd "$PWD" >/dev/null 2>&1 || true
  fi
  return $rc
}

_omp_zsh_open_tui() {
  local tui_prompt="${1:-}"
  _omp_zsh_prune_stale_session || true
  local -a omp_args=()
  if [[ -n "$OMP_ZSH_SESSION_ID" ]]; then
    omp_args+=(--resume "$OMP_ZSH_SESSION_ID")
  fi
  if [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]]; then
    local spec="$OMP_ZSH_MODEL_OVERRIDE"
    local suffix="${spec##*:}"
    if [[ "$spec" == *:* ]] && [[ "$suffix" == (off|minimal|low|medium|high|xhigh|max|auto) ]]; then
      omp_args+=(--model "${spec%:*}" --thinking "$suffix")
    else
      omp_args+=(--model "$spec")
    fi
  fi
  if [[ -n "${OMP_ZSH_SERVICE_TIER:-}" ]]; then
    omp_args+=(--service-tier "$OMP_ZSH_SERVICE_TIER")
  fi
  local _omp_ed
  for _omp_ed in "${OMP_ZSH_EXTRA_DIRS[@]}"; do
    [[ -n "$_omp_ed" ]] && omp_args+=(--add-dir "$_omp_ed")
  done
  if [[ -n "$tui_prompt" ]]; then
    omp_args+=(-- "$tui_prompt")
  fi
  _omp_zsh_run_omp_interactive 1 "${omp_args[@]}"
}

# Wrap interactive `omp` invocations so quitting omp TUI hands its session back to this Zsh shell.
# Set OMP_ZSH_INHERIT_TUI=0 to disable wrapping plain `omp`.
omp() {
  if [[ "${OMP_ZSH_INHERIT_TUI:-1}" != "1" || ! -t 0 || ! -t 1 ]]; then
    command omp "$@"
    return $?
  fi
  if (( $# > 0 )) && _omp_zsh_is_omp_subcommand "$1"; then
    command omp "$@"
    return $?
  fi
  local a
  for a in "$@"; do
    case "$a" in
      --) break ;;
      -p|--print|--mode|--mode=*|--no-session|--export|--export=*|-h|--help|-v|--version)
        command omp "$@"
        return $?
        ;;
    esac
  done
  _omp_zsh_run_omp_interactive 0 "$@"
}

_omp_zsh_apply_model_state() {
  local state_file="$1"
  [[ -s "$state_file" ]] || return 0
  local OMP_ZSH_ACTION="" OMP_ZSH_CM_SCOPE="" OMP_ZSH_CM_MODEL="" OMP_ZSH_CM_PATH=""
  local OMP_ZSH_CM_SHADOWED="" OMP_ZSH_CM_CHANGED="" OMP_ZSH_SET_OVERRIDE="" OMP_ZSH_NEXT_OVERRIDE=""
  local OMP_ZSH_CM_PRESET=""
  source "$state_file"
  case "$OMP_ZSH_ACTION" in
    reset)
      export OMP_ZSH_MODEL_OVERRIDE=""
      _omp_zsh_dim "Cleared model override."
      ;;
    set)
      export OMP_ZSH_MODEL_OVERRIDE="$OMP_ZSH_MODEL_OVERRIDE"
      _omp_zsh_dim "Model set to: ${OMP_ZSH_MODEL_OVERRIDE}"
      ;;
    cm_saved)
      if [[ "$OMP_ZSH_SET_OVERRIDE" == "1" ]]; then
        export OMP_ZSH_MODEL_OVERRIDE="$OMP_ZSH_NEXT_OVERRIDE"
      fi
      _omp_zsh_dim "Saved ${OMP_ZSH_CM_SCOPE:-global} default model: ${OMP_ZSH_CM_MODEL} (${OMP_ZSH_CM_PATH})"
      if [[ -n "$OMP_ZSH_CM_PRESET" ]]; then
        _omp_zsh_dim "Preset '${OMP_ZSH_CM_PRESET}' controls the default model for new sessions in this directory."
      elif [[ -n "$OMP_ZSH_CM_SHADOWED" ]]; then
        _omp_zsh_dim "Note: .omp/config.yml overrides default to ${OMP_ZSH_CM_SHADOWED} in this directory (use ':cm --project' to update it)."
      fi
      ;;
    cm_reset_project)
      if [[ "$OMP_ZSH_SET_OVERRIDE" == "1" ]]; then
        export OMP_ZSH_MODEL_OVERRIDE="$OMP_ZSH_NEXT_OVERRIDE"
      fi
      if [[ "$OMP_ZSH_CM_CHANGED" == "1" ]]; then
        _omp_zsh_dim "Removed project default model override (${OMP_ZSH_CM_PATH})."
      else
        _omp_zsh_dim "No project default model override found (${OMP_ZSH_CM_PATH})."
      fi
      ;;
  esac
}

_omp_zsh_apply_btw_state() {
  local state_file="$1"
  [[ -s "$state_file" ]] || return 0
  local OMP_ZSH_BTW_ACTION="" OMP_ZSH_BTW_TURNS="" OMP_ZSH_BTW_QUESTION=""
  source "$state_file"
  case "$OMP_ZSH_BTW_ACTION" in
    set)
      export OMP_ZSH_BTW_ID
      local short_id="${OMP_ZSH_BTW_ID[1,8]}"
      local tnote=""
      [[ -n "$OMP_ZSH_BTW_TURNS" ]] && tnote=" (${OMP_ZSH_BTW_TURNS}t)"
      _omp_zsh_dim "btw ${short_id}${tnote} · follow up: ':btw + <msg>' · topics: ':btw'"
      ;;
    select)
      export OMP_ZSH_BTW_ID
      local short_id="${OMP_ZSH_BTW_ID[1,8]}"
      _omp_zsh_dim "Selected btw ${short_id} · follow up: ':btw + <msg>'"
      ;;
    followup)
      export OMP_ZSH_BTW_ID
      local short_id="${OMP_ZSH_BTW_ID[1,8]}"
      _omp_zsh_dim "Selected btw ${short_id} · type your follow-up below"
      [[ -o interactive ]] && print -z -- ":btw + "
      ;;
    clear)
      export OMP_ZSH_BTW_ID=""
      _omp_zsh_dim "Cleared active /btw topic."
      ;;
  esac
}

_omp_zsh_refresh_agent_names() {
  emulate -L zsh
  setopt localoptions null_glob
  local -a names=(build review scout reviewer security-reviewer)
  local agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.omp/agent}"
  local f stem
  for f in "${agent_dir}/agents/"*.md(N) "${PWD}/.omp/agents/"*.md(N); do
    stem="${${f:t:r}:l}"
    [[ -z "$stem" || "$stem" == (main|sub|build) ]] && continue
    (( ${names[(Ie)$stem]} == 0 )) && names+=("$stem")
  done
  _OMP_ZSH_AGENT_NAMES=("${names[@]}")
}

_omp_zsh_refresh_agent_names

_omp_zsh_apply_agent_state() {
  local state_file="$1"
  [[ -s "$state_file" ]] || return 0
  local OMP_ZSH_AGENT_ACTION="" OMP_ZSH_AGENT_NEXT="" OMP_ZSH_AGENT_PREV=""
  local OMP_ZSH_AGENT_LABEL="" OMP_ZSH_AGENT_EDIT=""
  source "$state_file"
  case "$OMP_ZSH_AGENT_ACTION" in
    switch|switch_prompt)
      OMP_ZSH_PREV_AGENT="$OMP_ZSH_AGENT_PREV"
      export OMP_ZSH_AGENT="$OMP_ZSH_AGENT_NEXT"
      export OMP_ZSH_AGENT_BADGE
      _omp_zsh_refresh_agent_names
      local disp="${OMP_ZSH_AGENT_BADGE:+${OMP_ZSH_AGENT_BADGE} }${OMP_ZSH_AGENT_LABEL:-build}"
      if [[ -z "$OMP_ZSH_AGENT" ]]; then
        _omp_zsh_dim "Agent: build (default)"
      else
        _omp_zsh_dim "Agent: ${disp} (sticky for ':' prompts; Alt-A to cycle, ':agent reset' for build)"
      fi
      if [[ "$OMP_ZSH_AGENT_ACTION" == "switch_prompt" && -o interactive ]]; then
        print -z -- ": "
      fi
      ;;
    edit)
      if [[ -n "$OMP_ZSH_AGENT_EDIT" && -f "$OMP_ZSH_AGENT_EDIT" ]]; then
        local ed="${VISUAL:-${EDITOR:-vi}}"
        if [[ -o interactive ]]; then
          ${=ed} "$OMP_ZSH_AGENT_EDIT" </dev/tty >/dev/tty
        else
          ${=ed} "$OMP_ZSH_AGENT_EDIT"
        fi
        _omp_zsh_refresh_agent_names
      fi
      ;;
  esac
}

_omp_zsh_switch_agent_by_name() {
  local target_agent="$1"
  local state_file rc
  state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-agent.XXXXXX") || return 1
  bun "${_OMP_ZSH_DIR}/src/agents.ts" switch "$target_agent" \
    --cwd "$PWD" --active "${OMP_ZSH_AGENT:-}" --prev "${OMP_ZSH_PREV_AGENT:-}" --state-file "$state_file"
  rc=$?
  (( rc == 0 )) && _omp_zsh_apply_agent_state "$state_file"
  rm -f "$state_file"
  return $rc
}

_omp_zsh_toggle_prev_session() {
  if [[ -z "${OMP_ZSH_PREV_SESSION_ID:-}" ]]; then
    if [[ -o interactive ]] && (( $+commands[fzf] )); then
      local state_file rc
      state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
      _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/cli.ts" sessions-pick --active "$OMP_ZSH_SESSION_ID" --active-file "$OMP_ZSH_SESSION_FILE" --state-file "$state_file"
      rc=$?
      (( rc == 0 )) && _omp_zsh_apply_session_state "$state_file"
      rm -f "$state_file"
      return $rc
    fi
    _omp_zsh_dim "No previous session to switch back to."
    return 1
  fi
  if [[ -n "${OMP_ZSH_PREV_SESSION_FILE:-}" && ! -f "$OMP_ZSH_PREV_SESSION_FILE" ]]; then
    OMP_ZSH_PREV_SESSION_ID=""
    OMP_ZSH_PREV_SESSION_FILE=""
    _omp_zsh_err "Previous session was deleted on disk."
    return 1
  fi
  local target_id="$OMP_ZSH_PREV_SESSION_ID"
  local cur_id="$OMP_ZSH_SESSION_ID"
  local state_file rc
  state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
  bun "${_OMP_ZSH_DIR}/src/cli.ts" sessions-resolve \
    --active "$OMP_ZSH_SESSION_ID" --active-file "$OMP_ZSH_SESSION_FILE" \
    --state-file "$state_file" -- "$target_id"
  rc=$?
  if (( rc == 0 )); then
    if [[ -z "$cur_id" ]]; then
      OMP_ZSH_PREV_SESSION_ID=""
      OMP_ZSH_PREV_SESSION_FILE=""
    fi
    _omp_zsh_apply_session_state "$state_file"
    rc=$?
  fi
  rm -f "$state_file"
  return $rc
}

_omp_zsh_run_oneshot_agent() {
  local agent_cmd="$1"
  local agent_prompt="$2"
  local -a res_flags=(resolve "$agent_cmd" --cwd "$PWD" --format sh)
  [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && res_flags+=(--has-model-override)
  [[ -n "${OMP_ZSH_SERVICE_TIER:-}" ]] && res_flags+=(--has-tier-override)
  [[ -n "${OMP_ZSH_APPROVAL_MODE:-}" ]] && res_flags+=(--has-approval-override)
  local resolved_out
  resolved_out=$(bun "${_OMP_ZSH_DIR}/src/agents.ts" "${res_flags[@]}" 2>/dev/null) || return 2
  local OMP_ZSH_RESOLVED_AGENT="" OMP_ZSH_RESOLVED_MODE="" OMP_ZSH_RESOLVED_BADGE="" OMP_ZSH_RESOLVED_MODEL=""
  local -a OMP_ZSH_RESOLVED_ARGS=()
  eval "$resolved_out"
  if [[ "$OMP_ZSH_RESOLVED_MODE" != (primary|all) ]]; then
    return 2
  fi
  if [[ -z "$agent_prompt" ]]; then
    _omp_zsh_switch_agent_by_name "$OMP_ZSH_RESOLVED_AGENT"
    return $?
  fi
  if [[ -n "$OMP_ZSH_RESOLVED_MODEL" ]]; then
    local prev_model
    prev_model=$(_omp_zsh_resolve_effective_model)
    if [[ -n "$prev_model" && "$OMP_ZSH_RESOLVED_MODEL" != "$prev_model" ]]; then
      [[ -z "${OMP_ZSH_PLAN_RETURN_MODEL:-}" ]] && OMP_ZSH_PLAN_RETURN_MODEL="$prev_model"
    fi
  fi
  local badge_str="${OMP_ZSH_RESOLVED_BADGE:+${OMP_ZSH_RESOLVED_BADGE} }"
  _omp_zsh_dim "Agent ${badge_str}${OMP_ZSH_RESOLVED_AGENT} (one-shot)…"
  _omp_zsh_run_prompt --no-agent --keep-plan-return -- "$agent_prompt" "${OMP_ZSH_RESOLVED_ARGS[@]}"
}
_omp_zsh_apply_session_state() {
  local state_file="$1"
  [[ -s "$state_file" ]] || return 0
  local prev_id="$OMP_ZSH_SESSION_ID" prev_file="$OMP_ZSH_SESSION_FILE"
  local OMP_ZSH_ACTION="" OMP_ZSH_SESSION_TITLE="" OMP_ZSH_SESSION_FALLBACK=""
  local OMP_ZSH_DELETED_ID="" OMP_ZSH_DELETED_TITLE="" OMP_ZSH_DELETED_COUNT=""
  local OMP_ZSH_SET_OVERRIDE="" OMP_ZSH_NEXT_OVERRIDE=""
  local OMP_ZSH_PREFILL="" OMP_ZSH_TREE_MSG=""
  source "$state_file"
  case "$OMP_ZSH_ACTION" in
    new)
      _omp_zsh_reset_session
      ;;
    attach)
      _omp_zsh_remember_prev_session "$prev_id" "$prev_file" "$OMP_ZSH_SESSION_ID"
      export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
      export OMP_ZSH_BTW_ID=""
      [[ "$OMP_ZSH_SESSION_FALLBACK" == "1" ]] && note=" [latest global]"
      [[ -n "$OMP_ZSH_TREE_MSG" ]] && note="${note} (${OMP_ZSH_TREE_MSG})"
      if [[ -n "$OMP_ZSH_SESSION_TITLE" ]]; then
        _omp_zsh_dim "Attached to ${short_id} (${OMP_ZSH_MODEL:-default})${note}: ${OMP_ZSH_SESSION_TITLE}"
      else
        _omp_zsh_dim "Attached to ${short_id} (${OMP_ZSH_MODEL:-default})${note}"
      fi
      _omp_zsh_daemon_sync_session_if_running
      ;;
    fork)
      _omp_zsh_remember_prev_session "$prev_id" "$prev_file" "$OMP_ZSH_SESSION_ID"
      export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
      local short_id="${OMP_ZSH_SESSION_ID[1,8]}"
      if [[ -n "$OMP_ZSH_SESSION_TITLE" ]]; then
        _omp_zsh_dim "Forked into ${short_id} (${OMP_ZSH_MODEL:-default}): ${OMP_ZSH_SESSION_TITLE}"
      else
        _omp_zsh_dim "Forked into ${short_id} (${OMP_ZSH_MODEL:-default})"
      fi
      _omp_zsh_daemon_sync_session_if_running
      ;;
    handoff)
      _omp_zsh_remember_prev_session "$prev_id" "$prev_file" "$OMP_ZSH_SESSION_ID"
      export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
      export OMP_ZSH_BTW_ID=""
      local short_id="${OMP_ZSH_SESSION_ID[1,8]}"
      if [[ -n "$OMP_ZSH_SESSION_TITLE" ]]; then
        _omp_zsh_dim "Handed off to ${short_id} (${OMP_ZSH_MODEL:-default}): ${OMP_ZSH_SESSION_TITLE}"
      else
        _omp_zsh_dim "Handed off to ${short_id} (${OMP_ZSH_MODEL:-default})"
      fi
      _omp_zsh_daemon_sync_session_if_running
      ;;
    branch_fork)
      _omp_zsh_remember_prev_session "$prev_id" "$prev_file" "$OMP_ZSH_SESSION_ID"
      export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
      local short_id="${OMP_ZSH_SESSION_ID[1,8]}"
      _omp_zsh_dim "Rewound into new session ${short_id} (${OMP_ZSH_MODEL:-default}; original session unchanged)."
      if [[ -n "$OMP_ZSH_PREFILL" && -o interactive ]]; then
        print -z -- "$OMP_ZSH_PREFILL"
      fi
      _omp_zsh_daemon_sync_session_if_running
      ;;
    redo|tree_nav)
      export OMP_ZSH_BTW_ID=""
      [[ -n "$OMP_ZSH_TREE_MSG" ]] && _omp_zsh_dim "$OMP_ZSH_TREE_MSG"
      if [[ -n "$OMP_ZSH_PREFILL" && -o interactive ]]; then
        print -z -- "$OMP_ZSH_PREFILL"
      fi
      ;;
    open_tree)
      _omp_zsh_dispatch ":tree"
      return $?
      ;;
    tui)
      _omp_zsh_remember_prev_session "$prev_id" "$prev_file" "$OMP_ZSH_SESSION_ID"
      export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
      _omp_zsh_open_tui
      return $?
      ;;
    inherit)
      _omp_zsh_remember_prev_session "$prev_id" "$prev_file" "$OMP_ZSH_SESSION_ID"
      export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
      if [[ "$OMP_ZSH_SET_OVERRIDE" == "1" ]]; then
        export OMP_ZSH_MODEL_OVERRIDE="$OMP_ZSH_NEXT_OVERRIDE"
      else
        export OMP_ZSH_MODEL_OVERRIDE=""
      fi
      export OMP_ZSH_BTW_ID=""
      local short_id="${OMP_ZSH_SESSION_ID[1,8]}"
      if [[ -n "$OMP_ZSH_SESSION_TITLE" ]]; then
        _omp_zsh_dim "Inherited session ${short_id} (${OMP_ZSH_MODEL:-default}): ${OMP_ZSH_SESSION_TITLE}"
      else
        _omp_zsh_dim "Inherited session ${short_id} (${OMP_ZSH_MODEL:-default})"
      fi
      ;;
    inherit_same)
      export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
      if [[ "$OMP_ZSH_SET_OVERRIDE" == "1" ]]; then
        export OMP_ZSH_MODEL_OVERRIDE="$OMP_ZSH_NEXT_OVERRIDE"
      else
        export OMP_ZSH_MODEL_OVERRIDE=""
      fi
      ;;
    fresh)
      export OMP_ZSH_SESSION_ID=""
      export OMP_ZSH_SESSION_FILE=""
      export OMP_ZSH_MODEL=""
      export OMP_ZSH_BTW_ID=""
      if [[ "$OMP_ZSH_SET_OVERRIDE" == "1" ]]; then
        export OMP_ZSH_MODEL_OVERRIDE="$OMP_ZSH_NEXT_OVERRIDE"
      else
        export OMP_ZSH_MODEL_OVERRIDE=""
      fi
      if [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]]; then
        _omp_zsh_dim "Cleared shell session (fresh session in omp TUI); model set to: ${OMP_ZSH_MODEL_OVERRIDE}"
      else
        _omp_zsh_dim "Cleared shell session (fresh session in omp TUI)."
      fi
      ;;
    model_only)
      if [[ "$OMP_ZSH_SET_OVERRIDE" == "1" ]]; then
        export OMP_ZSH_MODEL_OVERRIDE="$OMP_ZSH_NEXT_OVERRIDE"
        if [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]]; then
          _omp_zsh_dim "Model set to: ${OMP_ZSH_MODEL_OVERRIDE} (from omp TUI)"
        else
          _omp_zsh_dim "Cleared model override (using updated omp default)."
        fi
      fi
      ;;
    deleted_active)
      export OMP_ZSH_SESSION_ID=""
      export OMP_ZSH_SESSION_FILE=""
      export OMP_ZSH_MODEL=""
      export OMP_ZSH_BTW_ID=""
      if [[ "$OMP_ZSH_DELETED_COUNT" == <-> ]] && (( OMP_ZSH_DELETED_COUNT > 1 )); then
        _omp_zsh_dim "Deleted ${OMP_ZSH_DELETED_COUNT} sessions (including active session). Next ':' starts a new session."
      elif [[ -n "$OMP_ZSH_DELETED_TITLE" ]]; then
        _omp_zsh_dim "Deleted active session ${OMP_ZSH_DELETED_ID}: ${OMP_ZSH_DELETED_TITLE}. Next ':' starts a new session."
      else
        _omp_zsh_dim "Deleted active session ${OMP_ZSH_DELETED_ID}. Next ':' starts a new session."
      fi
      _omp_zsh_daemon_sync_session_if_running
      ;;
    deleted)
      if [[ "$OMP_ZSH_DELETED_COUNT" == <-> ]] && (( OMP_ZSH_DELETED_COUNT > 1 )); then
        _omp_zsh_dim "Deleted ${OMP_ZSH_DELETED_COUNT} sessions."
      elif [[ -n "$OMP_ZSH_DELETED_TITLE" ]]; then
        _omp_zsh_dim "Deleted session ${OMP_ZSH_DELETED_ID}: ${OMP_ZSH_DELETED_TITLE}"
      else
        _omp_zsh_dim "Deleted session ${OMP_ZSH_DELETED_ID}."
      fi
      ;;
    cleared)
      export OMP_ZSH_SESSION_ID=""
      export OMP_ZSH_SESSION_FILE=""
      export OMP_ZSH_MODEL=""
      export OMP_ZSH_BTW_ID=""
      _omp_zsh_dim "Active session no longer exists on disk. Cleared shell session."
      _omp_zsh_daemon_sync_session_if_running
      ;;
  esac
}

_omp_zsh_run_delete() {
  local cli="${_OMP_ZSH_DIR}/src/cli.ts"
  local raw_arg="$1"
  local state_file rc
  state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1

  local -a del_args=(
    --active "$OMP_ZSH_SESSION_ID"
    --active-file "$OMP_ZSH_SESSION_FILE"
    --state-file "$state_file"
  )
  local -a query_parts=()
  if [[ -n "$raw_arg" ]]; then
    local tok
    for tok in ${=raw_arg}; do
      case "$tok" in
        -f|--force|-y|--yes)
          del_args+=("$tok")
          ;;
        *)
          query_parts+=("$tok")
          ;;
      esac
    done
  fi
  if (( ${#query_parts[@]} > 0 )); then
    del_args+=(-- "${query_parts[*]}")
  fi

  _omp_zsh_daemon_with_lease_released bun "$cli" session-delete "${del_args[@]}"
  rc=$?
  if (( rc == 0 )); then
    _omp_zsh_apply_session_state "$state_file"
    rc=$?
  fi
  rm -f "$state_file"
  return $rc
}

_omp_zsh_git_capture_turn_snapshot() {
  [[ "${OMP_ZSH_GIT_SNAPSHOT:-1}" == "0" ]] && return 0
  local root git_dir head tmp_idx tree
  root=$(git rev-parse --show-toplevel 2>/dev/null) || return 0
  git_dir=$(git rev-parse --absolute-git-dir 2>/dev/null) || return 0
  head=$(git rev-parse HEAD 2>/dev/null || true)
  tmp_idx=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-idx.XXXXXX") || return 0
  if [[ -f "${git_dir}/index" ]]; then
    cp -f "${git_dir}/index" "$tmp_idx" 2>/dev/null || rm -f "$tmp_idx"
  else
    rm -f "$tmp_idx"
  fi
  tree=$(GIT_INDEX_FILE="$tmp_idx" GIT_WORK_TREE="$root" git add -A 2>/dev/null && GIT_INDEX_FILE="$tmp_idx" git write-tree 2>/dev/null)
  rm -f "$tmp_idx"
  if [[ -n "$tree" ]]; then
    OMP_ZSH_LAST_TURN_ROOT="$root"
    OMP_ZSH_LAST_TURN_TREE="$tree"
    OMP_ZSH_LAST_TURN_HEAD="$head"
  fi
}

_omp_zsh_open_omp_git() {
  local raw_arg="$1"
  if [[ -n "$raw_arg" ]]; then
    local -a git_parts=("${(Q)${(z)raw_arg}[@]}")
    command omp git "${git_parts[@]}"
  else
    command omp git
  fi
}

_omp_zsh_dispatch_git_ui() {
  local ui_cmd="$1" raw_arg="$2"
  case "$ui_cmd" in
    diff|d|git|g)
      _omp_zsh_open_omp_git "$raw_arg"
      return $?
      ;;
    commit|gc|undo|u|gs|status|stash|gb|branch)
      _omp_zsh_open_omp_git "$raw_arg"
      return $?
      ;;
    wt|worktree)
      if [[ -n "$raw_arg" ]]; then
        local -a wt_parts=("${(Q)${(z)raw_arg}[@]}")
        command omp worktree "${wt_parts[@]}"
      else
        command omp worktree list
      fi
      return $?
      ;;
    *)
      _omp_zsh_err "Unknown '::' UI command: ::${ui_cmd}. Supported: ::diff, ::git, ::commit, ::undo, ::gs, ::stash, ::gb, ::wt"
      return 1
      ;;
  esac
}

_omp_zsh_resolve_effective_model() {
  if [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]]; then
    print -r -- "$OMP_ZSH_MODEL_OVERRIDE"
  elif [[ -n "$OMP_ZSH_MODEL" ]]; then
    print -r -- "$OMP_ZSH_MODEL"
  else
    bun "${_OMP_ZSH_DIR}/src/cli.ts" config-role default --cwd "$PWD" 2>/dev/null || true
  fi
}

_omp_zsh_run_plan() {
  local explicit_model="$1"
  local plan_prompt="$2"
  local prev_model plan_model
  prev_model=$(_omp_zsh_resolve_effective_model)
  if [[ -n "$explicit_model" ]]; then
    plan_model="$explicit_model"
  else
    plan_model=$(bun "${_OMP_ZSH_DIR}/src/cli.ts" config-role plan --cwd "$PWD" 2>/dev/null || true)
  fi

  local -a plan_args=(
    --tools "read,grep,glob,web_search,lsp,todo"
    --append-system-prompt "Planning mode (read-only): inspect the codebase thoroughly and produce a concrete, concise implementation plan (affected files, exact interfaces/invariants, edge cases, and verification steps). Do NOT edit files or run mutating commands; stop after presenting the plan for approval."
  )
  if [[ -n "$plan_model" && "$plan_model" != "$prev_model" ]]; then
    [[ -z "${OMP_ZSH_PLAN_RETURN_MODEL:-}" && -n "$prev_model" ]] && OMP_ZSH_PLAN_RETURN_MODEL="$prev_model"
    plan_args+=(--model "$plan_model")
    _omp_zsh_dim "Planning with ${plan_model} (will restore ${OMP_ZSH_PLAN_RETURN_MODEL:-default} on next turn)…"
  fi

  _omp_zsh_run_prompt --no-agent --keep-plan-return -- "$plan_prompt" "${plan_args[@]}"
}

_omp_zsh_run_prompt() {
  local skip_term_ctx=0 keep_plan_return=0 no_agent=0
  while (( $# > 0 )); do
    case "$1" in
      --no-term-context)
        skip_term_ctx=1
        shift
        ;;
      --keep-plan-return)
        keep_plan_return=1
        shift
        ;;
      --no-agent)
        no_agent=1
        shift
        ;;
      --)
        shift
        break
        ;;
      *)
        break
        ;;
    esac
  done
  local prompt="$1"
  shift
  local -a extra_args=("$@")

  [[ -z "$prompt" ]] && return 0
  _omp_zsh_prune_stale_session || true
  _omp_zsh_git_capture_turn_snapshot || true
  # Optional IntentGate (OMP_ZSH_INTENT_GATE=1) + OpenCode @path#start-end line-range expansion
  local _ig_tmp_p="" _ig_tmp_s=""
  if [[ "${OMP_ZSH_INTENT_GATE:-0}" == "1" || "$prompt" == *'@'*'#'[0-9Ll]* ]]; then
    _ig_tmp_p=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-igp.XXXXXX" 2>/dev/null || echo "")
    _ig_tmp_s=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-igs.XXXXXX" 2>/dev/null || echo "")
    if [[ -n "$_ig_tmp_p" ]]; then
      local -a _ig_flags=(evaluate --cwd "$PWD" --format sh --out-prompt-file "$_ig_tmp_p" --out-sys-file "$_ig_tmp_s")
      [[ "${OMP_ZSH_INTENT_GATE:-0}" == "1" ]] && _ig_flags+=(--enabled)
      [[ -n "${OMP_ZSH_MODEL_OVERRIDE:-}" ]] && _ig_flags+=(--has-effort)
      local _ig_in_file
      _ig_in_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-igi.XXXXXX" 2>/dev/null || echo "")
      if [[ -n "$_ig_in_file" ]]; then
        print -rn -- "$prompt" > "$_ig_in_file"
        _ig_flags+=(--prompt-file "$_ig_in_file")
        local _ig_out=""
        if _ig_out=$(bun "${_OMP_ZSH_DIR}/src/next/intent-gate.ts" "${_ig_flags[@]}" 2>/dev/null); then
          local _IG_ULTRAWORK=0 _IG_EFFORT="" _IG_REFS=0 _IG_HAS_SYS=0 _IG_KEYWORDS=""
          eval "$_ig_out"
          if (( _IG_REFS > 0 )) && [[ -s "$_ig_tmp_p" ]]; then
            prompt="$(<"$_ig_tmp_p")"
          fi
          if (( _IG_HAS_SYS )) && [[ -s "$_ig_tmp_s" ]]; then
            extra_args+=(--append-system-prompt "$(<"$_ig_tmp_s")")
          fi
          if [[ -n "$_IG_EFFORT" && -z "${OMP_ZSH_MODEL_OVERRIDE:-}" ]]; then
            local _ig_cur_model
            _ig_cur_model=$(_omp_zsh_resolve_effective_model)
            if [[ -n "$_ig_cur_model" ]]; then
              extra_args+=(--model "${_ig_cur_model%:*}:${_IG_EFFORT}")
            fi
          fi
          if (( _IG_ULTRAWORK )); then
            _omp_zsh_dim "IntentGate: ultrawork active${_IG_EFFORT:+ (effort=${_IG_EFFORT})}${_IG_REFS:+ · ${_IG_REFS} @range ref(s)}"
          elif [[ -n "$_IG_EFFORT" ]]; then
            _omp_zsh_dim "IntentGate: thinking effort bumped to ${_IG_EFFORT}"
          fi
        fi
        rm -f "$_ig_in_file"
      fi
      rm -f "$_ig_tmp_p" "$_ig_tmp_s"
    fi
  fi

  local -a agent_extra_args=()
  if (( ! no_agent )) && [[ -n "${OMP_ZSH_AGENT:-}" && "$OMP_ZSH_AGENT" != "build" ]]; then
    local has_exp_model=0 _aea
    for _aea in "${extra_args[@]}"; do
      [[ "$_aea" == "--model" ]] && has_exp_model=1
    done
    local -a ag_res_flags=(resolve "$OMP_ZSH_AGENT" --cwd "$PWD" --format sh)
    if (( has_exp_model )) || [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]]; then
      ag_res_flags+=(--has-model-override)
    fi
    [[ -n "${OMP_ZSH_SERVICE_TIER:-}" ]] && ag_res_flags+=(--has-tier-override)
    [[ -n "${OMP_ZSH_APPROVAL_MODE:-}" ]] && ag_res_flags+=(--has-approval-override)
    local ag_out
    if ag_out=$(bun "${_OMP_ZSH_DIR}/src/agents.ts" "${ag_res_flags[@]}" 2>/dev/null); then
      local OMP_ZSH_RESOLVED_AGENT="" OMP_ZSH_RESOLVED_MODE="" OMP_ZSH_RESOLVED_BADGE="" OMP_ZSH_RESOLVED_MODEL=""
      local -a OMP_ZSH_RESOLVED_ARGS=()
      eval "$ag_out"
      agent_extra_args=("${OMP_ZSH_RESOLVED_ARGS[@]}")
      if [[ -n "$OMP_ZSH_RESOLVED_MODEL" ]]; then
        local prev_m
        prev_m=$(_omp_zsh_resolve_effective_model)
        if [[ -n "$prev_m" && "$OMP_ZSH_RESOLVED_MODEL" != "$prev_m" && -z "${OMP_ZSH_PLAN_RETURN_MODEL:-}" ]]; then
          OMP_ZSH_PLAN_RETURN_MODEL="$prev_m"
        fi
        keep_plan_return=1
      fi
    fi
  fi
  local restored_plan_model=""
  if (( ! keep_plan_return )) && [[ -n "${OMP_ZSH_PLAN_RETURN_MODEL:-}" ]]; then
    local has_explicit_model=0 _ea
    for _ea in "${extra_args[@]}"; do
      [[ "$_ea" == "--model" ]] && has_explicit_model=1
    done
    if (( ! has_explicit_model )) && [[ -z "$OMP_ZSH_MODEL_OVERRIDE" ]]; then
      restored_plan_model="$OMP_ZSH_PLAN_RETURN_MODEL"
    fi
    OMP_ZSH_PLAN_RETURN_MODEL=""
  fi

  local state_file
  state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1

  local -a runner_args=(--state-file "$state_file")
  if [[ -n "$OMP_ZSH_SESSION_ID" ]]; then
    runner_args+=(--session "$OMP_ZSH_SESSION_ID")
  fi
  if [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]]; then
    runner_args+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
  elif [[ -n "$restored_plan_model" ]]; then
    runner_args+=(--model "$restored_plan_model")
  fi
  if [[ -n "${OMP_ZSH_SERVICE_TIER:-}" ]]; then
    runner_args+=(--service-tier "$OMP_ZSH_SERVICE_TIER")
  fi
  local _omp_ed
  for _omp_ed in "${OMP_ZSH_EXTRA_DIRS[@]}"; do
    [[ -n "$_omp_ed" ]] && runner_args+=(--add-dir "$_omp_ed")
  done
  if (( ${#agent_extra_args[@]} > 0 )); then
    runner_args+=("${agent_extra_args[@]}")
  fi
  if (( ${#extra_args[@]} > 0 )); then
    runner_args+=("${extra_args[@]}")
  fi
  local prompt_file=""
  if (( ${#prompt} > 32768 )); then
    prompt_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-prompt.XXXXXX") || { rm -f "$state_file"; return 1; }
    print -rn -- "$prompt" > "$prompt_file"
    runner_args+=(--prompt-file "$prompt_file")
  else
    runner_args+=(-- "$prompt")
  fi

  local ack_file="" rc
  local use_daemon=0
  _omp_zsh_daemon_enabled && use_daemon=1
  if (( ! skip_term_ctx )) && _omp_zsh_term_collect_delta "$OMP_ZSH_SESSION_ID"; then
    ack_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-ack.XXXXXX") || ack_file=""
    local -x _OMP_ZSH_TERM_SEQS="$_OMP_ZSH_DELTA_SEQS"
    local -x _OMP_ZSH_TERM_COMMANDS="$_OMP_ZSH_DELTA_COMMANDS"
    local -x _OMP_ZSH_TERM_EXIT_CODES="$_OMP_ZSH_DELTA_EXIT_CODES"
    local -x _OMP_ZSH_TERM_CWDS="$_OMP_ZSH_DELTA_CWDS"
    local -x _OMP_ZSH_TERM_ROOTS="$_OMP_ZSH_DELTA_ROOTS"
    local -x _OMP_ZSH_TERM_TIMESTAMPS="$_OMP_ZSH_DELTA_TIMESTAMPS"
    local -x _OMP_ZSH_TERM_CURRENT_CWD="$_OMP_ZSH_DELTA_CWD"
    local -x _OMP_ZSH_TERM_CURRENT_ROOT="$_OMP_ZSH_DELTA_ROOT"
    local -x _OMP_ZSH_TERM_ACK_FILE="$ack_file"
    if (( use_daemon )); then
      bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" submit --shell-pid "$$" --cwd "$PWD" "${runner_args[@]}"
      rc=$?
    else
      bun "${_OMP_ZSH_DIR}/src/runner.ts" "${runner_args[@]}"
      rc=$?
    fi
  else
    if (( use_daemon )); then
      bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" submit --shell-pid "$$" --cwd "$PWD" "${runner_args[@]}"
      rc=$?
    else
      bun "${_OMP_ZSH_DIR}/src/runner.ts" "${runner_args[@]}"
      rc=$?
    fi
  fi

  if [[ -s "$state_file" ]]; then
    source "$state_file"
    export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
  fi
  if [[ -n "${OMP_ZSH_SESSION_FILE:-}" && -f "$OMP_ZSH_SESSION_FILE" ]]; then
    "${_OMP_ZSH_DIR}/bin/omp-starship-model" >/dev/null 2>&1 || true
  fi
  if [[ -n "$ack_file" ]]; then
    _omp_zsh_term_apply_ack "$ack_file" "$OMP_ZSH_SESSION_ID"
    rm -f "$ack_file"
  fi
  rm -f "$state_file" ${prompt_file:+"$prompt_file"}
  if (( ${#_OMP_ZSH_PENDING_PASTE_FILES[@]} > 0 )); then
    local _pf
    local -a _remaining_pf=()
    for _pf in "${_OMP_ZSH_PENDING_PASTE_FILES[@]}"; do
      if [[ -n "$_pf" && "$prompt" == *"$_pf"* ]]; then
        rm -f -- "$_pf"
      elif [[ -n "$_pf" && -f "$_pf" ]]; then
        _remaining_pf+=("$_pf")
      fi
    done
    _OMP_ZSH_PENDING_PASTE_FILES=("${_remaining_pf[@]}")
  fi
  return $rc
}

_omp_zsh_run_oneshot() {
  local ephemeral=0 no_agent=0
  while (( $# > 0 )); do
    case "$1" in
      --ephemeral|--no-session)
        ephemeral=1
        shift
        ;;
      --no-agent)
        no_agent=1
        shift
        ;;
      --)
        shift
        break
        ;;
      *)
        break
        ;;
    esac
  done
  local prompt="$1"
  shift
  local -a extra_args=("$@")

  [[ -z "$prompt" ]] && return 0
  _omp_zsh_git_capture_turn_snapshot || true

  local -a agent_extra_args=()
  if (( ! no_agent )) && [[ -n "${OMP_ZSH_AGENT:-}" && "$OMP_ZSH_AGENT" != "build" ]]; then
    local has_exp_model=0 _aea
    for _aea in "${extra_args[@]}"; do
      [[ "$_aea" == "--model" ]] && has_exp_model=1
    done
    local -a ag_res_flags=(resolve "$OMP_ZSH_AGENT" --cwd "$PWD" --format sh)
    if (( has_exp_model )) || [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]]; then
      ag_res_flags+=(--has-model-override)
    fi
    [[ -n "${OMP_ZSH_SERVICE_TIER:-}" ]] && ag_res_flags+=(--has-tier-override)
    [[ -n "${OMP_ZSH_APPROVAL_MODE:-}" ]] && ag_res_flags+=(--has-approval-override)
    local ag_out
    if ag_out=$(bun "${_OMP_ZSH_DIR}/src/agents.ts" "${ag_res_flags[@]}" 2>/dev/null); then
      local OMP_ZSH_RESOLVED_AGENT="" OMP_ZSH_RESOLVED_MODE="" OMP_ZSH_RESOLVED_BADGE="" OMP_ZSH_RESOLVED_MODEL=""
      local -a OMP_ZSH_RESOLVED_ARGS=()
      eval "$ag_out"
      agent_extra_args=("${OMP_ZSH_RESOLVED_ARGS[@]}")
    fi
  fi

  local oneshot_state=""
  local -a runner_args=()
  if (( ephemeral )); then
    runner_args+=(--no-session)
  else
    oneshot_state=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-oneshot.XXXXXX") || return 1
    runner_args+=(--state-file "$oneshot_state")
  fi
  if [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]]; then
    runner_args+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
  fi
  if [[ -n "${OMP_ZSH_SERVICE_TIER:-}" ]]; then
    runner_args+=(--service-tier "$OMP_ZSH_SERVICE_TIER")
  fi
  local _omp_ed
  for _omp_ed in "${OMP_ZSH_EXTRA_DIRS[@]}"; do
    [[ -n "$_omp_ed" ]] && runner_args+=(--add-dir "$_omp_ed")
  done
  if (( ${#agent_extra_args[@]} > 0 )); then
    runner_args+=("${agent_extra_args[@]}")
  fi
  if (( ${#extra_args[@]} > 0 )); then
    runner_args+=("${extra_args[@]}")
  fi
  local prompt_file=""
  if (( ${#prompt} > 32768 )); then
    prompt_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-prompt.XXXXXX") || { [[ -n "$oneshot_state" ]] && rm -f "$oneshot_state"; return 1; }
    print -rn -- "$prompt" > "$prompt_file"
    runner_args+=(--prompt-file "$prompt_file")
  else
    runner_args+=(-- "$prompt")
  fi

  # Always run stateless via runner.ts so the active shell session & omp-zshd are untouched.
  # Pass pending Tier 1 shell commands without an ack file so main session's watermark is preserved.
  local rc
  if _omp_zsh_term_collect_delta ""; then
    local -x _OMP_ZSH_TERM_SEQS="$_OMP_ZSH_DELTA_SEQS"
    local -x _OMP_ZSH_TERM_COMMANDS="$_OMP_ZSH_DELTA_COMMANDS"
    local -x _OMP_ZSH_TERM_EXIT_CODES="$_OMP_ZSH_DELTA_EXIT_CODES"
    local -x _OMP_ZSH_TERM_CWDS="$_OMP_ZSH_DELTA_CWDS"
    local -x _OMP_ZSH_TERM_ROOTS="$_OMP_ZSH_DELTA_ROOTS"
    local -x _OMP_ZSH_TERM_TIMESTAMPS="$_OMP_ZSH_DELTA_TIMESTAMPS"
    local -x _OMP_ZSH_TERM_CURRENT_CWD="$_OMP_ZSH_DELTA_CWD"
    local -x _OMP_ZSH_TERM_CURRENT_ROOT="$_OMP_ZSH_DELTA_ROOT"
    bun "${_OMP_ZSH_DIR}/src/runner.ts" "${runner_args[@]}"
    rc=$?
  else
    bun "${_OMP_ZSH_DIR}/src/runner.ts" "${runner_args[@]}"
    rc=$?
  fi

  if (( ! ephemeral )) && [[ -n "$oneshot_state" && -s "$oneshot_state" ]]; then
    local _os_out oneshot_id="" oneshot_file=""
    _os_out=$(source "$oneshot_state" 2>/dev/null; print -r -- "${OMP_ZSH_SESSION_ID:-}"$'\x1f'"${OMP_ZSH_SESSION_FILE:-}")
    oneshot_id="${_os_out%%$'\x1f'*}"
    oneshot_file="${_os_out#*$'\x1f'}"
    if [[ -n "$oneshot_id" ]]; then
      OMP_ZSH_PREV_SESSION_ID="$oneshot_id"
      OMP_ZSH_PREV_SESSION_FILE="$oneshot_file"
      if [[ -t 2 ]]; then
        local short_one="${oneshot_id[1,8]}"
        if [[ -n "${OMP_ZSH_SESSION_ID:-}" ]]; then
          print -u2 -r -- $'\e[2;38;5;245m'"Oneshot saved (${short_one}) — stayed on ${OMP_ZSH_SESSION_ID[1,8]}. Run ':c' or ':rs ${short_one}' to continue it."$'\e[0m'
        else
          print -u2 -r -- $'\e[2;38;5;245m'"Oneshot saved (${short_one}) — shell stayed detached. Run ':c' or ':rs ${short_one}' to continue it."$'\e[0m'
        fi
      fi
    fi
  fi

  [[ -n "$oneshot_state" ]] && rm -f "$oneshot_state"
  [[ -n "$prompt_file" ]] && rm -f "$prompt_file"
  if (( ${#_OMP_ZSH_PENDING_PASTE_FILES[@]} > 0 )); then
    local _pf
    local -a _remaining_pf=()
    for _pf in "${_OMP_ZSH_PENDING_PASTE_FILES[@]}"; do
      if [[ -n "$_pf" && "$prompt" == *"$_pf"* ]]; then
        rm -f -- "$_pf"
      elif [[ -n "$_pf" && -f "$_pf" ]]; then
        _remaining_pf+=("$_pf")
      fi
    done
    _OMP_ZSH_PENDING_PASTE_FILES=("${_remaining_pf[@]}")
  fi
  return $rc
}

_omp_zsh_run_check_cmd() {
  setopt localoptions no_pipefail 2>/dev/null
  local kind="$1" cmd="$2" tmp_out rc
  if [[ -z "$cmd" ]]; then
    if ! cmd=$(bun "${_OMP_ZSH_DIR}/src/local-cmd.ts" "detect-${kind}" --cwd "$PWD") || [[ -z "$cmd" ]]; then
      _omp_zsh_err "Usage: :${kind} <command> (or set OMP_ZSH_${kind:u}_CMD)"
      return 1
    fi
  fi

  tmp_out=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-${kind}.XXXXXX") || return 1
  _omp_zsh_dim "Running ${kind}: ${cmd}"
  { eval "$cmd" 2>&1; } | tee -- "$tmp_out"
  rc=${pipestatus[1]}

  if (( rc == 0 )); then
    rm -f -- "$tmp_out"
    print -P "%F{green}✓%f %F{245}${kind:u} passed (0 tokens used)%f"
    return 0
  fi

  _omp_zsh_dim "✗ ${(C)kind} failed (exit ${rc}) — sending output to omp…"
  local fix_prompt format_rc=0
  fix_prompt=$(bun "${_OMP_ZSH_DIR}/src/local-cmd.ts" format-failure --kind "$kind" --cmd "$cmd" --exit "$rc" --cwd "$PWD" --output-file "$tmp_out") || format_rc=$?
  rm -f -- "$tmp_out"
  (( format_rc == 0 )) || return $format_rc
  _omp_zsh_run_prompt -- "$fix_prompt"
}

_omp_zsh_print_info() {
  _omp_zsh_prune_stale_session || true
  local current tier_disp="standard" todo_str goal_str
  current=$("${_OMP_ZSH_DIR}/bin/omp-starship-model" --plain 2>/dev/null)
  case "${OMP_ZSH_SERVICE_TIER:-}" in
    priority|fast) tier_disp="fast (priority)" ;;
    ultrafast|ultra) tier_disp="ultra (ultrafast)" ;;
    flex|slow) tier_disp="slow (flex)" ;;
    ?*) tier_disp="${OMP_ZSH_SERVICE_TIER}" ;;
  esac
  print -r -- "session:  ${OMP_ZSH_SESSION_ID:-<none (next ':' starts new)>}"
  print -r -- "file:     ${OMP_ZSH_SESSION_FILE:-<none>}"
  print -r -- "agent:    ${OMP_ZSH_AGENT_BADGE:+${OMP_ZSH_AGENT_BADGE} }${OMP_ZSH_AGENT:-build (default)}"
  print -r -- "model:    ${current:-<default>}"
  [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && print -r -- "override: $OMP_ZSH_MODEL_OVERRIDE"
  print -r -- "tier:     ${tier_disp}"
  if (( ${#OMP_ZSH_EXTRA_DIRS[@]} > 0 )); then
    print -r -- "dirs:     ${(j:, :)OMP_ZSH_EXTRA_DIRS}"
  fi
  if [[ -n "$OMP_ZSH_SESSION_FILE" && -f "$OMP_ZSH_SESSION_FILE" ]]; then
    todo_str=$(OMP_ZSH_PROMPT_TODO_GOAL=0 NO_COLOR=1 "${_OMP_ZSH_DIR}/bin/omp-starship-model" --todo 2>/dev/null)
    todo_str="${todo_str#"${OMP_ZSH_PROMPT_BADGE:-π} "}"
    [[ -n "$todo_str" ]] && print -r -- "todos:    ${todo_str}"
    goal_str=$(NO_COLOR=1 "${_OMP_ZSH_DIR}/bin/omp-starship-model" --goal-info 2>/dev/null)
    [[ -n "$goal_str" ]] && print -r -- "goal:     ${goal_str}"
  fi
}

_omp_zsh_dispatch() {
  local raw="$1"
  local body="${raw#:}"

  # Meta-commands come directly after `:` (`:new`, `:model`).
  # Chat prompts start with at least one space after `:` (`: explain this`, `: /review`).
  if [[ -n "$body" && "$body" != [[:space:]]* ]]; then
    local raw_cmd arg
    case "${body[1]}" in
      '!'|'>'|';'|'?'|'+')
        raw_cmd="${body[1]}"
        arg="${body[2,-1]}"
        ;;
      *)
        raw_cmd="${body%%[[:space:]]*}"
        arg="${body#"$raw_cmd"}"
        ;;
    esac
    local cmd="$raw_cmd"
    arg="${arg#"${arg%%[![:space:]]*}"}"
    if [[ "$cmd" != (run|'!'|test|lint) ]]; then
      arg="${arg%"${arg##*[![:space:]]}"}"
    fi
    if [[ "$cmd" == :* ]]; then
      _omp_zsh_dispatch_git_ui "${cmd#:}" "$arg"
      return $?
    fi

    local cli="${_OMP_ZSH_DIR}/src/cli.ts"
    local state_file rc current

    case "$cmd" in
      settings|se|config|cf|config-edit|ce)
        local -a settings_args=()
        [[ -n "$arg" ]] && settings_args=("${(Q)${(z)arg}[@]}")
        if [[ "$cmd" == (config-edit|ce) ]]; then
          settings_args=(edit "${settings_args[@]}")
        elif [[ "$cmd" == (config|cf) && ${#settings_args[@]} == 0 ]]; then
          settings_args=(list)
        fi
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-settings.XXXXXX") || return 1
        rc=0
        {
          bun "${_OMP_ZSH_DIR}/src/settings.ts" --state-file "$state_file" -- "${settings_args[@]}" || rc=$?
          # Apply completed shell changes even if a later native config operation failed.
          [[ -s "$state_file" ]] && source "$state_file"
        } always {
          rm -f -- "$state_file"
        }
        return $rc
        ;;
      new|reset|n)
        if [[ -n "$arg" ]]; then
          _omp_zsh_reset_session --quiet
          _omp_zsh_run_prompt -- "$arg"
          return $?
        fi
        _omp_zsh_reset_session
        return 0
        ;;
      1|once|oneshot)
        if [[ -z "$arg" ]]; then
          _omp_zsh_err "Usage: :1 <prompt> (aliases: :once, :oneshot) — run in a new saved session without switching"
          return 1
        fi
        _omp_zsh_run_oneshot -- "$arg"
        return $?
        ;;
      0|tmp|temp|ephemeral)
        if [[ -z "$arg" ]]; then
          _omp_zsh_err "Usage: :0 <prompt> (aliases: :tmp, :temp, :ephemeral) — run ephemerally with --no-session"
          return 1
        fi
        _omp_zsh_run_oneshot --ephemeral -- "$arg"
        return $?
        ;;
      tui|'+')
        _omp_zsh_open_tui "$arg"
        return $?
        ;;
      resume|rs)
        if [[ "$arg" == "-" ]]; then
          _omp_zsh_toggle_prev_session
          return $?
        fi
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        if [[ -z "$arg" ]]; then
          _omp_zsh_daemon_with_lease_released bun "$cli" sessions-pick --active "$OMP_ZSH_SESSION_ID" --active-file "$OMP_ZSH_SESSION_FILE" --state-file "$state_file"
        else
          bun "$cli" sessions-resolve --active "$OMP_ZSH_SESSION_ID" --active-file "$OMP_ZSH_SESSION_FILE" --state-file "$state_file" -- "$arg"
        fi
        rc=$?
        if (( rc == 0 )); then
          _omp_zsh_apply_session_state "$state_file"
          rc=$?
        fi
        rm -f "$state_file"
        return $rc
        ;;
      sessions|session|s)
        if [[ "$arg" == "-" ]]; then
          _omp_zsh_toggle_prev_session
          return $?
        fi
        local sub="${arg%%[[:space:]]*}"
        local rest="${arg#"$sub"}"
        rest="${rest#"${rest%%[![:space:]]*}"}"

        if [[ "$sub" == "list" || "$sub" == "ls" ]]; then
          if [[ "$rest" == "--cwd"* ]]; then
            list_args+=(--cwd "$PWD")
            rest="${rest#--cwd}"
            rest="${rest#"${rest%%[![:space:]]*}"}"
          fi
          [[ -n "$rest" ]] && list_args+=(--query "$rest")
          bun "$cli" sessions-list "${list_args[@]}"
          return $?
        elif [[ "$sub" == "info" ]]; then
          _omp_zsh_print_info
          return 0
        elif [[ "$sub" == "delete" || "$sub" == "del" || "$sub" == "rm" ]]; then
          _omp_zsh_run_delete "$rest"
          return $?
        fi

        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        local -a pick_args=(--active "$OMP_ZSH_SESSION_ID" --active-file "$OMP_ZSH_SESSION_FILE" --state-file "$state_file")
        if [[ "$sub" == "--cwd" || "$sub" == "." ]]; then
          pick_args+=(--cwd "$PWD")
          [[ -n "$rest" ]] && pick_args+=(--query "$rest")
        elif [[ -n "$arg" ]]; then
          pick_args+=(--query "$arg")
        fi
        _omp_zsh_daemon_with_lease_released bun "$cli" sessions-pick "${pick_args[@]}"
        rc=$?
        if (( rc == 0 )); then
          _omp_zsh_apply_session_state "$state_file"
          rc=$?
        fi
        rm -f "$state_file"
        return $rc
        ;;
      continue|c)
        if [[ "$arg" == "-" ]]; then
          _omp_zsh_toggle_prev_session
          return $?
        fi
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        local -a cont_args=(--cwd "$PWD" --state-file "$state_file")
        [[ "$arg" == "--any" || "$arg" == "--all" || "$arg" == "-a" ]] && cont_args+=(--any)
        bun "$cli" session-continue "${cont_args[@]}"
        rc=$?
        if (( rc == 0 )); then
          _omp_zsh_apply_session_state "$state_file"
          rc=$?
        fi
        rm -f "$state_file"
        return $rc
        ;;
      models)
        current=$("${_OMP_ZSH_DIR}/bin/omp-starship-model" --plain 2>/dev/null)
        local -a mlist_args=(--active "$current")
        local q="$arg"
        if [[ "$q" == "--all"* || "$q" == "-a"* ]]; then
          mlist_args+=(--all)
          q="${q#--all}"
          q="${q#-a}"
          q="${q#"${q%%[![:space:]]*}"}"
        fi
        [[ -n "$q" ]] && mlist_args+=(--query "$q")
        bun "$cli" models-list "${mlist_args[@]}"
        return $?
        ;;
      model|m|switch)
        current=$("${_OMP_ZSH_DIR}/bin/omp-starship-model" --plain 2>/dev/null)
        local msub="${arg%%[[:space:]]*}"
        local mrest="${arg#"$msub"}"
        mrest="${mrest#"${mrest%%[![:space:]]*}"}"

        if [[ "$arg" == "reset" || "$arg" == "default" ]]; then
          export OMP_ZSH_MODEL_OVERRIDE=""
          _omp_zsh_dim "Cleared model override."
          return 0
        elif [[ "$msub" == "list" || "$msub" == "ls" ]]; then
          local -a mlist_args=(--active "$current")
          if [[ "$mrest" == "--all"* || "$mrest" == "-a"* ]]; then
            mlist_args+=(--all)
            mrest="${mrest#--all}"
            mrest="${mrest#-a}"
            mrest="${mrest#"${mrest%%[![:space:]]*}"}"
          fi
          [[ -n "$mrest" ]] && mlist_args+=(--query "$mrest")
          bun "$cli" models-list "${mlist_args[@]}"
          return $?
        fi

        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        if [[ -z "$arg" ]]; then
          bun "$cli" models-pick --active "$current" --state-file "$state_file"
        elif [[ "$msub" == "--all" || "$msub" == "-a" ]]; then
          local -a mp_args=(--all --active "$current" --state-file "$state_file")
          [[ -n "$mrest" ]] && mp_args+=(--query "$mrest")
          bun "$cli" models-pick "${mp_args[@]}"
        elif [[ "$msub" == "find" || "$msub" == "search" ]]; then
          local -a mp_args=(--active "$current" --state-file "$state_file")
          [[ -n "$mrest" ]] && mp_args+=(--query "$mrest")
          bun "$cli" models-pick "${mp_args[@]}"
        else
          bun "$cli" models-resolve --active "$current" --state-file "$state_file" -- "$arg"
        fi
        rc=$?
        if (( rc == 0 )); then
          _omp_zsh_apply_model_state "$state_file"
        fi
        rm -f "$state_file"
        return $rc
        ;;
      config-model|cm)
        _omp_zsh_prune_stale_session || true
        current=$("${_OMP_ZSH_DIR}/bin/omp-starship-model" --plain 2>/dev/null)
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        local -a cm_args=(--active "$current" --cwd "$PWD" --state-file "$state_file")
        [[ -n "$OMP_ZSH_SESSION_ID" ]] && cm_args+=(--in-session)
        local -a cm_pos=()
        local cm_force_pick=0
        if [[ -n "$arg" ]]; then
          local -a cm_tokens=("${(Q)${(z)arg}[@]}")
          local tok
          for tok in "${cm_tokens[@]}"; do
            case "$tok" in
              --project|-p)
                cm_args+=(--project)
                ;;
              --all|-a)
                cm_args+=(--all)
                ;;
              find|search)
                if (( ${#cm_pos[@]} == 0 )); then
                  cm_force_pick=1
                else
                  cm_pos+=("$tok")
                fi
                ;;
              *)
                cm_pos+=("$tok")
                ;;
            esac
          done
        fi
        if (( cm_force_pick )); then
          cm_args+=(--query "${cm_pos[*]}")
        elif (( ${#cm_pos[@]} > 0 )); then
          cm_args+=(-- "${cm_pos[@]}")
        fi
        bun "$cli" models-change "${cm_args[@]}"
        rc=$?
        if (( rc == 0 )); then
          _omp_zsh_apply_model_state "$state_file"
        fi
        rm -f "$state_file"
        return $rc
        ;;
      delete|del|rm)
        _omp_zsh_run_delete "$arg"
        return $?
        ;;
      effort|ef)
        current=$("${_OMP_ZSH_DIR}/bin/omp-starship-model" --plain 2>/dev/null)
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        local -a eff_args=(--active "$current" --state-file "$state_file")
        [[ -n "$arg" ]] && eff_args+=(-- "$arg")
        bun "$cli" effort "${eff_args[@]}"
        rc=$?
        if (( rc == 0 )); then
          _omp_zsh_apply_model_state "$state_file"
        fi
        rm -f "$state_file"
        return $rc
        ;;
      compact|co|shake|rename|rn|context)
        _omp_zsh_prune_stale_session || true
        if [[ -z "$OMP_ZSH_SESSION_ID" ]]; then
          _omp_zsh_err "No active session in this shell. Start one with ': <prompt>' or attach with :resume."
          return 1
        fi
        local rpc_sub="$cmd"
        case "$rpc_sub" in
          co) rpc_sub="compact" ;;
          rn) rpc_sub="rename" ;;
        esac
        local -a rpc_args=("$rpc_sub" --session "$OMP_ZSH_SESSION_ID")
        if [[ "$rpc_sub" == "compact" ]]; then
          [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && rpc_args+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
          [[ -n "${OMP_ZSH_SERVICE_TIER:-}" ]] && rpc_args+=(--service-tier "$OMP_ZSH_SERVICE_TIER")
        fi
        if [[ -n "$arg" ]]; then
          local -a parsed_args=("${(Q)${(z)arg}[@]}")
          rpc_args+=(-- "${parsed_args[@]}")
        fi
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${rpc_args[@]}"
        return $?
        ;;
      handoff|ho)
        _omp_zsh_prune_stale_session || true
        if [[ -z "$OMP_ZSH_SESSION_ID" ]]; then
          _omp_zsh_err "No active session in this shell. Start one with ': <prompt>' or attach with :resume."
          return 1
        fi
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        local -a parsed_ho=()
        [[ -n "$arg" ]] && parsed_ho=("${(Q)${(z)arg}[@]}")
        rc=75
        if _omp_zsh_daemon_is_running; then
          local -a d_ho_args=(handoff --shell-pid "$$" --cwd "$PWD" --session "$OMP_ZSH_SESSION_ID" --state-file "$state_file")
          [[ -n "$OMP_ZSH_SESSION_FILE" ]] && d_ho_args+=(--session-file "$OMP_ZSH_SESSION_FILE")
          [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && d_ho_args+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
          [[ -n "${OMP_ZSH_SERVICE_TIER:-}" ]] && d_ho_args+=(--service-tier "$OMP_ZSH_SERVICE_TIER")
          (( ${#parsed_ho[@]} > 0 )) && d_ho_args+=(-- "${parsed_ho[@]}")
          bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" "${d_ho_args[@]}"
          rc=$?
        fi
        if (( rc == 75 )); then
          local -a ho_args=(handoff --session "$OMP_ZSH_SESSION_ID" --state-file "$state_file")
          [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && ho_args+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
          [[ -n "${OMP_ZSH_SERVICE_TIER:-}" ]] && ho_args+=(--service-tier "$OMP_ZSH_SERVICE_TIER")
          (( ${#parsed_ho[@]} > 0 )) && ho_args+=(-- "${parsed_ho[@]}")
          _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${ho_args[@]}"
          rc=$?
        fi
        if (( rc == 0 )); then
          _omp_zsh_apply_session_state "$state_file"
          rc=$?
        fi
        rm -f "$state_file"
        return $rc
        ;;
      btw|';')
        _omp_zsh_prune_stale_session || true
        if [[ -n "$arg" && "$arg" != (list|ls|show|view|use|select|new|+|\@*|-*) ]] && _omp_zsh_daemon_is_turn_running; then
          bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" btw --shell-pid "$$" -- "$arg"
          return $?
        fi
        if [[ -z "$OMP_ZSH_SESSION_ID" ]]; then
          _omp_zsh_err "No active session in this shell. Start one with ': <prompt>' or attach with :resume."
          return 1
        fi
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        local -a btw_args=(btw --session "$OMP_ZSH_SESSION_ID" --state-file "$state_file")
        [[ -n "$OMP_ZSH_BTW_ID" ]] && btw_args+=(--active-btw "$OMP_ZSH_BTW_ID")
        if [[ -n "$arg" ]]; then
          local -a parsed_btw=(${=arg})
          btw_args+=(-- "${parsed_btw[@]}")
        fi
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${btw_args[@]}"
        rc=$?
        if (( rc == 0 )); then
          _omp_zsh_apply_btw_state "$state_file"
        fi
        rm -f "$state_file"
        return $rc
        ;;
      fork|clone)
        _omp_zsh_prune_stale_session || true
        if [[ -z "$OMP_ZSH_SESSION_ID" ]]; then
          _omp_zsh_err "No active session in this shell to fork."
          return 1
        fi
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" fork --session "$OMP_ZSH_SESSION_ID" --state-file "$state_file"
        rc=$?
        if (( rc == 0 )); then
          _omp_zsh_apply_session_state "$state_file"
          rc=$?
        fi
        rm -f "$state_file"
        return $rc
        ;;
      tree|tr|log|branch|rewind|rw|redo)
        _omp_zsh_prune_stale_session || true
        if [[ -z "$OMP_ZSH_SESSION_ID" ]]; then
          _omp_zsh_err "No active session in this shell."
          return 1
        fi
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        local rpc_sub="$cmd"
        case "$rpc_sub" in
          tr) rpc_sub="tree" ;;
          rewind|rw) rpc_sub="branch" ;;
          log) rpc_sub="log" ;;
          redo) rpc_sub="redo" ;;
        esac
        local -a tb_args=("$rpc_sub" --session "$OMP_ZSH_SESSION_ID" --state-file "$state_file")
        [[ -n "$OMP_ZSH_SESSION_FILE" ]] && tb_args+=(--session-file "$OMP_ZSH_SESSION_FILE")
        if [[ -n "$arg" ]]; then
          local -a parsed_tb=("${(Q)${(z)arg}[@]}")
          tb_args+=(-- "${parsed_tb[@]}")
        fi
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${tb_args[@]}"
        rc=$?
        if (( rc == 0 )); then
          _omp_zsh_apply_session_state "$state_file"
          rc=$?
        fi
        rm -f "$state_file"
        return $rc
        ;;
      goal|'>')
        _omp_zsh_prune_stale_session || true
        local -a parsed_goal=()
        [[ -n "$arg" ]] && parsed_goal=("${(Q)${(z)arg}[@]}")
        # Check for Next orchestration flags (--bg, --loop, --promise, --verify-gate, --max)
        local _g_bg=0 _g_loop=0 _gtok
        local -a _g_pass=()
        for _gtok in "${parsed_goal[@]}"; do
          case "$_gtok" in
            --bg|--background) _g_bg=1 ;;
            --loop|--verify-gate|--verify|--promise|--promise=*|--completion-promise|--completion-promise=*|--max|--max-iterations|--max-iterations=*|--qa|--check)
              _g_loop=1
              _g_pass+=("$_gtok")
              ;;
            *) _g_pass+=("$_gtok") ;;
          esac
        done
        if (( _g_loop )); then
          local -a _rl_args=()
          for _gtok in "${_g_pass[@]}"; do
            [[ "$_gtok" != "--loop" ]] && _rl_args+=("$_gtok")
          done
          if (( _g_bg )); then
            local -a _bg_flags=(--shell-pid "$$" --cwd "$PWD")
            [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && _bg_flags+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
            bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" orch-start "${_bg_flags[@]}" -- ralph "${_rl_args[@]}"
            return $?
          fi
          state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
          local -a _orch_flags=(ralph --cwd "$PWD" --state-file "$state_file")
          [[ -n "$OMP_ZSH_SESSION_ID" ]] && _orch_flags+=(--session "$OMP_ZSH_SESSION_ID")
          [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && _orch_flags+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
          _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/next/orchestrator.ts" "${_orch_flags[@]}" -- "${_rl_args[@]}"
          rc=$?
          if [[ -s "$state_file" ]]; then
            source "$state_file"
            export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
            _omp_zsh_daemon_sync_session_if_running
          fi
          rm -f "$state_file"
          return $rc
        fi
        if (( _g_bg )); then
          local _gb_op="create"
          local -a _gb_rest=("${_g_pass[@]}")
          case "${_gb_rest[1]:l}" in
            ""|status|get|show) _gb_op="get"; _gb_rest=() ;;
            pause) _gb_op="pause"; _gb_rest=() ;;
            resume) _gb_op="resume"; _gb_rest=() ;;
            drop|clear|cancel) _gb_op="drop"; _gb_rest=() ;;
            create) _gb_op="create"; shift _gb_rest ;;
          esac
          local -a _gb_flags=(--shell-pid "$$" --cwd "$PWD")
          [[ -n "$OMP_ZSH_SESSION_ID" ]] && _gb_flags+=(--session "$OMP_ZSH_SESSION_ID")
          [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && _gb_flags+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
          bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" goal-bg "${_gb_flags[@]}" -- "$_gb_op" "${_gb_rest[@]}"
          return $?
        fi
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        local -a goal_args=(--state-file "$state_file")
        [[ -n "$OMP_ZSH_SESSION_ID" ]] && goal_args+=(--session "$OMP_ZSH_SESSION_ID")
        [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && goal_args+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
        [[ -n "${OMP_ZSH_SERVICE_TIER:-}" ]] && goal_args+=(--service-tier "$OMP_ZSH_SERVICE_TIER")
        local _omp_ged
        for _omp_ged in "${OMP_ZSH_EXTRA_DIRS[@]}"; do
          [[ -n "$_omp_ged" ]] && goal_args+=(--add-dir "$_omp_ged")
        done
        if (( ${#parsed_goal[@]} > 0 )); then
          goal_args+=(-- "${parsed_goal[@]}")
        fi
        local goal_first="${parsed_goal[1]:l}"
        local goal_is_control=0
        case "$goal_first" in
          ""|status|get|show|pause|drop|clear|cancel|help|-h|--help)
            goal_is_control=1
            ;;
        esac
        (( ! goal_is_control )) && _omp_zsh_git_capture_turn_snapshot || true
        local goal_ack_file=""
        if (( ! goal_is_control )) && _omp_zsh_term_collect_delta "$OMP_ZSH_SESSION_ID"; then
          goal_ack_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-ack.XXXXXX") || goal_ack_file=""
          local -x _OMP_ZSH_TERM_SEQS="$_OMP_ZSH_DELTA_SEQS"
          local -x _OMP_ZSH_TERM_COMMANDS="$_OMP_ZSH_DELTA_COMMANDS"
          local -x _OMP_ZSH_TERM_EXIT_CODES="$_OMP_ZSH_DELTA_EXIT_CODES"
          local -x _OMP_ZSH_TERM_CWDS="$_OMP_ZSH_DELTA_CWDS"
          local -x _OMP_ZSH_TERM_ROOTS="$_OMP_ZSH_DELTA_ROOTS"
          local -x _OMP_ZSH_TERM_TIMESTAMPS="$_OMP_ZSH_DELTA_TIMESTAMPS"
          local -x _OMP_ZSH_TERM_CURRENT_CWD="$_OMP_ZSH_DELTA_CWD"
          local -x _OMP_ZSH_TERM_CURRENT_ROOT="$_OMP_ZSH_DELTA_ROOT"
          local -x _OMP_ZSH_TERM_ACK_FILE="$goal_ack_file"
          _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/goal.ts" "${goal_args[@]}"
          rc=$?
        else
          _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/goal.ts" "${goal_args[@]}"
          rc=$?
        fi
        if [[ -s "$state_file" ]]; then
          source "$state_file"
          export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
          _omp_zsh_daemon_sync_session_if_running
        fi
        if [[ -n "$goal_ack_file" ]]; then
          _omp_zsh_term_apply_ack "$goal_ack_file" "$OMP_ZSH_SESSION_ID"
          rm -f "$goal_ack_file"
        fi
        rm -f "$state_file"
        return $rc
        ;;
      clear)
        _omp_zsh_prune_stale_session || true
        local -a clr_args=(--active "$OMP_ZSH_SESSION_ID" --active-file "$OMP_ZSH_SESSION_FILE")
        [[ "$arg" == "-f" || "$arg" == "--force" ]] && clr_args+=(--force)
        _omp_zsh_daemon_with_lease_released bun "$cli" session-clear "${clr_args[@]}"
        return $?
        ;;
      copy|y)
        _omp_zsh_prune_stale_session || true
        local -a cp_args=(--active "$OMP_ZSH_SESSION_ID" --active-file "$OMP_ZSH_SESSION_FILE")
        [[ -n "$arg" ]] && cp_args+=(-- "$arg")
        bun "$cli" session-copy "${cp_args[@]}"
        return $?
        ;;
      export)
        _omp_zsh_prune_stale_session || true
        if [[ -z "$OMP_ZSH_SESSION_FILE" || ! -f "$OMP_ZSH_SESSION_FILE" ]]; then
          _omp_zsh_err "No active persisted session file to export."
          return 1
        fi
        if [[ "$arg" == "--themes"* ]]; then
          local rest_exp="${arg#--themes}"
          rest_exp="${rest_exp#"${rest_exp%%[![:space:]]*}"}"
          local -a exp_rpc=(export-themes --session "$OMP_ZSH_SESSION_ID")
          [[ -n "$rest_exp" ]] && exp_rpc+=(-- "$rest_exp")
          _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${exp_rpc[@]}"
          return $?
        fi
        if [[ -n "$arg" ]]; then
          local -a exp_parts=("${(Q)${(z)arg}[@]}")
          command omp --export "$OMP_ZSH_SESSION_FILE" "${exp_parts[@]}"
        else
          command omp --export "$OMP_ZSH_SESSION_FILE"
        fi
        return $?
        ;;
      share)
        _omp_zsh_prune_stale_session || true
        if [[ -z "$OMP_ZSH_SESSION_FILE" || ! -f "$OMP_ZSH_SESSION_FILE" ]]; then
          _omp_zsh_err "No active persisted session file to share."
          return 1
        fi
        if [[ -n "$arg" ]]; then
          local -a sh_parts=("${(Q)${(z)arg}[@]}")
          command omp share "$OMP_ZSH_SESSION_FILE" "${sh_parts[@]}"
        else
          command omp share "$OMP_ZSH_SESSION_FILE"
        fi
        return $?
        ;;
      dump)
        _omp_zsh_prune_stale_session || true
        local dsub="${arg%%[[:space:]]*}"
        local drest="${arg#"$dsub"}"
        drest="${drest#"${drest%%[![:space:]]*}"}"
        if [[ "$dsub" == "anon" || "$dsub" == "anonymize" ]]; then
          if [[ -z "$OMP_ZSH_SESSION_FILE" || ! -f "$OMP_ZSH_SESSION_FILE" ]]; then
            _omp_zsh_err "No active persisted session file to anonymize."
            return 1
          fi
          if [[ -n "$drest" ]]; then
            local -a an_parts=("${(Q)${(z)drest}[@]}")
            command omp anonymize "$OMP_ZSH_SESSION_FILE" "${an_parts[@]}"
          else
            command omp anonymize "$OMP_ZSH_SESSION_FILE"
          fi
          return $?
        fi
        local -a dmp_args=(--active "$OMP_ZSH_SESSION_ID" --active-file "$OMP_ZSH_SESSION_FILE")
        [[ "$dsub" == "all" || "$dsub" == "--all" ]] && dmp_args+=(--all)
        bun "$cli" session-dump "${dmp_args[@]}"
        return $?
        ;;
      usage|stats|cleanse)
        if [[ -n "$arg" ]]; then
          local -a pass_parts=("${(Q)${(z)arg}[@]}")
          command omp "$cmd" "${pass_parts[@]}"
        else
          command omp "$cmd"
        fi
        return $?
        ;;
      agent|a)
        local ag_sub="${arg%%[[:space:]]*}"
        local ag_rest="${arg#"$ag_sub"}"
        ag_rest="${ag_rest#"${ag_rest%%[![:space:]]*}"}"
        case "$ag_sub" in
          list|ls)
            bun "${_OMP_ZSH_DIR}/src/agents.ts" list --primary --cwd "$PWD" --active "${OMP_ZSH_AGENT:-}"
            return $?
            ;;
          cycle|next)
            state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-agent.XXXXXX") || return 1
            bun "${_OMP_ZSH_DIR}/src/agents.ts" cycle --cwd "$PWD" --active "${OMP_ZSH_AGENT:-}" --state-file "$state_file"
            rc=$?
            (( rc == 0 )) && _omp_zsh_apply_agent_state "$state_file"
            rm -f "$state_file"
            return $rc
            ;;
          new|create)
            if [[ -z "$ag_rest" ]]; then
              _omp_zsh_err "Usage: :agent new <name> [--user]"
              return 1
            fi
            local new_scope="project" new_name="$ag_rest"
            if [[ "$ag_rest" == *"--user"* ]]; then
              new_scope="user"
              new_name="${ag_rest//--user/}"
              new_name="${new_name#"${new_name%%[![:space:]]*}"}"
              new_name="${new_name%"${new_name##*[![:space:]]}"}"
            fi
            local created_path
            created_path=$(bun "${_OMP_ZSH_DIR}/src/agents.ts" scaffold "$new_name" --scope "$new_scope" --cwd "$PWD") || return $?
            if [[ -n "$created_path" && -f "$created_path" ]]; then
              local ed="${VISUAL:-${EDITOR:-vi}}"
              if [[ -o interactive ]]; then
                ${=ed} "$created_path" </dev/tty >/dev/tty
              else
                print -r -- "$created_path"
              fi
              _omp_zsh_refresh_agent_names
            fi
            return 0
            ;;
          *)
            state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-agent.XXXXXX") || return 1
            local -a sw_args=(switch --cwd "$PWD" --active "${OMP_ZSH_AGENT:-}" --prev "${OMP_ZSH_PREV_AGENT:-}" --state-file "$state_file")
            [[ -n "$arg" ]] && sw_args+=(-- "$arg")
            bun "${_OMP_ZSH_DIR}/src/agents.ts" "${sw_args[@]}"
            rc=$?
            (( rc == 0 )) && _omp_zsh_apply_agent_state "$state_file"
            rm -f "$state_file"
            return $rc
            ;;
        esac
        ;;
      agents|ag)
        local ags_sub="${arg%%[[:space:]]*}"
        if [[ -z "$arg" || "$ags_sub" == (ui|panel) ]]; then
          state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-agents.XXXXXX") || return 1
          bun "${_OMP_ZSH_DIR}/src/agents.ts" dashboard --cwd "$PWD" --active "${OMP_ZSH_AGENT:-}" --state-file "$state_file"
          rc=$?
          (( rc == 0 )) && _omp_zsh_apply_agent_state "$state_file"
          rm -f "$state_file"
          return $rc
        elif [[ "$ags_sub" == (list|ls) ]]; then
          bun "${_OMP_ZSH_DIR}/src/agents.ts" list --cwd "$PWD" --active "${OMP_ZSH_AGENT:-}"
          return $?
        else
          local -a ag_pass_parts=("${(Q)${(z)arg}[@]}")
          command omp agents "${ag_pass_parts[@]}"
          return $?
        fi
        ;;
      ps)
        if [[ -z "$arg" || "$arg" == (-a|--all) ]]; then
          local -a ps_ui_args=(ps --cwd "$PWD")
          [[ "$arg" == (-a|--all) ]] && ps_ui_args+=(--all)
          bun "${_OMP_ZSH_DIR}/src/agents.ts" "${ps_ui_args[@]}"
          return $?
        else
          local -a ps_pass_parts=("${(Q)${(z)arg}[@]}")
          command omp ps "${ps_pass_parts[@]}"
          return $?
        fi
        ;;
      hub|subagents)
        if [[ -n "$arg" ]] && _omp_zsh_daemon_is_running; then
          local -a sub_parts=("${(Q)${(z)arg}[@]}")
          bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" subagents --shell-pid "$$" -- "${sub_parts[@]}"
          return $?
        fi
        _omp_zsh_prune_stale_session || true
        if [[ -z "$arg" ]] && _omp_zsh_daemon_is_running; then
          bun "${_OMP_ZSH_DIR}/src/next/ops-center.ts" hub --shell-pid "$$" --cwd "$PWD" --session-file "${OMP_ZSH_SESSION_FILE:-}"
          return $?
        fi
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-hub.XXXXXX") || return 1
        bun "${_OMP_ZSH_DIR}/src/agents.ts" hub --session-file "${OMP_ZSH_SESSION_FILE:-}" --cwd "$PWD" --state-file "$state_file"
        rc=$?
        (( rc == 0 )) && _omp_zsh_apply_agent_state "$state_file"
        rm -f "$state_file"
        return $rc
        ;;
      jobs)
        local -a _job_parts=()
        [[ -n "$arg" ]] && _job_parts=("${(Q)${(z)arg}[@]}")
        bun "${_OMP_ZSH_DIR}/src/next/ops-center.ts" jobs --shell-pid "$$" --cwd "$PWD" -- "${_job_parts[@]}"
        return $?
        ;;
      vibe)
        if [[ "$arg" == "tui" ]]; then
          _omp_zsh_open_tui ""
          return $?
        fi
        _omp_zsh_dim "/vibe requires a persistent director process + TUI (no RPC hooks in omp yet). Run ':tui' (or ':vibe tui') then '/vibe'."
        return 0
        ;;
      tan)
        if [[ "$arg" == "tui" ]]; then
          _omp_zsh_open_tui ""
          return $?
        fi
        local -a _tan_parts=()
        [[ -n "$arg" ]] && _tan_parts=("${(Q)${(z)arg}[@]}")
        local -a _tan_flags=(--shell-pid "$$" --cwd "$PWD")
        [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && _tan_flags+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
        bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" tan "${_tan_flags[@]}" -- "${_tan_parts[@]}"
        return $?
        ;;
      git|g)
        local g_sub="${arg%%[[:space:]]*}"
        local g_rest="${arg#"$g_sub"}"
        g_rest="${g_rest#"${g_rest%%[![:space:]]*}"}"
        case "$g_sub" in
          ui|panel)
            _omp_zsh_open_omp_git "$g_rest"
            return $?
            ;;
          status|st)
            bun "${_OMP_ZSH_DIR}/src/git.ts" status \
              --cwd "$PWD" \
              --turn-tree "${OMP_ZSH_LAST_TURN_TREE:-}" \
              --turn-root "${OMP_ZSH_LAST_TURN_ROOT:-}" \
              --last-commit "${OMP_ZSH_LAST_COMMIT_SHA:-}"
            return $?
            ;;
          branch)
            local -a gb_args=(branch --cwd "$PWD")
            if [[ -n "$g_rest" ]]; then
              local -a gb_parts=("${(Q)${(z)g_rest}[@]}")
              gb_args+=(-- "${gb_parts[@]}")
            fi
            bun "${_OMP_ZSH_DIR}/src/git.ts" "${gb_args[@]}"
            return $?
            ;;
          stash)
            local -a gs_args=(stash --cwd "$PWD")
            if [[ -n "$g_rest" ]]; then
              local -a gs_parts=("${(Q)${(z)g_rest}[@]}")
              gs_args+=(-- "${gs_parts[@]}")
            fi
            bun "${_OMP_ZSH_DIR}/src/git.ts" "${gs_args[@]}"
            return $?
            ;;
          *)
            _omp_zsh_open_omp_git "$arg"
            return $?
            ;;
        esac
        ;;
      diff|d)
        local -a diff_args=(diff --cwd "$PWD" --turn-tree "${OMP_ZSH_LAST_TURN_TREE:-}" --turn-root "${OMP_ZSH_LAST_TURN_ROOT:-}")
        if [[ -n "$arg" ]]; then
          local -a d_parts=("${(Q)${(z)arg}[@]}")
          diff_args+=(-- "${d_parts[@]}")
        fi
        bun "${_OMP_ZSH_DIR}/src/git.ts" "${diff_args[@]}"
        return $?
        ;;
      gs)
        bun "${_OMP_ZSH_DIR}/src/git.ts" status \
          --cwd "$PWD" \
          --turn-tree "${OMP_ZSH_LAST_TURN_TREE:-}" \
          --turn-root "${OMP_ZSH_LAST_TURN_ROOT:-}" \
          --last-commit "${OMP_ZSH_LAST_COMMIT_SHA:-}"
        return $?
        ;;
      stash)
        local -a stash_args=(stash --cwd "$PWD")
        if [[ -n "$arg" ]]; then
          local -a st_parts=("${(Q)${(z)arg}[@]}")
          stash_args+=(-- "${st_parts[@]}")
        fi
        bun "${_OMP_ZSH_DIR}/src/git.ts" "${stash_args[@]}"
        return $?
        ;;
      gb)
        local -a br_args=(branch --cwd "$PWD")
        if [[ -n "$arg" ]]; then
          local -a br_parts=("${(Q)${(z)arg}[@]}")
          br_args+=(-- "${br_parts[@]}")
        fi
        bun "${_OMP_ZSH_DIR}/src/git.ts" "${br_args[@]}"
        return $?
        ;;
      wt|worktree)
        if [[ -n "$arg" ]]; then
          local -a wt_parts=("${(Q)${(z)arg}[@]}")
          command omp worktree "${wt_parts[@]}"
        else
          command omp worktree list
        fi
        return $?
        ;;
      commit|gc)
        local before_head after_head
        before_head=$(git rev-parse HEAD 2>/dev/null || true)
        if [[ -z "$arg" ]]; then
          command omp commit
          rc=$?
        elif [[ "$arg" == --amend* ]]; then
          local -a am_parts=("${(Q)${(z)arg}[@]}")
          command git commit "${am_parts[@]}"
          rc=$?
        elif [[ "$arg" == -* ]]; then
          local -a cm_parts=("${(Q)${(z)arg}[@]}")
          command omp commit "${cm_parts[@]}"
          rc=$?
        else
          command omp commit -c "$arg"
          rc=$?
        fi
        if (( rc == 0 )); then
          after_head=$(git rev-parse HEAD 2>/dev/null || true)
          if [[ -n "$after_head" && "$after_head" != "$before_head" ]]; then
            OMP_ZSH_LAST_COMMIT_SHA="$after_head"
          fi
        fi
        return $rc
        ;;
      commit-preview|cp)
        local -a cp_args=(commit-preview --cwd "$PWD")
        if [[ -n "$arg" ]]; then
          local -a cp_parts=("${(Q)${(z)arg}[@]}")
          local -a cp_pos=()
          local tok
          local i=1
          while (( i <= ${#cp_parts[@]} )); do
            tok="${cp_parts[i]}"
            case "$tok" in
              -s|--staged|-a|--all)
                cp_args+=("$tok")
                ;;
              -m|--model)
                if (( i + 1 <= ${#cp_parts[@]} )); then
                  (( i++ ))
                  cp_args+=(--model "${cp_parts[i]}")
                fi
                ;;
              *)
                cp_pos+=("$tok")
                ;;
            esac
            (( i++ ))
          done
          (( ${#cp_pos[@]} > 0 )) && cp_args+=(-- "${cp_pos[*]}")
        fi
        local cp_cmd
        cp_cmd=$(bun "${_OMP_ZSH_DIR}/src/git.ts" "${cp_args[@]}")
        rc=$?
        if (( rc == 0 )) && [[ -n "$cp_cmd" ]]; then
          if [[ -o interactive ]]; then
            print -z -- "$cp_cmd"
          else
            print -r -- "$cp_cmd"
          fi
        fi
        return $rc
        ;;
      undo|u)
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-undo.XXXXXX") || return 1
        local -a undo_args=(
          undo
          --cwd "$PWD"
          --last-commit "${OMP_ZSH_LAST_COMMIT_SHA:-}"
          --turn-tree "${OMP_ZSH_LAST_TURN_TREE:-}"
          --turn-root "${OMP_ZSH_LAST_TURN_ROOT:-}"
          --redo-tree "${OMP_ZSH_UNDO_REDO_TREE:-}"
          --redo-root "${OMP_ZSH_UNDO_REDO_ROOT:-}"
          --state-file "$state_file"
        )
        if [[ -n "$arg" ]]; then
          local -a u_parts=("${(Q)${(z)arg}[@]}")
          local -a u_pos=()
          local utok
          for utok in "${u_parts[@]}"; do
            case "$utok" in
              -y|--yes) undo_args+=("$utok") ;;
              *) u_pos+=("$utok") ;;
            esac
          done
          (( ${#u_pos[@]} > 0 )) && undo_args+=(-- "${u_pos[@]}")
        fi
        bun "${_OMP_ZSH_DIR}/src/git.ts" "${undo_args[@]}"
        rc=$?
        if (( rc == 0 )) && [[ -s "$state_file" ]]; then
          source "$state_file"
        fi
        rm -f "$state_file"
        return $rc
        ;;
      pin)
        _omp_zsh_prune_stale_session || true
        local -a pin_args=(--active "$OMP_ZSH_SESSION_ID")
        [[ -n "$arg" ]] && pin_args+=(-- "$arg")
        bun "$cli" session-pin "${pin_args[@]}"
        return $?
        ;;
      unpin)
        _omp_zsh_prune_stale_session || true
        local -a unpin_args=(--active "$OMP_ZSH_SESSION_ID")
        [[ -n "$arg" ]] && unpin_args+=(-- "$arg")
        bun "$cli" session-unpin "${unpin_args[@]}"
        return $?
        ;;
      info|i)
        _omp_zsh_print_info
        return 0
        ;;
      status|extensions|ex)
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-ext.XXXXXX") || return 1
        local -a ext_args=(extensions --cwd "$PWD" --state-file "$state_file")
        if [[ -n "$arg" ]]; then
          local -a ext_parts=("${(Q)${(z)arg}[@]}")
          ext_args+=(-- "${ext_parts[@]}")
        fi
        rc=0
        bun "${_OMP_ZSH_DIR}/src/omp-pickers.ts" "${ext_args[@]}" || rc=$?
        if (( rc == 0 )) && [[ -s "$state_file" ]]; then
          local OMP_ZSH_EXT_EDIT=""
          source "$state_file"
          if [[ -n "$OMP_ZSH_EXT_EDIT" && -f "$OMP_ZSH_EXT_EDIT" ]]; then
            local ed="${VISUAL:-${EDITOR:-vi}}"
            if [[ -o interactive ]]; then
              ${=ed} "$OMP_ZSH_EXT_EDIT" </dev/tty >/dev/tty
            else
              ${=ed} "$OMP_ZSH_EXT_EDIT"
            fi
            rc=$?
          fi
        fi
        rm -f -- "$state_file"
        return $rc
        ;;
      ctx)
        _omp_zsh_ctx_cmd "$arg"
        return $?
        ;;
      suggest|'?')
        if [[ -z "$arg" ]]; then
          _omp_zsh_err "Usage: :suggest <description> (alias: :?)"
          return 1
        fi
        local -a sug_args=(--cwd "$PWD")
        sug_args+=(-- "$arg")
        local suggested
        suggested=$(bun "${_OMP_ZSH_DIR}/src/suggest.ts" "${sug_args[@]}")
        rc=$?
        if (( rc == 0 )) && [[ -n "$suggested" ]]; then
          if [[ -o interactive ]]; then
            print -z -- "$suggested"
          else
            print -r -- "$suggested"
          fi
        fi
        return $rc
        ;;
      edit|ed)
        local tmp_base tmp_md
        tmp_base=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-edit.XXXXXX") || return 1
        tmp_md="${tmp_base}.md"
        mv -f "$tmp_base" "$tmp_md" || { rm -f "$tmp_base"; return 1; }
        if [[ -n "$arg" ]]; then
          print -r -- "$arg" > "$tmp_md"
        fi
        local ed="${VISUAL:-${EDITOR:-vi}}"
        if [[ -o interactive ]]; then
          ${=ed} "$tmp_md" </dev/tty >/dev/tty
        else
          ${=ed} "$tmp_md"
        fi
        rc=$?
        if (( rc == 0 )) && [[ -f "$tmp_md" ]]; then
          local content
          content=$(<"$tmp_md")
          content="${content%"${content##*[![:space:]]}"}"
          if [[ -n "$content" ]]; then
            if [[ -o interactive ]]; then
              print -z -- ": ${content}"
            else
              print -r -- ": ${content}"
            fi
          fi
        fi
        rm -f "$tmp_md"
        return $rc
        ;;
      build)
        if [[ -z "$arg" ]]; then
          _omp_zsh_switch_agent_by_name "build"
          return $?
        fi
        _omp_zsh_run_prompt --no-agent -- "$arg"
        return $?
        ;;
      ask|sage)
        if [[ -z "$arg" ]]; then
          _omp_zsh_switch_agent_by_name "ask"
          return $?
        fi
        _omp_zsh_run_prompt --no-agent -- "$arg" \
          --tools "read,grep,glob,web_search,lsp" \
          --append-system-prompt "Read-only Q&A mode: inspect code and docs to answer thoroughly without modifying files or executing mutating commands."
        return $?
        ;;
      plan|p)
        local plan_first="${arg%%[[:space:]]*}"
        local plan_rest="${arg#"$plan_first"}"
        plan_rest="${plan_rest#"${plan_rest%%[![:space:]]*}"}"
        case "${plan_first:l}" in
          show|edit|list|ls|save|approve|review)
            local _pw_sub="${plan_first:l}"
            [[ "$_pw_sub" == "ls" ]] && _pw_sub="list"
            local -a _pw_parts=()
            [[ -n "$plan_rest" ]] && _pw_parts=("${(Q)${(z)plan_rest}[@]}")
            bun "${_OMP_ZSH_DIR}/src/next/plan-workflow.ts" "$_pw_sub" \
              --cwd "$PWD" \
              --session "${OMP_ZSH_SESSION_ID:-}" \
              --session-file "${OMP_ZSH_SESSION_FILE:-}" \
              -- "${_pw_parts[@]}"
            return $?
            ;;
          deep)
            local -a _pw_parts=()
            [[ -n "$plan_rest" ]] && _pw_parts=("${(Q)${(z)plan_rest}[@]}")
            bun "${_OMP_ZSH_DIR}/src/next/plan-workflow.ts" ulw-plan \
              --cwd "$PWD" \
              --session "${OMP_ZSH_SESSION_ID:-}" \
              --session-file "${OMP_ZSH_SESSION_FILE:-}" \
              -- "${_pw_parts[@]}"
            return $?
            ;;
          execute|exec)
            _omp_zsh_dispatch "ulw-execute${plan_rest:+ ${plan_rest}}"
            return $?
            ;;
        esac
        local plan_model_flag="" plan_prompt=""
        if [[ -n "$arg" ]]; then
          local -a pl_parts=("${(Q)${(z)arg}[@]}")
          local -a pl_pos=()
          local pi=1 ptok
          while (( pi <= ${#pl_parts[@]} )); do
            ptok="${pl_parts[pi]}"
            if [[ "$ptok" == "--" ]]; then
              (( pi++ ))
              pl_pos+=("${pl_parts[pi,-1]}")
              break
            elif [[ "$ptok" == (-m|--model) ]] && (( pi + 1 <= ${#pl_parts[@]} )); then
              (( pi++ ))
              plan_model_flag="${pl_parts[pi]}"
            else
              pl_pos+=("$ptok")
            fi
            (( pi++ ))
          done
          plan_prompt="${pl_pos[*]}"
        fi
        if [[ -z "$plan_prompt" ]]; then
          if [[ -z "$plan_model_flag" ]]; then
            _omp_zsh_switch_agent_by_name "plan"
            return $?
          fi
          _omp_zsh_err "Usage: :plan [-m <model>] <prompt> | :plan [show|edit|list|save|review|approve|deep|execute]"
          return 1
        fi
        _omp_zsh_run_plan "$plan_model_flag" "$plan_prompt"
        rc=$?
        if (( rc == 0 )); then
          _omp_zsh_dim "Plan ready. Run ':ok' to implement, ':plan save <slug>' / ':plan edit' to persist & refine, or ':> implement the plan' for goal mode."
        fi
        return $rc
        ;;
      architect|arch)
        local arch_mode="two-step" arch_into="" arch_plan_model="" arch_prompt=""
        if [[ -n "$arg" ]]; then
          local -a ar_parts=("${(Q)${(z)arg}[@]}")
          local -a ar_pos=()
          local ai=1 atok
          while (( ai <= ${#ar_parts[@]} )); do
            atok="${ar_parts[ai]}"
            if [[ "$atok" == "--" ]]; then
              (( ai++ ))
              ar_pos+=("${ar_parts[ai,-1]}")
              break
            elif [[ "$atok" == (--yolo|--plan-yolo) ]]; then
              arch_mode="yolo"
            elif [[ "$atok" == --prewalk ]]; then
              arch_mode="prewalk"
            elif [[ "$atok" == (--into|--prewalk-into|--plan-yolo-into) ]] && (( ai + 1 <= ${#ar_parts[@]} )); then
              (( ai++ ))
              arch_into="${ar_parts[ai]}"
            elif [[ "$atok" == (-m|--model) ]] && (( ai + 1 <= ${#ar_parts[@]} )); then
              (( ai++ ))
              arch_plan_model="${ar_parts[ai]}"
            else
              ar_pos+=("$atok")
            fi
            (( ai++ ))
          done
          arch_prompt="${ar_pos[*]}"
        fi
        if [[ -z "$arch_prompt" ]]; then
          _omp_zsh_err "Usage: :architect [--yolo|--prewalk] [--into <model>] [-m <plan-model>] <prompt> (alias: :arch)"
          return 1
        fi
        if [[ "$arch_mode" == "yolo" ]]; then
          local -a yolo_args=(--plan-yolo)
          [[ -n "$arch_into" ]] && yolo_args+=(--plan-yolo-into "$arch_into")
          local y_plan="$arch_plan_model"
          [[ -z "$y_plan" ]] && y_plan=$(bun "$cli" config-role plan --cwd "$PWD" 2>/dev/null || true)
          [[ -n "$y_plan" ]] && yolo_args+=(--model "$y_plan")
          _omp_zsh_run_prompt -- "$arch_prompt" "${yolo_args[@]}"
          return $?
        elif [[ "$arch_mode" == "prewalk" ]]; then
          local -a pw_args=(--prewalk)
          [[ -n "$arch_into" ]] && pw_args+=(--prewalk-into "$arch_into")
          [[ -n "$arch_plan_model" ]] && pw_args+=(--model "$arch_plan_model")
          _omp_zsh_run_prompt -- "$arch_prompt" "${pw_args[@]}"
          return $?
        fi

        _omp_zsh_run_plan "$arch_plan_model" "$arch_prompt"
        rc=$?
        (( rc == 0 )) || return $rc

        local editor_label="${arch_into:-${OMP_ZSH_PLAN_RETURN_MODEL:-${OMP_ZSH_MODEL_OVERRIDE:-${OMP_ZSH_MODEL:-default}}}}"
        if [[ -t 0 && -t 2 ]] || [[ -r /dev/tty ]]; then
          local arch_ans=""
          print -rn -- $'\n'"Implement this plan on ${editor_label}? [y]es / [e]dit feedback / [N]o: " >&2
          read -r arch_ans </dev/tty || arch_ans=""
          case "${arch_ans:l}" in
            y|yes)
              local -a impl_args=()
              if [[ -n "$arch_into" ]]; then
                OMP_ZSH_PLAN_RETURN_MODEL=""
                impl_args+=(--model "$arch_into")
              fi
              _omp_zsh_run_prompt --no-agent -- "Implement the approved plan above." "${impl_args[@]}"
              return $?
              ;;
            e|edit)
              if [[ -o interactive ]]; then
                print -z -- ":plan "
              else
                _omp_zsh_dim "Run ':plan <feedback>' to refine the plan."
              fi
              return 0
              ;;
            *)
              _omp_zsh_dim "Plan kept in session. Run ':ok' when ready to implement."
              return 0
              ;;
          esac
        else
          _omp_zsh_dim "Plan kept in session. Run ':ok' when ready to implement."
          return 0
        fi
        ;;
      retry|r)
        _omp_zsh_prune_stale_session || true
        if [[ -z "$OMP_ZSH_SESSION_ID" ]]; then
          _omp_zsh_err "No active session in this shell to retry."
          return 1
        fi
        _omp_zsh_run_prompt --no-term-context "/retry"
        return $?
        ;;
      ok)
        local ok_prompt="Ok, please go ahead and make those changes."
        [[ -n "$arg" ]] && ok_prompt="${ok_prompt} ${arg}"
        _omp_zsh_run_prompt -- "$ok_prompt"
        return $?
        ;;
      init)
        local init_prompt="/init"
        [[ -n "$arg" ]] && init_prompt="/init ${arg}"
        _omp_zsh_run_prompt -- "$init_prompt"
        return $?
        ;;
      green)
        local green_prompt="/green"
        [[ -n "$arg" ]] && green_prompt="/green ${arg}"
        _omp_zsh_run_prompt -- "$green_prompt"
        return $?
        ;;
      autoresearch|ar)
        local ar_prompt="/autoresearch"
        [[ -n "$arg" ]] && ar_prompt="/autoresearch ${arg}"
        _omp_zsh_run_prompt -- "$ar_prompt"
        return $?
        ;;
      skill:*)
        local skill_name="${cmd#skill:}"
        if [[ -z "$skill_name" ]]; then
          _omp_zsh_err "Usage: :skill:<name> [args] (or :skill <name> [args], or :skills to pick)"
          return 1
        fi
        local skill_prompt="/skill:${skill_name}"
        [[ -n "$arg" ]] && skill_prompt="${skill_prompt} ${arg}"
        _omp_zsh_run_prompt -- "$skill_prompt"
        return $?
        ;;
      test|lint)
        _omp_zsh_run_check_cmd "$cmd" "$arg"
        return $?
        ;;
      run|'!')
        if [[ -z "$arg" ]]; then
          _omp_zsh_err "Usage: :run [-y] <command> (alias: :!<command>)"
          return 1
        fi
        _omp_zsh_prune_stale_session || true
        if [[ -z "$OMP_ZSH_SESSION_ID" ]]; then
          _omp_zsh_err "No active session in this shell. Start a session or :resume one first."
          return 1
        fi
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" bash --session "$OMP_ZSH_SESSION_ID" -- "$arg"
        return $?
        ;;
      paste)
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-paste.XXXXXX") || return 1
        local -a paste_args=(paste --state-file "$state_file")
        [[ -n "$arg" ]] && paste_args+=(-- "$arg")
        rc=0
        bun "${_OMP_ZSH_DIR}/src/local-cmd.ts" "${paste_args[@]}" || rc=$?
        if (( rc != 0 )); then
          rm -f -- "$state_file"
          return $rc
        fi
        local OMP_ZSH_PASTE_PROMPT="" OMP_ZSH_PASTE_CLEANUP="" OMP_ZSH_PASTE_SUMMARY=""
        [[ -s "$state_file" ]] && source "$state_file"
        rm -f -- "$state_file"
        if [[ -z "$OMP_ZSH_PASTE_PROMPT" ]]; then
          [[ -n "$OMP_ZSH_PASTE_CLEANUP" ]] && rm -f -- "$OMP_ZSH_PASTE_CLEANUP"
          return 1
        fi
        [[ -n "$OMP_ZSH_PASTE_SUMMARY" ]] && _omp_zsh_dim "${OMP_ZSH_PASTE_SUMMARY} → sending to omp…"
        _omp_zsh_run_prompt -- "$OMP_ZSH_PASTE_PROMPT" || rc=$?
        [[ -n "$OMP_ZSH_PASTE_CLEANUP" ]] && rm -f -- "$OMP_ZSH_PASTE_CLEANUP"
        return $rc
        ;;
      doctor)
        "${_OMP_ZSH_DIR}/bin/omp-zsh" doctor
        return $?
        ;;
      tools)
        _omp_zsh_prune_stale_session || true
        local -a tools_args=(tools)
        [[ -n "$OMP_ZSH_SESSION_ID" ]] && tools_args+=(--session "$OMP_ZSH_SESSION_ID")
        [[ -n "$arg" ]] && tools_args+=(-- "$arg")
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${tools_args[@]}"
        return $?
        ;;
      login)
        if [[ -n "$arg" ]]; then
          local -a login_parts=("${(Q)${(z)arg}[@]}")
          if [[ "${login_parts[1]}" == -* ]]; then
            command omp login "${login_parts[@]}"
          else
            bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" login -- "${login_parts[@]}"
          fi
        else
          bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" login
        fi
        return $?
        ;;
      logout)
        local -a logout_args=(logout)
        [[ -n "$arg" ]] && logout_args+=(-- "$arg")
        bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${logout_args[@]}"
        return $?
        ;;
      fast)
        local fmode="${arg:l}"
        case "$fmode" in
          "")
            if [[ "${OMP_ZSH_SERVICE_TIER:-}" == "priority" || "${OMP_ZSH_SERVICE_TIER:-}" == "ultrafast" ]]; then
              export OMP_ZSH_SERVICE_TIER=""
              _omp_zsh_dim "Fast mode: off (standard service tier)"
            else
              export OMP_ZSH_SERVICE_TIER="priority"
              _omp_zsh_dim "Fast mode: on (priority service tier ⚡)"
            fi
            ;;
          on|priority)
            export OMP_ZSH_SERVICE_TIER="priority"
            _omp_zsh_dim "Fast mode: on (priority service tier ⚡)"
            ;;
          ultra|ultrafast)
            export OMP_ZSH_SERVICE_TIER="ultrafast"
            _omp_zsh_dim "Fast mode: ultra (ultrafast service tier ⚡⚡)"
            ;;
          off|none|standard)
            export OMP_ZSH_SERVICE_TIER=""
            _omp_zsh_dim "Fast mode: off (standard service tier)"
            ;;
          status)
            case "${OMP_ZSH_SERVICE_TIER:-}" in
              priority) print -r -- "Fast mode: on (priority)" ;;
              ultrafast) print -r -- "Fast mode: ultra (ultrafast)" ;;
              flex) print -r -- "Fast mode: off (slow/flex tier active)" ;;
              *) print -r -- "Fast mode: off (standard)" ;;
            esac
            ;;
          *)
            _omp_zsh_err "Usage: :fast [on|ultra|off|status]"
            return 1
            ;;
        esac
        return 0
        ;;
      slow)
        local smode="${arg:l}"
        case "$smode" in
          "")
            if [[ "${OMP_ZSH_SERVICE_TIER:-}" == "flex" ]]; then
              export OMP_ZSH_SERVICE_TIER=""
              _omp_zsh_dim "Slow mode: off (standard service tier)"
            else
              export OMP_ZSH_SERVICE_TIER="flex"
              _omp_zsh_dim "Slow mode: on (flex service tier ▽)"
            fi
            ;;
          on|flex)
            export OMP_ZSH_SERVICE_TIER="flex"
            _omp_zsh_dim "Slow mode: on (flex service tier ▽)"
            ;;
          off|none|standard)
            export OMP_ZSH_SERVICE_TIER=""
            _omp_zsh_dim "Slow mode: off (standard service tier)"
            ;;
          status)
            case "${OMP_ZSH_SERVICE_TIER:-}" in
              flex) print -r -- "Slow mode: on (flex)" ;;
              priority|ultrafast) print -r -- "Slow mode: off (fast/${OMP_ZSH_SERVICE_TIER} tier active)" ;;
              *) print -r -- "Slow mode: off (standard)" ;;
            esac
            ;;
          *)
            _omp_zsh_err "Usage: :slow [on|off|status]"
            return 1
            ;;
        esac
        return 0
        ;;
      modelpreset|preset|mp)
        _omp_zsh_prune_stale_session || true
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-preset.XXXXXX") || return 1
        local -a mp_args=(modelpreset --cwd "$PWD" --state-file "$state_file")
        [[ -n "$OMP_ZSH_SESSION_ID" ]] && mp_args+=(--session "$OMP_ZSH_SESSION_ID")
        [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && mp_args+=(--override "$OMP_ZSH_MODEL_OVERRIDE")
        if [[ -n "$arg" ]]; then
          local -a mp_parts=("${(Q)${(z)arg}[@]}")
          mp_args+=(-- "${mp_parts[@]}")
        fi
        rc=0
        bun "${_OMP_ZSH_DIR}/src/omp-pickers.ts" "${mp_args[@]}" || rc=$?
        if (( rc == 0 )) && [[ -s "$state_file" ]]; then
          local OMP_ZSH_PRESET_ACTION="" OMP_ZSH_PRESET_NAME="" OMP_ZSH_CLEAR_OVERRIDE=""
          local OMP_ZSH_SET_OVERRIDE="" OMP_ZSH_NEXT_OVERRIDE=""
          source "$state_file"
          if [[ "$OMP_ZSH_SET_OVERRIDE" == "1" ]]; then
            export OMP_ZSH_MODEL_OVERRIDE="$OMP_ZSH_NEXT_OVERRIDE"
          elif [[ "$OMP_ZSH_CLEAR_OVERRIDE" == "1" ]]; then
            export OMP_ZSH_MODEL_OVERRIDE=""
          fi
          [[ -n "$OMP_ZSH_MODEL" ]] && export OMP_ZSH_MODEL
        fi
        rm -f -- "$state_file"
        return $rc
        ;;
      todo|td)
        _omp_zsh_prune_stale_session || true
        if [[ -z "$OMP_ZSH_SESSION_ID" ]]; then
          _omp_zsh_err "No active session in this shell. Start a session or :resume one first."
          return 1
        fi
        local -a todo_args=(todo --session "$OMP_ZSH_SESSION_ID")
        if [[ -n "$arg" ]]; then
          local -a todo_parts=("${(Q)${(z)arg}[@]}")
          todo_args+=(-- "${todo_parts[@]}")
        fi
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${todo_args[@]}"
        return $?
        ;;
      mcp)
        _omp_zsh_prune_stale_session || true
        local -a mcp_args=(mcp)
        [[ -n "$OMP_ZSH_SESSION_ID" ]] && mcp_args+=(--session "$OMP_ZSH_SESSION_ID")
        [[ -n "$arg" ]] && mcp_args+=(-- "$arg")
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${mcp_args[@]}"
        return $?
        ;;
      ssh)
        local -a ssh_args=(ssh)
        if [[ -n "$arg" ]]; then
          local -a ssh_parts=("${(Q)${(z)arg}[@]}")
          ssh_args+=(-- "${ssh_parts[@]}")
        fi
        bun "${_OMP_ZSH_DIR}/src/omp-pickers.ts" "${ssh_args[@]}"
        return $?
        ;;
      plugins|plugin|pl)
        local -a pl_args=(plugins)
        if [[ -n "$arg" ]]; then
          local -a pl_parts=("${(Q)${(z)arg}[@]}")
          pl_args+=(-- "${pl_parts[@]}")
        fi
        bun "${_OMP_ZSH_DIR}/src/omp-pickers.ts" "${pl_args[@]}"
        return $?
        ;;
      marketplace|mk)
        local -a mk_args=(marketplace)
        if [[ -n "$arg" ]]; then
          local -a mk_parts=("${(Q)${(z)arg}[@]}")
          mk_args+=(-- "${mk_parts[@]}")
        fi
        bun "${_OMP_ZSH_DIR}/src/omp-pickers.ts" "${mk_args[@]}"
        return $?
        ;;
      reload-plugins|rp)
        _omp_zsh_prune_stale_session || true
        local -a rp_args=(reload-plugins)
        [[ -n "$OMP_ZSH_SESSION_ID" ]] && rp_args+=(--session "$OMP_ZSH_SESSION_ID")
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${rp_args[@]}"
        return $?
        ;;
      skills|skill|sk)
        if [[ "$cmd" == "skill" && -n "$arg" ]]; then
          local sk_first="${arg%%[[:space:]]*}"
          local sk_rest="${arg#"$sk_first"}"
          sk_rest="${sk_rest#"${sk_rest%%[![:space:]]*}"}"
          if [[ "$sk_first" != (list|ls|installed|search|install|uninstall|update|info) && "$sk_first" != -* ]]; then
            local skill_prompt="/skill:${sk_first}"
            [[ -n "$sk_rest" ]] && skill_prompt="${skill_prompt} ${sk_rest}"
            _omp_zsh_run_prompt -- "$skill_prompt"
            return $?
          fi
        fi
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-skill.XXXXXX") || return 1
        local -a sk_args=(skills --cwd "$PWD" --state-file "$state_file")
        if [[ -n "$arg" ]]; then
          local -a sk_parts=("${(Q)${(z)arg}[@]}")
          sk_args+=(-- "${sk_parts[@]}")
        fi
        rc=0
        bun "${_OMP_ZSH_DIR}/src/omp-pickers.ts" "${sk_args[@]}" || rc=$?
        local OMP_ZSH_SKILL_RUN=""
        if (( rc == 0 )) && [[ -s "$state_file" ]]; then
          source "$state_file"
        fi
        rm -f -- "$state_file"
        if (( rc == 0 )) && [[ -n "$OMP_ZSH_SKILL_RUN" ]]; then
          _omp_zsh_run_prompt -- "$OMP_ZSH_SKILL_RUN"
          return $?
        fi
        return $rc
        ;;
      memory|mm)
        _omp_zsh_prune_stale_session || true
        local -a mem_args=(memory)
        [[ -n "$OMP_ZSH_SESSION_ID" ]] && mem_args+=(--session "$OMP_ZSH_SESSION_ID")
        [[ -n "$arg" ]] && mem_args+=(-- "$arg")
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${mem_args[@]}"
        return $?
        ;;
      move|mv)
        _omp_zsh_prune_stale_session || true
        if [[ -z "$OMP_ZSH_SESSION_ID" ]]; then
          _omp_zsh_err "No active session in this shell. Start a session or :resume one first."
          return 1
        fi
        local move_target="$arg"
        if [[ -z "$move_target" ]]; then
          if [[ -t 0 && -t 1 ]] && (( $+commands[fzf] )); then
            local move_pick_state
            move_pick_state=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-move-pick.XXXXXX") || return 1
            local -a mp_args=(move-dir --cwd "$PWD" --state-file "$move_pick_state")
            [[ -n "$OMP_ZSH_SESSION_FILE" && -f "$OMP_ZSH_SESSION_FILE" ]] && mp_args+=(--session-file "$OMP_ZSH_SESSION_FILE")
            bun "${_OMP_ZSH_DIR}/src/omp-pickers.ts" "${mp_args[@]}"
            rc=$?
            if (( rc == 0 )) && [[ -s "$move_pick_state" ]]; then
              local OMP_ZSH_MOVE_TARGET=""
              source "$move_pick_state"
              move_target="$OMP_ZSH_MOVE_TARGET"
            fi
            rm -f -- "$move_pick_state"
            (( rc == 0 )) || return $rc
            [[ -z "$move_target" ]] && return 0
          else
            _omp_zsh_err "Usage: :move <directory>"
            return 1
          fi
        fi
        if [[ "$move_target" == "~" ]]; then
          move_target="$HOME"
        elif [[ "$move_target" == "~/"* ]]; then
          move_target="${HOME}/${move_target#~/}"
        fi
        if [[ "$move_target" != /* ]]; then
          move_target="${PWD}/${move_target}"
        fi
        if [[ ! -d "$move_target" ]]; then
          _omp_zsh_err "Directory does not exist: ${move_target}"
          return 1
        fi
        move_target="${move_target:A}"
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-move.XXXXXX") || return 1
        rc=0
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" move --session "$OMP_ZSH_SESSION_ID" --state-file "$state_file" -- "$move_target" || rc=$?
        if (( rc == 0 )) && [[ -s "$state_file" ]]; then
          local OMP_ZSH_MOVED_CWD=""
          source "$state_file"
          [[ -n "$OMP_ZSH_SESSION_FILE" ]] && export OMP_ZSH_SESSION_FILE
          if [[ -n "$OMP_ZSH_MOVED_CWD" && -d "$OMP_ZSH_MOVED_CWD" ]]; then
            builtin cd -- "$OMP_ZSH_MOVED_CWD" 2>/dev/null && _omp_zsh_dim "Changed directory to ${PWD}"
          fi
          _omp_zsh_daemon_sync_session_if_running
        fi
        rm -f -- "$state_file"
        return $rc
        ;;
      add-dir|ad|remove-dir|rd|dirs)
        _omp_zsh_prune_stale_session || true
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-dirs.XXXXXX") || return 1
        local -a d_args=(dirs --state-file "$state_file" --cwd "$PWD")
        [[ -n "$OMP_ZSH_SESSION_ID" ]] && d_args+=(--session "$OMP_ZSH_SESSION_ID")
        [[ -n "$OMP_ZSH_SESSION_FILE" && -f "$OMP_ZSH_SESSION_FILE" ]] && d_args+=(--session-file "$OMP_ZSH_SESSION_FILE")
        local _omp_d
        for _omp_d in "${OMP_ZSH_EXTRA_DIRS[@]}"; do
          [[ -n "$_omp_d" ]] && d_args+=(--extra-dir "$_omp_d")
        done
        local d_sub="pick"
        [[ "$cmd" == (add-dir|ad) ]] && d_sub="add"
        [[ "$cmd" == (remove-dir|rd) ]] && d_sub="remove"
        d_args+=(-- "$d_sub")
        [[ -n "$arg" ]] && d_args+=("$arg")
        rc=0
        bun "${_OMP_ZSH_DIR}/src/omp-pickers.ts" "${d_args[@]}" || rc=$?
        if (( rc == 0 )) && [[ -s "$state_file" ]]; then
          local OMP_ZSH_DIRS_ACTION="" OMP_ZSH_DIRS_MSG="" OMP_ZSH_CD_TARGET=""
          source "$state_file"
          [[ -n "$OMP_ZSH_DIRS_MSG" ]] && _omp_zsh_dim "$OMP_ZSH_DIRS_MSG"
          if [[ -n "$OMP_ZSH_CD_TARGET" && -d "$OMP_ZSH_CD_TARGET" ]]; then
            builtin cd -- "$OMP_ZSH_CD_TARGET" 2>/dev/null && _omp_zsh_dim "Changed directory to ${PWD}"
          fi
        fi
        rm -f -- "$state_file"
        return $rc
        ;;
      forget-approvals|fa)
        _omp_zsh_prune_stale_session || true
        local -a fa_args=(forget-approvals)
        [[ -n "$OMP_ZSH_SESSION_ID" ]] && fa_args+=(--session "$OMP_ZSH_SESSION_ID")
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${fa_args[@]}"
        return $?
        ;;
      changelog|news)
        _omp_zsh_prune_stale_session || true
        local -a ch_args=(changelog)
        [[ -n "$OMP_ZSH_SESSION_ID" ]] && ch_args+=(--session "$OMP_ZSH_SESSION_ID")
        if [[ -n "$arg" ]]; then
          local -a ch_parts=("${(Q)${(z)arg}[@]}")
          ch_args+=(-- "${ch_parts[@]}")
        fi
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" "${ch_args[@]}"
        return $?
        ;;
      trace)
        _omp_zsh_prune_stale_session || true
        if [[ -z "$OMP_ZSH_SESSION_ID" ]]; then
          _omp_zsh_err "No active session in this shell. Start a session or :resume one first."
          return 1
        fi
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" trace --session "$OMP_ZSH_SESSION_ID"
        return $?
        ;;
      local)
        _omp_zsh_prune_stale_session || true
        if [[ -z "$OMP_ZSH_SESSION_FILE" || ! -f "$OMP_ZSH_SESSION_FILE" ]]; then
          _omp_zsh_err "No active persisted session in this shell."
          return 1
        fi
        local -a loc_args=(local --session-file "$OMP_ZSH_SESSION_FILE")
        [[ -n "$arg" ]] && loc_args+=(-- "$arg")
        local chosen_artifact
        rc=0
        chosen_artifact=$(bun "${_OMP_ZSH_DIR}/src/local-cmd.ts" "${loc_args[@]}") || rc=$?
        if (( rc == 0 )) && [[ -n "$chosen_artifact" ]]; then
          local ed="${VISUAL:-${EDITOR:-vi}}"
          if [[ -o interactive ]]; then
            ${=ed} "$chosen_artifact" </dev/tty >/dev/tty
          else
            ${=ed} "$chosen_artifact"
          fi
          return $?
        fi
        return $rc
        ;;
      browse|url|open)
        _omp_zsh_prune_stale_session || true
        local -a br_args=(browse)
        if [[ -n "$OMP_ZSH_SESSION_FILE" && -f "$OMP_ZSH_SESSION_FILE" ]]; then
          br_args+=(--session-file "$OMP_ZSH_SESSION_FILE")
        elif [[ "$arg" != http://* && "$arg" != https://* ]]; then
          _omp_zsh_err "No active persisted session in this shell (or pass a direct https:// URL)."
          return 1
        fi
        [[ -n "$arg" ]] && br_args+=(-- "$arg")
        bun "${_OMP_ZSH_DIR}/src/local-cmd.ts" "${br_args[@]}"
        return $?
        ;;
      fresh)
        _omp_zsh_prune_stale_session || true
        if [[ -z "$OMP_ZSH_SESSION_ID" ]]; then
          _omp_zsh_err "No active session in this shell. Start a session or :resume one first."
          return 1
        fi
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/rpc-cmd.ts" fresh --session "$OMP_ZSH_SESSION_ID"
        return $?
        ;;
      steer|st)
        bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" steer --shell-pid "$$" -- "$arg"
        return $?
        ;;
      queue|q|follow-up)
        bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" queue --shell-pid "$$" -- "$arg"
        return $?
        ;;
      abort)
        bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" abort --shell-pid "$$"
        return $?
        ;;
      stop|stop-continuation)
        bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" stop-all --shell-pid "$$" --cwd "$PWD" -- "$arg"
        return $?
        ;;
      watch|w)
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" watch --shell-pid "$$" --state-file "$state_file"
        rc=$?
        if [[ -s "$state_file" ]]; then
          source "$state_file"
          export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
        fi
        rm -f "$state_file"
        return $rc
        ;;
      approve|ap)
        bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" approve --shell-pid "$$"
        return $?
        ;;
      hud)
        local -a hud_parts=()
        [[ -n "$arg" ]] && hud_parts=("${(Q)${(z)arg}[@]}")
        bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" hud --shell-pid "$$" -- "${hud_parts[@]}"
        return $?
        ;;
      daemon)
        local d_sub="${arg%%[[:space:]]*}"
        [[ -z "$d_sub" ]] && d_sub="status"
        case "$d_sub" in
          restart)
            bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" stop --shell-pid "$$" --quiet || true
            bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" start --shell-pid "$$" --cwd "$PWD"
            return $?
            ;;
          start|ensure|stop|status)
            local -a d_extra=()
            local d_rest="${arg#"$d_sub"}"
            d_rest="${d_rest#"${d_rest%%[![:space:]]*}"}"
            [[ -n "$d_rest" ]] && d_extra=("${(Q)${(z)d_rest}[@]}")
            bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" "$d_sub" --shell-pid "$$" --cwd "$PWD" "${d_extra[@]}"
            return $?
            ;;
          *)
            _omp_zsh_err "Usage: :daemon [status|start|stop|restart]"
            return 1
            ;;
        esac
        ;;
      ulw|ultrawork)
        if [[ -z "$arg" ]]; then
          _omp_zsh_err "Usage: :ulw <task> (alias: :ultrawork)"
          return 1
        fi
        local _ulw_tmp_p _ulw_tmp_s _ulw_in_f
        _ulw_tmp_p=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-ulwp.XXXXXX") || return 1
        _ulw_tmp_s=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-ulws.XXXXXX") || { rm -f "$_ulw_tmp_p"; return 1; }
        _ulw_in_f=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-ulwi.XXXXXX") || { rm -f "$_ulw_tmp_p" "$_ulw_tmp_s"; return 1; }
        print -rn -- "$arg" > "$_ulw_in_f"
        local -a _ulw_flags=(evaluate --cwd "$PWD" --ultrawork --format sh --prompt-file "$_ulw_in_f" --out-prompt-file "$_ulw_tmp_p" --out-sys-file "$_ulw_tmp_s")
        [[ -n "${OMP_ZSH_MODEL_OVERRIDE:-}" ]] && _ulw_flags+=(--has-effort)
        local _ulw_out=""
        _ulw_out=$(bun "${_OMP_ZSH_DIR}/src/next/intent-gate.ts" "${_ulw_flags[@]}" 2>/dev/null) || true
        local _IG_ULTRAWORK=1 _IG_EFFORT="" _IG_REFS=0 _IG_HAS_SYS=0 _IG_KEYWORDS=""
        [[ -n "$_ulw_out" ]] && eval "$_ulw_out"
        local _ulw_prompt="$arg"
        [[ -s "$_ulw_tmp_p" ]] && _ulw_prompt="$(<"$_ulw_tmp_p")"
        local -a _ulw_extra=()
        [[ -s "$_ulw_tmp_s" ]] && _ulw_extra+=(--append-system-prompt "$(<"$_ulw_tmp_s")")
        if [[ -n "$_IG_EFFORT" && -z "${OMP_ZSH_MODEL_OVERRIDE:-}" ]]; then
          local _ulw_cur_m
          _ulw_cur_m=$(_omp_zsh_resolve_effective_model)
          [[ -n "$_ulw_cur_m" ]] && _ulw_extra+=(--model "${_ulw_cur_m%:*}:${_IG_EFFORT}")
        fi
        rm -f "$_ulw_tmp_p" "$_ulw_tmp_s" "$_ulw_in_f"
        _omp_zsh_dim "Ultrawork mode active${_IG_EFFORT:+ (effort=${_IG_EFFORT})}…"
        local -x OMP_ZSH_ORCH=1
        _omp_zsh_run_prompt -- "$_ulw_prompt" "${_ulw_extra[@]}"
        return $?
        ;;
      ulw-plan|uplan)
        local -a _up_parts=()
        [[ -n "$arg" ]] && _up_parts=("${(Q)${(z)arg}[@]}")
        if (( ${#_up_parts[@]} == 0 )); then
          _omp_zsh_err "Usage: :ulw-plan [--slug <name>] [-m <model>] [--fast] [--no-review] <topic>"
          return 1
        fi
        bun "${_OMP_ZSH_DIR}/src/next/plan-workflow.ts" ulw-plan \
          --cwd "$PWD" \
          --session "${OMP_ZSH_SESSION_ID:-}" \
          --session-file "${OMP_ZSH_SESSION_FILE:-}" \
          -- "${_up_parts[@]}"
        return $?
        ;;
      ulw-execute|uexec|start-work)
        _omp_zsh_prune_stale_session || true
        local -a _ue_parts=() _ue_pass=()
        [[ -n "$arg" ]] && _ue_parts=("${(Q)${(z)arg}[@]}")
        local _ue_bg=0 _utok
        for _utok in "${_ue_parts[@]}"; do
          if [[ "$_utok" == (--bg|--background) ]]; then
            _ue_bg=1
          else
            _ue_pass+=("$_utok")
          fi
        done
        if (( _ue_bg )); then
          local -a _bg_flags=(--shell-pid "$$" --cwd "$PWD")
          [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && _bg_flags+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
          bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" orch-start "${_bg_flags[@]}" -- ulw-execute "${_ue_pass[@]}"
          return $?
        fi
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        local -a _ue_flags=(execute --cwd "$PWD" --state-file "$state_file")
        [[ -n "$OMP_ZSH_SESSION_ID" ]] && _ue_flags+=(--session "$OMP_ZSH_SESSION_ID")
        [[ -n "$OMP_ZSH_SESSION_FILE" ]] && _ue_flags+=(--session-file "$OMP_ZSH_SESSION_FILE")
        [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && _ue_flags+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/next/orchestrator.ts" "${_ue_flags[@]}" -- "${_ue_pass[@]}"
        rc=$?
        if [[ -s "$state_file" ]]; then
          source "$state_file"
          export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
          _omp_zsh_daemon_sync_session_if_running
        fi
        rm -f "$state_file"
        return $rc
        ;;
      ralph|loop)
        _omp_zsh_prune_stale_session || true
        local -a _rp_parts=() _rp_pass=()
        [[ -n "$arg" ]] && _rp_parts=("${(Q)${(z)arg}[@]}")
        local _rp_bg=0 _rtok
        for _rtok in "${_rp_parts[@]}"; do
          if [[ "$_rtok" == (--bg|--background) ]]; then
            _rp_bg=1
          else
            _rp_pass+=("$_rtok")
          fi
        done
        if (( ${#_rp_pass[@]} == 0 )); then
          _omp_zsh_err "Usage: :ralph [--promise <TEXT>] [--max <N>] [--verify-gate] [--qa] [--check <cmd>] [--bg] <task>"
          return 1
        fi
        if (( _rp_bg )); then
          local -a _bg_flags=(--shell-pid "$$" --cwd "$PWD")
          [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && _bg_flags+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
          bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" orch-start "${_bg_flags[@]}" -- ralph "${_rp_pass[@]}"
          return $?
        fi
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        local -a _rp_flags=(ralph --cwd "$PWD" --state-file "$state_file")
        [[ -n "$OMP_ZSH_SESSION_ID" ]] && _rp_flags+=(--session "$OMP_ZSH_SESSION_ID")
        [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && _rp_flags+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/next/orchestrator.ts" "${_rp_flags[@]}" -- "${_rp_pass[@]}"
        rc=$?
        if [[ -s "$state_file" ]]; then
          source "$state_file"
          export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
          _omp_zsh_daemon_sync_session_if_running
        fi
        rm -f "$state_file"
        return $rc
        ;;
      boulder|bd)
        local -a _bd_parts=()
        [[ -n "$arg" ]] && _bd_parts=("${(Q)${(z)arg}[@]}")
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        local -a _bd_flags=(boulder --cwd "$PWD" --state-file "$state_file")
        [[ -n "$OMP_ZSH_SESSION_ID" ]] && _bd_flags+=(--session "$OMP_ZSH_SESSION_ID")
        [[ -n "$OMP_ZSH_SESSION_FILE" ]] && _bd_flags+=(--session-file "$OMP_ZSH_SESSION_FILE")
        [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && _bd_flags+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
        _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/next/orchestrator.ts" "${_bd_flags[@]}" -- "${_bd_parts[@]}"
        rc=$?
        if [[ -s "$state_file" ]]; then
          source "$state_file"
          export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
          _omp_zsh_daemon_sync_session_if_running
        fi
        rm -f "$state_file"
        return $rc
        ;;
      verify|vg)
        local -a _vg_parts=()
        [[ -n "$arg" ]] && _vg_parts=("${(Q)${(z)arg}[@]}")
        local -a _vg_flags=(--cwd "$PWD")
        [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && _vg_flags+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
        bun "${_OMP_ZSH_DIR}/src/next/verify-gate.ts" "${_vg_flags[@]}" -- "${_vg_parts[@]}"
        return $?
        ;;
      ops)
        local -a _ops_parts=()
        [[ -n "$arg" ]] && _ops_parts=("${(Q)${(z)arg}[@]}")
        bun "${_OMP_ZSH_DIR}/src/next/ops-center.ts" ops --shell-pid "$$" --cwd "$PWD" --session-file "${OMP_ZSH_SESSION_FILE:-}" -- "${_ops_parts[@]}"
        return $?
        ;;
      stash-prompt)
        local _sp_sub="${arg%%[[:space:]]*}"
        case "${_sp_sub:l}" in
          ""|list|ls)
            if (( ${#_OMP_ZSH_PROMPT_STASH[@]} == 0 )); then
              _omp_zsh_dim "Prompt stash is empty (press Alt-S to stash current buffer)."
            else
              local _si=1
              for (( _si = ${#_OMP_ZSH_PROMPT_STASH[@]}; _si >= 1; _si-- )); do
                print -r -- "  #${_si}: ${_OMP_ZSH_PROMPT_STASH[_si]//$'\n'/ ⏎ }"
              done
            fi
            return 0
            ;;
          pop)
            if (( ${#_OMP_ZSH_PROMPT_STASH[@]} == 0 )); then
              _omp_zsh_dim "Prompt stash is empty."
              return 0
            fi
            local _popped="${_OMP_ZSH_PROMPT_STASH[-1]}"
            _OMP_ZSH_PROMPT_STASH[-1]=()
            print -rz -- "$_popped"
            return 0
            ;;
          clear)
            _OMP_ZSH_PROMPT_STASH=()
            _omp_zsh_dim "Cleared prompt stash."
            return 0
            ;;
          push)
            local _p_body="${arg#push}"
            _p_body="${_p_body#"${_p_body%%[![:space:]]*}"}"
            if [[ -z "$_p_body" ]]; then
              _omp_zsh_err "Usage: :stash-prompt [push <text>|pop|list|clear] (or Alt-S)"
              return 1
            fi
            _OMP_ZSH_PROMPT_STASH+=("$_p_body")
            _omp_zsh_dim "Stashed prompt (#${#_OMP_ZSH_PROMPT_STASH[@]})."
            return 0
            ;;
          *)
            _OMP_ZSH_PROMPT_STASH+=("$arg")
            _omp_zsh_dim "Stashed prompt (#${#_OMP_ZSH_PROMPT_STASH[@]})."
            return 0
            ;;
        esac
        ;;
      help|h)
        _omp_zsh_print_help
        return 0
        ;;
      *)
        if [[ "$raw_cmd" == /* ]]; then
          _omp_zsh_err "Unknown omp-zsh command: :${raw_cmd} (use ':${raw_cmd#/}' for omp-zsh commands, or ': ${raw_cmd}' for omp slash prompts)"
          return 1
        fi
        _omp_zsh_run_oneshot_agent "$cmd" "$arg"
        rc=$?
        if (( rc != 2 )); then
          return $rc
        fi
        _omp_zsh_err "Unknown omp-zsh command: :${raw_cmd} (try :help)"
        return 1
        ;;
    esac
  fi

  local prompt="${body#"${body%%[![:space:]]*}"}"
  [[ -z "$prompt" ]] && return 0
  _omp_zsh_run_prompt -- "$prompt"
  return $?
}

typeset -g _OMP_ZSH_PENDING_RAW=""
typeset -g _OMP_ZSH_SAVED_PROMPT=""
typeset -g _OMP_ZSH_SAVED_RPROMPT=""
typeset -g _OMP_ZSH_HIDE_PROMPT=0

_omp_zsh_term_preexec() {
  [[ "${OMP_ZSH_TERM_CONTEXT:-1}" != "1" ]] && return 0
  local raw="$1"
  [[ -z "$raw" || "$raw" == "_omp_zsh_exec_pending"* || "$raw" == *"_omp_zsh_pipe_dispatch"* ]] && return 0
  if _omp_zsh_term_is_sensitive "$raw"; then
    _OMP_ZSH_TERM_PENDING_CMD=""
    return 0
  fi
  if _omp_zsh_term_is_noisy "$raw" 1; then
    _OMP_ZSH_TERM_PENDING_CMD=""
    return 0
  fi
  _OMP_ZSH_TERM_PENDING_CMD="$raw"
  _OMP_ZSH_TERM_PENDING_CWD="$PWD"
  _OMP_ZSH_TERM_PENDING_ROOT="$(_omp_zsh_find_repo_root "$PWD")"
  _OMP_ZSH_TERM_PENDING_TS="$(_omp_zsh_now_epoch)"
}

_omp_zsh_osc133_enabled() {
  case "${OMP_ZSH_OSC133:-auto}" in
    off|0|false)
      return 1
      ;;
    on|1|true)
      [[ -t 1 ]]
      return $?
      ;;
    auto|*)
      [[ -t 1 ]] || return 1
      if [[ -n "${GHOSTTY_RESOURCES_DIR:-}" || -n "${WEZTERM_PANE:-}" || -n "${KITTY_WINDOW_ID:-}" || -n "${WT_SESSION:-}" || -n "${VSCODE_INJECTION:-}" ]]; then
        return 0
      fi
      case "${TERM_PROGRAM:-}" in
        WezTerm|ghostty|iTerm.app|vscode|Apple_Terminal|rio|WarpTerminal)
          return 0
          ;;
      esac
      case "${TERM:-}" in
        xterm-kitty|xterm-ghostty|wezterm*)
          return 0
          ;;
      esac
      return 1
      ;;
  esac
}

_omp_zsh_precmd() {
  local _omp_last_exit=$?
  (( $+functions[_omp_zsh_orig_main_paint] )) || _omp_zsh_install_highlighter
  _omp_zsh_refresh_agent_names
  if [[ -n "$_OMP_ZSH_TERM_PENDING_CMD" ]]; then
    local _pcmd="$_OMP_ZSH_TERM_PENDING_CMD"
    local _pcwd="$_OMP_ZSH_TERM_PENDING_CWD"
    local _proot="$_OMP_ZSH_TERM_PENDING_ROOT"
    local _pts="$_OMP_ZSH_TERM_PENDING_TS"
    _OMP_ZSH_TERM_PENDING_CMD=""
    _OMP_ZSH_TERM_PENDING_CWD=""
    _OMP_ZSH_TERM_PENDING_ROOT=""
    _OMP_ZSH_TERM_PENDING_TS=""
    if [[ "${OMP_ZSH_TERM_CONTEXT:-1}" == "1" ]] && ! _omp_zsh_term_is_noisy "$_pcmd" "$_omp_last_exit"; then
      (( _OMP_ZSH_TERM_SEQ++ ))
      _OMP_ZSH_TERM_SEQS+=("$_OMP_ZSH_TERM_SEQ")
      _OMP_ZSH_TERM_COMMANDS+=("$_pcmd")
      _OMP_ZSH_TERM_EXIT_CODES+=("$_omp_last_exit")
      _OMP_ZSH_TERM_CWDS+=("$_pcwd")
      _OMP_ZSH_TERM_ROOTS+=("$_proot")
      _OMP_ZSH_TERM_TIMESTAMPS+=("$_pts")
      local _buf_max="${OMP_ZSH_TERM_BUFFER_SIZE:-20}"
      while (( ${#_OMP_ZSH_TERM_COMMANDS[@]} > _buf_max )); do
        shift _OMP_ZSH_TERM_SEQS
        shift _OMP_ZSH_TERM_COMMANDS
        shift _OMP_ZSH_TERM_EXIT_CODES
        shift _OMP_ZSH_TERM_CWDS
        shift _OMP_ZSH_TERM_ROOTS
        shift _OMP_ZSH_TERM_TIMESTAMPS
      done
    fi
  fi
  if (( _OMP_ZSH_HIDE_PROMPT )); then
    PROMPT="$_OMP_ZSH_SAVED_PROMPT"
    RPROMPT="$_OMP_ZSH_SAVED_RPROMPT"
    _OMP_ZSH_HIDE_PROMPT=0
  fi
  if [[ -n "$_OMP_ZSH_PENDING_RAW" ]]; then
    _OMP_ZSH_PENDING_RAW=""
  fi
}

_omp_zsh_zshaddhistory() {
  [[ "$1" == "_omp_zsh_exec_pending"* || "$1" == *"_omp_zsh_pipe_dispatch"* ]] && return 1
  return 0
}

_omp_zsh_exec_pending() {
  if (( _OMP_ZSH_HIDE_PROMPT )); then
    # Erase the single transient synthetic command line left by `zle .accept-line`
    [[ -t 1 && "${TERM:-}" != "dumb" ]] && print -rn -- $'\e[1A\r\e[2K'
    PROMPT="$_OMP_ZSH_SAVED_PROMPT"
    RPROMPT="$_OMP_ZSH_SAVED_RPROMPT"
    _OMP_ZSH_HIDE_PROMPT=0
  fi
  local raw="$_OMP_ZSH_PENDING_RAW"
  _OMP_ZSH_PENDING_RAW=""
  [[ -z "$raw" ]] && return 0
  local _omp_osc=0
  _omp_zsh_osc133_enabled && _omp_osc=1
  (( _omp_osc )) && print -rn -- $'\e]133;C\a'
  _omp_zsh_dispatch "$raw"
  local _omp_rc=$?
  (( _omp_osc )) && print -rn -- $'\e]133;D;'${_omp_rc}$'\a'
  return $_omp_rc
}

# Run before prompt_starship_precmd so Starship sees updated session model/duration and true $?
preexec_functions=("${(@)preexec_functions:#_omp_zsh_term_preexec}" _omp_zsh_term_preexec)
precmd_functions=(_omp_zsh_precmd "${(@)precmd_functions:#_omp_zsh_precmd}")
zshaddhistory_functions=(_omp_zsh_zshaddhistory "${(@)zshaddhistory_functions:#_omp_zsh_zshaddhistory}")
zshexit_functions=(_omp_zsh_daemon_zshexit "${(@)zshexit_functions:#_omp_zsh_daemon_zshexit}")

_omp_zsh_store_paste_text() {
  emulate -L zsh
  local text="$1"
  (( _OMP_ZSH_PASTE_SEQ++ ))
  local id="$_OMP_ZSH_PASTE_SEQ"
  _OMP_ZSH_PASTE_STORE[$id]="$text"
  # Retain the 20 most recent paste bodies so Up-arrow recall can re-expand them
  if (( ${#_OMP_ZSH_PASTE_STORE} > 20 )); then
    local -i min_keep=$(( _OMP_ZSH_PASTE_SEQ - 19 ))
    local k
    for k in "${(@k)_OMP_ZSH_PASTE_STORE}"; do
      (( k < min_keep )) && unset "_OMP_ZSH_PASTE_STORE[$k]"
    done
  fi
  local -a _lines=("${(@ps:\n:)text}")
  local -i line_count=${#_lines} char_count=${#text}
  local -i line_thresh="${OMP_ZSH_PASTE_COLLAPSE_LINES:-6}"
  if (( line_thresh > 0 && line_count >= line_thresh )); then
    REPLY="[Paste #${id}, +${line_count} lines]"
  else
    REPLY="[Paste #${id}, ${char_count} chars]"
  fi
}

_omp_zsh_expand_paste_markers() {
  emulate -L zsh
  local text="$1"
  if (( ${#_OMP_ZSH_PASTE_STORE} == 0 )) || [[ "$text" != *'[Paste #'* ]]; then
    REPLY="$text"
    return 0
  fi
  local out="" rest="$text" pid
  local pat='\[Paste #([0-9]+)(, (\+[0-9]+ lines|[0-9]+ chars))?\]'
  while [[ "$rest" =~ $pat ]]; do
    (( MBEGIN > 1 )) && out+="${rest[1,MBEGIN-1]}"
    pid="${match[1]}"
    if (( ${+_OMP_ZSH_PASTE_STORE[$pid]} )); then
      out+="${_OMP_ZSH_PASTE_STORE[$pid]}"
    else
      out+="$MATCH"
    fi
    rest="${rest[MEND+1,-1]}"
  done
  out+="$rest"
  REPLY="$out"
}

typeset -g _OMP_ZSH_PIPE_LHS=""
typeset -g _OMP_ZSH_PIPE_OP=""
typeset -g _OMP_ZSH_PIPE_RHS=""
typeset -gi _OMP_ZSH_PIPE_RHS_POS=0

_omp_zsh_find_pipe_prompt() {
  emulate -L zsh
  setopt localoptions extendedglob
  local buf="$1"
  _OMP_ZSH_PIPE_LHS=""
  _OMP_ZSH_PIPE_OP=""
  _OMP_ZSH_PIPE_RHS=""
  _OMP_ZSH_PIPE_RHS_POS=0

  [[ "$buf" == *'|'* ]] || return 1
  [[ "$buf" == :* ]] && return 1

  local -i i=1 len=${#buf} in_sq=0 in_dq=0 escaped=0 paren_depth=0 pipe_pos=0 op_len=0
  local ch next_ch
  while (( i <= len )); do
    ch="${buf[i]}"
    if (( escaped )); then
      escaped=0
      (( i++ ))
      continue
    fi
    if (( in_sq )); then
      [[ "$ch" == "'" ]] && in_sq=0
      (( i++ ))
      continue
    fi
    if [[ "$ch" == "\\" ]]; then
      escaped=1
      (( i++ ))
      continue
    fi
    if (( in_dq )); then
      [[ "$ch" == '"' ]] && in_dq=0
      (( i++ ))
      continue
    fi
    case "$ch" in
      "'") in_sq=1 ;;
      '"') in_dq=1 ;;
      '(') (( paren_depth++ )) ;;
      ')') (( paren_depth > 0 )) && (( paren_depth-- )) ;;
      '|')
        if (( paren_depth == 0 )); then
          next_ch="${buf[i+1]:-}"
          if [[ "$next_ch" == '|' ]]; then
            (( i += 2 ))
            continue
          elif [[ "$next_ch" == '&' ]]; then
            pipe_pos=$i
            op_len=2
            (( i += 2 ))
            continue
          else
            pipe_pos=$i
            op_len=1
          fi
        fi
        ;;
    esac
    (( i++ ))
  done

  (( pipe_pos > 1 )) || return 1
  local lhs="${buf[1,pipe_pos-1]}"
  local lhs_trim="${lhs#"${lhs%%[![:space:]]*}"}"
  [[ -n "$lhs_trim" ]] || return 1

  local -i rhs_i=$(( pipe_pos + op_len ))
  while (( rhs_i <= len )) && [[ "${buf[rhs_i]}" == [[:space:]] ]]; do
    (( rhs_i++ ))
  done
  (( rhs_i <= len )) || return 1
  [[ "${buf[rhs_i]}" == ':' ]] || return 1

  local rhs="${buf[rhs_i,-1]}"
  local body="${rhs#:}"
  local body_trim="${body#"${body%%[![:space:]]*}"}"
  # Never intercept bare `cmd | :` (POSIX null sink)
  [[ -n "$body_trim" ]] || return 1

  # Match `: <prompt>` (space after `:`) OR known prompt-accepting meta-commands
  if [[ "$body" != [[:space:]]* ]]; then
    local rcmd
    case "${body[1]}" in
      '>'|';'|'?') rcmd="${body[1]}" ;;
      *) rcmd="${body%%[[:space:]]*}" ;;
    esac
    case "$rcmd" in
      1|once|oneshot|0|tmp|temp|ephemeral|ask|sage|plan|p|architect|arch|new|n|btw|';'|goal|'>'|steer|st|queue|q|follow-up|suggest|'?')
        ;;
      *)
        return 1
        ;;
    esac
  fi

  _OMP_ZSH_PIPE_LHS="$lhs"
  _OMP_ZSH_PIPE_OP="${buf[pipe_pos,pipe_pos+op_len-1]}"
  _OMP_ZSH_PIPE_RHS="$rhs"
  _OMP_ZSH_PIPE_RHS_POS=$rhs_i
  return 0
}

_omp_zsh_pipe_dispatch() {
  local rhs="$1"
  local piped_block=""
  if [[ ! -t 0 ]]; then
    piped_block=$(bun "${_OMP_ZSH_DIR}/src/next/scrollback.ts" sanitize-pipe)
  fi
  local combined="$rhs"
  if [[ -n "$piped_block" ]]; then
    combined="${rhs}"$'\n\n'"${piped_block}"
  fi
  if (: </dev/tty) 2>/dev/null; then
    _omp_zsh_dispatch "$combined" </dev/tty
  else
    _omp_zsh_dispatch "$combined"
  fi
}

_omp_zsh_accept_line() {
  if [[ "$CONTEXT" == start && "$BUFFER" == :* ]]; then
    local raw="$BUFFER"
    local body="${raw#:}"
    # Trailing unescaped `\` + Enter inserts a newline inside `:` prompts (except `:run` / `:!`)
    if [[ "$body" != ('!'*|run[[:space:]]*) ]]; then
      local _bs_rest="${LBUFFER##*[^\\]}"
      if (( ${#_bs_rest} % 2 == 1 )); then
        LBUFFER="${LBUFFER%\\}"$'\n'
        return 0
      fi
    fi
    local trimmed="${body#"${body%%[![:space:]]*}"}"
    if [[ -n "$trimmed" ]]; then
      # Save the compact `: ...` line to history instead of the synthetic runner command
      print -s -- "$raw" 2>/dev/null
      local REPLY=""
      _omp_zsh_expand_paste_markers "$raw"
      # Commit `: ...` visually, exit ZLE, and execute as a real command so `$?` and Starship update accurately
      _OMP_ZSH_PENDING_RAW="$REPLY"
      _OMP_ZSH_SAVED_PROMPT="$PROMPT"
      _OMP_ZSH_SAVED_RPROMPT="$RPROMPT"
      _OMP_ZSH_HIDE_PROMPT=1
      POSTDISPLAY=""
      zle -R
      zle -I
      PROMPT=""
      RPROMPT=""
      BUFFER="_omp_zsh_exec_pending"
      CURSOR=0
      zle .accept-line
      return 0
    fi
  elif [[ "$CONTEXT" == start ]] && _omp_zsh_find_pipe_prompt "$BUFFER"; then
    local raw="$BUFFER"
    print -s -- "$raw" 2>/dev/null
    local REPLY=""
    _omp_zsh_expand_paste_markers "$_OMP_ZSH_PIPE_RHS"
    POSTDISPLAY=""
    zle -R
    BUFFER="${_OMP_ZSH_PIPE_LHS}${_OMP_ZSH_PIPE_OP} _omp_zsh_pipe_dispatch ${(q)REPLY}"
    CURSOR=${#BUFFER}
    zle .accept-line
    return 0
  fi
  zle .accept-line
}

_omp_zsh_complete_commands_list() {
  print -r -- $'1\tOneshot in a new saved session without switching (aliases: :once, :oneshot)'
  print -r -- $'once\tOneshot in a new saved session without switching (alias: :1)'
  print -r -- $'0\tEphemeral oneshot with --no-session, nothing saved (aliases: :tmp, :ephemeral)'
  print -r -- $'tmp\tEphemeral oneshot with --no-session, nothing saved (alias: :0)'
  print -r -- $'ask\tRead-only Q&A mode without modifying files (alias: :sage)'
  print -r -- $'plan\tRead-only implementation plan using modelRoles.plan (restores model on :ok; alias: :p)'
  print -r -- $'architect\t2-step plan -> [y/e/N] -> implement (--yolo, --prewalk, --into; alias: :arch)'
  print -r -- $'suggest\tGenerate a runnable Zsh command into your prompt buffer (alias: :?[desc])'
  print -r -- $'edit\tCompose a multiline prompt in $VISUAL/$EDITOR (alias: :ed)'
  print -r -- $'retry\tRetry the last turn in the active session (alias: :r)'
  print -r -- $'ok\tSend a quick go-ahead prompt'
  print -r -- $'init\tGenerate AGENTS.md for current codebase (/init)'
  print -r -- $'green\tIterate on CI failures until branch is green (/green)'
  print -r -- $'autoresearch\tAutonomous optimization loop (/autoresearch [goal|off|clear]; alias: :ar)'
  print -r -- $'test\tRun tests locally; send failures to omp'
  print -r -- $'lint\tRun lint locally; send failures to omp'
  print -r -- $'run\tRun in the active session without a model turn (alias: :!)'
  print -r -- $'paste\tSend clipboard image or text with an optional prompt'
  print -r -- $'model\tSwitch model or open interactive model picker (aliases: :m, :switch)'
  print -r -- $'models\tList configured models (add --all for full catalog)'
  print -r -- $'config-model\tPersist default model globally or per-project (alias: :cm)'
  print -r -- $'modelpreset\tInteractive fzf model presets (list|save|switch|delete; aliases: :preset, :mp)'
  print -r -- $'effort\tShow or set thinking effort level (alias: :ef)'
  print -r -- $'fast\tToggle fast/priority service tier (on|ultra|off|status)'
  print -r -- $'slow\tToggle slow/flex service tier (on|off|status)'
  print -r -- $'settings\tBrowse native omp categories and shell-only omp-zsh preferences (alias: :se)'
  print -r -- $'config\tInspect resolved settings or get/set/reset a setting (alias: :cf)'
  print -r -- $'config-edit\tOpen global omp config in $VISUAL/$EDITOR (alias: :ce)'
  print -r -- $'sessions\tInteractive session picker or list sessions (aliases: :session, :s)'
  print -r -- $'resume\tAttach to session by ID prefix, search, or picker (alias: :rs)'
  print -r -- $'pin\tPin active or matching session at top of lists'
  print -r -- $'unpin\tUnpin active or matching session'
  print -r -- $'delete\tDelete active or selected session (aliases: :del, :rm)'
  print -r -- $'new\tClear current shell session so next \x27:\x27 starts fresh (alias: :n)'
  print -r -- $'clear\tClear live model context in-place (keep session)'
  print -r -- $'compact\tCompact session context (soft|remote|snapcompact|handoff; alias: :co)'
  print -r -- $'handoff\tGenerate a handoff summary for current session (alias: :ho)'
  print -r -- $'shake\tPrune heavy history (elide|images|thinking)'
  print -r -- $'rename\tRename current session (alias: :rn)'
  print -r -- $'fork\tFork current session into a new session (alias: :clone)'
  print -r -- $'tree\tInteractive fzf session tree browser (switch branches, Ctrl-T log, label; alias: :tr)'
  print -r -- $'log\tSearchable chronological log view of the active conversation (Ctrl-T :tree)'
  print -r -- $'branch\tRewind to a previous message in a new session (Ctrl-I in-place; aliases: :rewind, :rw)'
  print -r -- $'rewind\tRewind to a previous message in a new session (alias for :branch)'
  print -r -- $'redo\tGo back N turns (default 1) in-place in the same session without forking'
  print -r -- $'btw\tSide question, follow-up (\x27+\x27), or topic picker (alias: :;[q])'
  print -r -- $'goal\tForeground autonomous goal loop (status|resume|pause|drop|--budget; alias: :>[obj])'
  print -r -- $'todo\tInteractive fzf task board or /todo subcommands (alias: :td)'
  print -r -- $'local\tBrowse session local:// artifacts via fzf and open in $EDITOR'
  print -r -- $'browse\tOpen last or fzf-picked URL from session in browser (aliases: :url, :open)'
  print -r -- $'copy\tCopy last reply, code, cmd, link, or local artifact (alias: :y)'
  print -r -- $'export\tExport active session to HTML'
  print -r -- $'share\tShare active session via encrypted link'
  print -r -- $'dump\tPrint Markdown transcript (all|anon)'
  print -r -- $'context\tShow context window token usage breakdown'
  print -r -- $'dirs\tInteractive fzf workspace directory manager (:add-dir, :remove-dir)'
  print -r -- $'add-dir\tAdd an extra workspace directory (fzf picker when omitted; alias: :ad)'
  print -r -- $'remove-dir\tRemove an extra workspace directory (fzf picker when omitted; alias: :rd)'
  print -r -- $'move\tMove active session to another directory (fzf picker when omitted; alias: :mv)'
  print -r -- $'fresh\tReset provider stream state for active session'
  print -r -- $'trace\tShow session trace dashboard URL'
  print -r -- $'tools\tInteractive fzf browser of active tools, commands, and parameter schemas'
  print -r -- $'mcp\tManage MCP servers via RPC (list|add|remove|test|enable|disable|reload)'
  print -r -- $'ssh\tInteractive fzf SSH host browser or omp ssh subcommand'
  print -r -- $'plugins\tInteractive fzf plugin browser (:marketplace, :reload-plugins; aliases: :plugin, :pl)'
  print -r -- $'marketplace\tManage plugin marketplaces (omp plugin marketplace; alias: :mk)'
  print -r -- $'reload-plugins\tReload all omp plugins, skills, hooks, tools, and MCP (alias: :rp)'
  print -r -- $'skills\tInteractive fzf skills browser (Enter runs /skill:<name>, Ctrl-F search; alias: :sk)'
  print -r -- $'skill\tRun /skill:<name> [args] or open unified skills picker'
  print -r -- $'agent\tSwitch active primary agent (fzf picker, Alt-A cycle, or :<agent> <prompt>; alias: :a)'
  print -r -- $'agents\tInteractive fzf agents hub (overrides, edit, unpack) or omp agents CLI (alias: :ag)'
  print -r -- $'hub\tBrowse persisted subagent transcripts via fzf (alias: :subagents)'
  print -r -- $'subagents\tBrowse persisted subagent transcripts via fzf (alias: :hub)'
  print -r -- $'cleanse\tDetect and fix diagnostics with parallel subagents (omp cleanse)'
  print -r -- $'ps\tInteractive fzf monitor for omp ps daemon services (or subcommand)'
  print -r -- $'jobs\tShow status for in-process async jobs & omp ps services'
  print -r -- $'tan\tInfo on background tangential /tan workers'
  print -r -- $'vibe\tInfo on /vibe director mode'
  print -r -- $'memory\tLong-term memory diagnostics/maintenance (view|stats|diagnose|clear|sync; alias: :mm)'
  print -r -- $'forget-approvals\tClear remembered tool approvals (alias: :fa)'
  print -r -- $'changelog\tShow omp changelog (alias: :news)'
  print -r -- $'usage\tShow provider usage and rate limits (omp usage)'
  print -r -- $'stats\tLaunch or print usage statistics (omp stats)'
  print -r -- $'git\tOpen omp fullscreen split-diff UI (:git ui for panel; alias: :g)'
  print -r -- $'diff\tFast inline git diff (:diff turn|staged|stat; ::diff opens omp git; alias: :d)'
  print -r -- $'commit\tGenerate commit message and commit changes (omp commit; --amend; ::commit UI; alias: :gc)'
  print -r -- $'commit-preview\tGenerate commit message and preload git commit into prompt buffer (alias: :cp)'
  print -r -- $'undo\tSafe rollback of last :commit, last agent turn, or file (:undo redo reverses; alias: :u)'
  print -r -- $'gs\tCompact git status with last-turn (*) markers'
  print -r -- $'stash\tQuick git stash push -u / pop / list'
  print -r -- $'gb\tGit branch list / switch (distinct from :branch rewind)'
  print -r -- $'wt\tManage Git & ovnfs worktrees (omp worktree)'
  print -r -- $'tui\tOpen current shell session in full omp TUI with optional prompt (alias: :+[prompt])'
  print -r -- $'steer\tSteer an active omp-zshd turn mid-flight (alias: :st)'
  print -r -- $'queue\tQueue a follow-up message after the active turn finishes (aliases: :q, :follow-up)'
  print -r -- $'abort\tAbort the active omp-zshd turn'
  print -r -- $'stop\tSingle kill switch: halt active turn, loops, boulder, goal, and :tan workers (:stop-continuation)'
  print -r -- $'stop-continuation\tHalt all active orchestration loops, boulder continuation, and background workers'
  print -r -- $'watch\tRe-attach to a detached/background omp-zshd turn (alias: :w)'
  print -r -- $'approve\tClaim and answer parked tool approvals from omp-zshd (alias: :ap)'
  print -r -- $'hud\tManage docked tmux live todo & mini-composer HUD pane (open|close|toggle|focus|status)'
  print -r -- $'daemon\tManage per-shell omp-zshd persistent RPC supervisor (status|start|stop|restart)'
  print -r -- $'ulw\tUltrawork mode: rigorous end-to-end execution with high effort & notepad context (alias: :ultrawork)'
  print -r -- $'ulw-plan\tMulti-stage decision-complete plan pipeline (draft → gap audit → review; alias: :uplan)'
  print -r -- $'ulw-execute\tExecute boulder plan tasks with verify gates, notepads, --worktree, --make-pr, --ship (:uexec)'
  print -r -- $'ralph\tEvidence-audited autonomous loop (--promise, --max, --verify-gate, --bg; alias: :loop)'
  print -r -- $'boulder\tInspect/resume/pause boulder plan, notepads, and audit ledger (alias: :bd)'
  print -r -- $'verify\tRun independent code-reviewer + gate-reviewer verification audit (alias: :vg)'
  print -r -- $'ops\t4-tab Operations Center (Subagents · Loops/Boulder · Tan · Services; Ctrl-G tabs)'
  print -r -- $'stash-prompt\tStash or pop half-written prompts across shell turns (Alt-S)'
  print -r -- $'ctx\tInspect pending shell context, scrollback, clear, or toggle capture'
  print -r -- $'doctor\tCheck omp-zsh installation and dependencies'
  print -r -- $'login\tInteractive fzf provider login picker (Enter: log in, Ctrl-X: log out)'
  print -r -- $'logout\tLog out of an LLM provider'
  print -r -- $'info\tShow shell session ID, file, model, tier, extra dirs, todos, and goal (alias: :i)'
  print -r -- $'status\tInteractive fzf Extension Control Center overview (aliases: :extensions, :ex)'
  print -r -- $'extensions\tInteractive fzf Extension Control Center overview (aliases: :status, :ex)'
  print -r -- $'help\tShow omp-zsh inline commands help (alias: :h)'
  # Append dynamic primary/all agents (excluding built-in commands already listed above)
  local ag_line ag_name
  while IFS= read -r ag_line; do
    [[ -z "$ag_line" ]] && continue
    ag_name="${ag_line%%$'\t'*}"
    [[ "$ag_name" == (plan|ask|sage) ]] && continue
    print -r -- "$ag_line"
  done < <(bun "${_OMP_ZSH_DIR}/src/agents.ts" list --primary --tsv --cwd "$PWD" 2>/dev/null)
  # Append custom project/user slash commands (.omp/commands/*.md)
  local cmd_line
  while IFS= read -r cmd_line; do
    [[ -z "$cmd_line" ]] && continue
    print -r -- "$cmd_line"
  done < <(bun "${_OMP_ZSH_DIR}/src/agents.ts" commands --tsv --cwd "$PWD" 2>/dev/null)
}
_omp_zsh_complete_ui_commands_list() {
  print -r -- $'diff\tOpen omp fullscreen split-diff UI (::d)'
  print -r -- $'git\tOpen omp fullscreen split-diff UI (::g)'
  print -r -- $'commit\tOpen visual git UI for staging & commit (::gc)'
  print -r -- $'undo\tOpen visual git UI to inspect commits/changes (::u)'
  print -r -- $'gs\tOpen visual git UI for working tree changes'
  print -r -- $'stash\tOpen visual git UI for stashes/changes'
  print -r -- $'gb\tOpen visual git UI for branches/changes'
  print -r -- $'wt\tList/manage Git & ovnfs worktrees'
}

_omp_zsh_complete_widget() {
  setopt localoptions pipefail no_aliases no_multios 2>/dev/null

  if [[ "$LBUFFER" != :* ]]; then
    zle "${_OMP_ZSH_ORIG_TAB_WIDGET:-expand-or-complete}"
    return
  fi

  local _omp_lb_body="${LBUFFER#:}"
  local _omp_sym_rest=""
  if [[ "${_omp_lb_body[1]}" == ('!'|'>'|';'|'?'|'+') && ${#_omp_lb_body} -gt 1 ]]; then
    _omp_sym_rest="${_omp_lb_body[2,-1]}"
  fi

  # Case 1: command completion (`:<prefix>` or `::<prefix>`, no whitespace and no symbol body yet)
  if [[ "$LBUFFER" != *[[:space:]]* && -z "$_omp_sym_rest" ]]; then
    if (( $+commands[fzf] )); then
      local prefix="${LBUFFER#:}"
      local ui_prefix=""
      local list_fn="_omp_zsh_complete_commands_list"
      local fzf_prompt="omp-zsh> "
      if [[ "$prefix" == :* ]]; then
        ui_prefix=":"
        prefix="${prefix#:}"
        list_fn="_omp_zsh_complete_ui_commands_list"
        fzf_prompt="omp-zsh ui> "
      fi
      local selection chosen
      selection=$("$list_fn" | fzf \
        --delimiter=$'\t' \
        --with-nth=1,2 \
        --layout=reverse \
        --height=45% \
        --border=rounded \
        --prompt="$fzf_prompt" \
        --query="$prefix" \
        --select-1 \
        --exit-0)
      chosen="${selection%%$'\t'*}"
      if [[ -n "$chosen" ]]; then
        if [[ "$chosen" == /* ]]; then
          LBUFFER=": ${chosen} "
        else
          case "$chosen" in
            new|tui|fork|status|help|doctor|context|tools|retry|gs)
              LBUFFER=":${ui_prefix}${chosen}"
              ;;
            *)
              LBUFFER=":${ui_prefix}${chosen} "
              ;;
          esac
        fi
      fi
      zle reset-prompt
      return 0
    fi
  else
    # Case 2: `@file` completion after whitespace or directly after a symbol shortcut (`:+@file`)
    local word
    if [[ "$LBUFFER" == *[[:space:]]* ]]; then
      word="${LBUFFER##*[[:space:]]}"
    else
      word="$_omp_sym_rest"
    fi
    if [[ "$word" == @* ]] && (( $+commands[fzf] )); then
      local file_prefix="${word#@}"
      local preview_cmd='head -n 80 {}'
      (( $+commands[bat] )) && preview_cmd='bat --color=always --style=plain --line-range=:80 {} 2>/dev/null || head -n 80 {}'
      local selected
      if (( $+commands[fd] )); then
        selected=$(fd --hidden --follow --exclude .git --type f --strip-cwd-prefix 2>/dev/null | fzf \
          --layout=reverse \
          --height=55% \
          --border=rounded \
          --prompt="@file> " \
          --query="$file_prefix" \
          --select-1 \
          --exit-0 \
          --preview "$preview_cmd")
      else
        selected=$(find . -maxdepth 5 -not -path '*/.git/*' -type f 2>/dev/null | sed 's|^\./||' | fzf \
          --layout=reverse \
          --height=55% \
          --border=rounded \
          --prompt="@file> " \
          --query="$file_prefix" \
          --select-1 \
          --exit-0 \
          --preview "$preview_cmd")
      fi
      if [[ -n "$selected" ]]; then
        local formatted="$selected"
        if [[ "$formatted" == *[[:space:]]* ]]; then
          formatted="${(q)formatted}"
        fi
        LBUFFER="${LBUFFER%"$word"}@${formatted} "
      fi
      zle reset-prompt
      return 0
    fi
  fi

  # Case 3: delegate everything else to original Tab widget
  zle "${_OMP_ZSH_ORIG_TAB_WIDGET:-expand-or-complete}"
}

_omp_zsh_cycle_agent_widget() {
  setopt localoptions pipefail no_aliases no_multios 2>/dev/null
  local state_file
  state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-cycle.XXXXXX") || return 0
  if bun "${_OMP_ZSH_DIR}/src/agents.ts" cycle --cwd "$PWD" --active "${OMP_ZSH_AGENT:-}" --state-file "$state_file" 2>/dev/null && [[ -s "$state_file" ]]; then
    local OMP_ZSH_AGENT_ACTION="" OMP_ZSH_AGENT_NEXT="" OMP_ZSH_AGENT_PREV=""
    local OMP_ZSH_AGENT_LABEL=""
    source "$state_file"
    OMP_ZSH_PREV_AGENT="$OMP_ZSH_AGENT_PREV"
    export OMP_ZSH_AGENT="$OMP_ZSH_AGENT_NEXT"
    export OMP_ZSH_AGENT_BADGE
    local label="${OMP_ZSH_AGENT_BADGE:+${OMP_ZSH_AGENT_BADGE} }${OMP_ZSH_AGENT_LABEL:-build}"
    # Call reset-prompt BEFORE zle -M so multi-line Starship prompts do not drift up 1 line per cycle
    zle reset-prompt
    zle -M "Agent: ${label}"
  fi
  rm -f "$state_file"
}

_omp_zsh_format_paste_text() {
  emulate -L zsh
  setopt localoptions extendedglob
  local pasted="$1"
  [[ -z "$pasted" ]] && return 0

  # Normalize one path token (quotes, file:// URI, Windows C:\... -> /mnt/c/..., POSIX escapes)
  _omp_norm_path() {
    local raw="$1" unq="$1"
    if [[ ( "$unq" == '"'*'"' && ${#unq} -ge 2 ) || ( "$unq" == "'"*"'" && ${#unq} -ge 2 ) ]]; then
      unq="${unq[2,-2]}"
    fi
    if [[ "$unq" == file://* ]]; then
      unq="${unq#file://}"
      unq="${unq//\%20/ }"
      [[ "$unq" == /[A-Za-z]:/* ]] && unq="${unq#/}"
    fi
    if [[ "$unq" =~ '^([A-Za-z]):[\\/](.*)$' ]]; then
      local drv="${match[1]:l}"
      local rest="${match[2]//\\//}"
      unq="/mnt/${drv}/${rest}"
    else
      unq="${(Q)raw}"
      if [[ "$unq" == file://* ]]; then
        unq="${unq#file://}"
        unq="${unq//\%20/ }"
      fi
    fi
    print -rn -- "$unq"
  }

  # Multi-line paste: only rewrite when every non-empty line resolves to an existing local path
  if [[ "$pasted" == *$'\n'* ]]; then
    local -a lines=("${(@f)pasted}")
    local -a out_paths=()
    local ln trimmed unq expanded
    for ln in "${lines[@]}"; do
      trimmed="${ln#"${ln%%[![:space:]]*}"}"
      trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
      [[ -z "$trimmed" ]] && continue
      if [[ "$trimmed" == @* ]]; then
        out_paths+=("$trimmed")
        continue
      fi
      unq=$(_omp_norm_path "$trimmed")
      expanded="$unq"
      [[ "$expanded" == "~/"* ]] && expanded="${HOME}/${expanded#\~/}"
      if [[ -e "$expanded" ]] && { [[ "$unq" == (*/*|~/*) ]] || { [[ -f "$expanded" && "$unq" == *.* ]]; }; }; then
        if [[ "$unq" == *[[:space:]]* ]]; then
          out_paths+=("@\"${unq}\"")
        else
          out_paths+=("@${unq}")
        fi
      else
        print -rn -- "$pasted"
        return 0
      fi
    done
    if (( ${#out_paths[@]} > 0 )); then
      print -rn -- "${(j: :)out_paths}"
    else
      print -rn -- "$pasted"
    fi
    return 0
  fi

  # Single-line paste: inspect shell-lexed tokens (preserving quotes & backslash-escaped spaces)
  local lead_ws="" trail_ws="" core="$pasted"
  if [[ "$core" == [[:space:]]* ]]; then
    lead_ws="${core%%[![:space:]]*}"
    core="${core#"$lead_ws"}"
  fi
  if [[ "$core" == *[[:space:]] ]]; then
    trail_ws="${core##*[![:space:]]}"
    core="${core%"$trail_ws"}"
  fi
  [[ -z "$core" ]] && { print -rn -- "$pasted"; return 0; }

  local -a toks=("${(z)core}")
  local -a formatted=()
  local changed=0 tok unq expanded
  for tok in "${toks[@]}"; do
    if [[ "$tok" == @* || "$tok" == (http|https|ssh|git)://* ]]; then
      formatted+=("$tok")
      continue
    fi
    unq=$(_omp_norm_path "$tok")
    expanded="$unq"
    [[ "$expanded" == "~/"* ]] && expanded="${HOME}/${expanded#\~/}"
    if [[ -e "$expanded" ]] && { [[ "$unq" == (*/*|~/*) ]] || { [[ -f "$expanded" && "$unq" == *.* ]]; }; }; then
      changed=1
      if [[ "$unq" == *[[:space:]]* ]]; then
        formatted+=("@\"${unq}\"")
      else
        formatted+=("@${unq}")
      fi
    else
      formatted+=("$tok")
    fi
  done

  if (( changed )); then
    print -rn -- "${lead_ws}${(j: :)formatted}${trail_ws}"
  else
    print -rn -- "$pasted"
  fi
}

_omp_zsh_paste_clipboard_into_buffer() {
  setopt localoptions pipefail no_aliases no_multios 2>/dev/null
  local image_only=0
  [[ "$1" == "--image-only" ]] && image_only=1
  local state_file rc=0
  state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-clip.XXXXXX") || return 1
  local -a args=(paste-inline --state-file "$state_file")
  (( image_only )) && args+=(--image-only)
  bun "${_OMP_ZSH_DIR}/src/local-cmd.ts" "${args[@]}" 2>/dev/null || rc=$?
  local OMP_ZSH_CLIP_KIND="" OMP_ZSH_CLIP_INSERT="" OMP_ZSH_CLIP_CLEANUP="" OMP_ZSH_CLIP_SUMMARY=""
  [[ -s "$state_file" ]] && source "$state_file"
  rm -f "$state_file"

  if [[ "$OMP_ZSH_CLIP_KIND" == (image|files) && -n "$OMP_ZSH_CLIP_INSERT" ]]; then
    if [[ -n "$OMP_ZSH_CLIP_CLEANUP" ]]; then
      _OMP_ZSH_PENDING_PASTE_FILES+=("$OMP_ZSH_CLIP_CLEANUP")
    fi
    if [[ -z "$BUFFER" ]]; then
      LBUFFER=": ${OMP_ZSH_CLIP_INSERT}"
    elif [[ -n "$LBUFFER" && "$LBUFFER" != *[[:space:]] ]]; then
      LBUFFER+=" ${OMP_ZSH_CLIP_INSERT}"
    else
      LBUFFER+="${OMP_ZSH_CLIP_INSERT}"
    fi
    zle reset-prompt
    zle -M "Attached ${OMP_ZSH_CLIP_SUMMARY}"
    return 0
  elif [[ "$OMP_ZSH_CLIP_KIND" == "text" && -n "$OMP_ZSH_CLIP_INSERT" ]]; then
    _omp_zsh_insert_pasted_text "$OMP_ZSH_CLIP_INSERT"
    return 0
  fi
  if (( ! image_only )); then
    zle reset-prompt
    zle -M "${OMP_ZSH_CLIP_SUMMARY:-Clipboard is empty}"
  fi
  return 1
}

_omp_zsh_insert_pasted_text() {
  local pasted="$1"
  [[ -z "$pasted" ]] && return 0
  # Normalize CRLF / CR line endings to LF
  pasted="${pasted//$'\r\n'/$'\n'}"
  pasted="${pasted//$'\r'/$'\n'}"

  local -i line_thresh="${OMP_ZSH_PASTE_COLLAPSE_LINES:-6}"
  local -i char_thresh="${OMP_ZSH_PASTE_COLLAPSE_CHARS:-400}"
  local -a _pl=("${(@ps:\n:)pasted}")
  local -i line_count=${#_pl}
  local -i char_count=${#pasted}

  local formatted="$pasted"
  local is_path_rewrite=0
  if (( char_count <= 4096 )); then
    formatted=$(_omp_zsh_format_paste_text "$pasted")
    local pasted_trim="$pasted" fmt_trim="$formatted"
    while [[ "$pasted_trim" == *$'\n' ]]; do pasted_trim="${pasted_trim%$'\n'}"; done
    while [[ "$fmt_trim" == *$'\n' ]]; do fmt_trim="${fmt_trim%$'\n'}"; done
    [[ "$fmt_trim" != "$pasted_trim" ]] && is_path_rewrite=1
  fi

  if [[ "$BUFFER" == :* ]] && (( ! is_path_rewrite )); then
    local should_collapse=0
    (( line_thresh > 0 && line_count >= line_thresh )) && should_collapse=1
    (( char_thresh > 0 && char_count > char_thresh )) && should_collapse=1
    if (( should_collapse )); then
      local REPLY=""
      _omp_zsh_store_paste_text "$pasted"
      local marker="$REPLY"
      if [[ -n "$LBUFFER" && "$LBUFFER" != *[[:space:]] ]]; then
        LBUFFER+=" ${marker}"
      else
        LBUFFER+="${marker}"
      fi
      zle redisplay
      return 0
    fi
  fi

  LBUFFER+="$formatted"
  zle redisplay
}

_omp_zsh_newline_widget() {
  LBUFFER+=$'\n'
}

_omp_zsh_ctrl_j_widget() {
  if [[ "$BUFFER" == :* ]]; then
    LBUFFER+=$'\n'
    return 0
  fi
  zle "${_OMP_ZSH_ORIG_CTRLJ_WIDGET:-accept-line}"
}

_omp_zsh_paste_image_widget() {
  if [[ "$BUFFER" == :* || -z "$BUFFER" ]]; then
    _omp_zsh_paste_clipboard_into_buffer
    return 0
  fi
  zle "${_OMP_ZSH_ORIG_CTRLV_WIDGET:-quoted-insert}"
}

_omp_zsh_ctrl_v_widget() {
  if [[ "$BUFFER" == :* ]]; then
    _omp_zsh_paste_clipboard_into_buffer
    return 0
  fi
  zle "${_OMP_ZSH_ORIG_CTRLV_WIDGET:-quoted-insert}"
}

_omp_zsh_bracketed_paste() {
  if [[ "$BUFFER" != :* ]]; then
    zle .bracketed-paste "$@"
    return
  fi
  local pasted=""
  zle .bracketed-paste pasted
  if [[ -z "$pasted" ]]; then
    _omp_zsh_paste_clipboard_into_buffer --image-only || true
    return
  fi
  _omp_zsh_insert_pasted_text "$pasted"
}

_omp_zsh_focus_hud_widget() {
  if [[ -n "${TMUX:-}" && -n "${TMUX_PANE:-}" ]]; then
    bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" hud --shell-pid "$$" -- focus >/dev/null 2>&1 || true
  elif _omp_zsh_daemon_is_turn_running; then
    zle reset-prompt
    zle -M "omp-zshd turn running — type ': <msg>' to steer, ':q <msg>' to queue, or ':watch' to attach"
  else
    zle reset-prompt
    zle -M "HUD pane requires tmux (set OMP_ZSH_DAEMON=1 for inline steering)"
  fi
}

typeset -ga _OMP_ZSH_PROMPT_STASH=()
_omp_zsh_stash_prompt_widget() {
  if [[ -n "$BUFFER" ]]; then
    _OMP_ZSH_PROMPT_STASH+=("$BUFFER")
    BUFFER=""
    CURSOR=0
    zle reset-prompt
    zle -M "Stashed prompt (#${#_OMP_ZSH_PROMPT_STASH[@]}) — press Alt-S on empty line to pop"
  elif (( ${#_OMP_ZSH_PROMPT_STASH[@]} > 0 )); then
    BUFFER="${_OMP_ZSH_PROMPT_STASH[-1]}"
    _OMP_ZSH_PROMPT_STASH[-1]=()
    CURSOR=${#BUFFER}
    zle reset-prompt
    zle -M "Popped stashed prompt (${#_OMP_ZSH_PROMPT_STASH[@]} remaining)"
  else
    zle reset-prompt
    zle -M "Prompt stash is empty"
  fi
}

_omp_zsh_bind_widgets() {
  [[ -o interactive && -o zle ]] || return 0
  if [[ -z "${_OMP_ZSH_ORIG_TAB_WIDGET:-}" ]]; then
    local _omp_tab_bind="${$(bindkey '^I' 2>/dev/null)##* }"
    _omp_tab_bind="${_omp_tab_bind#\"}"
    _omp_tab_bind="${_omp_tab_bind%\"}"
    _omp_tab_bind="${_omp_tab_bind#\'}"
    _omp_tab_bind="${_omp_tab_bind%\'}"
    if [[ -n "$_omp_tab_bind" && "$_omp_tab_bind" != "_omp_zsh_complete_widget" && "$_omp_tab_bind" != "undefined-key" ]]; then
      typeset -g _OMP_ZSH_ORIG_TAB_WIDGET="$_omp_tab_bind"
    else
      typeset -g _OMP_ZSH_ORIG_TAB_WIDGET="expand-or-complete"
    fi
  fi
  if [[ -z "${_OMP_ZSH_ORIG_CTRLV_WIDGET:-}" ]]; then
    local _omp_cv_bind="${$(bindkey '^V' 2>/dev/null)##* }"
    _omp_cv_bind="${_omp_cv_bind#\"}"
    _omp_cv_bind="${_omp_cv_bind%\"}"
    _omp_cv_bind="${_omp_cv_bind#\'}"
    _omp_cv_bind="${_omp_cv_bind%\'}"
    if [[ -n "$_omp_cv_bind" && "$_omp_cv_bind" != "_omp_zsh_ctrl_v_widget" && "$_omp_cv_bind" != "undefined-key" ]]; then
      typeset -g _OMP_ZSH_ORIG_CTRLV_WIDGET="$_omp_cv_bind"
    else
      typeset -g _OMP_ZSH_ORIG_CTRLV_WIDGET="quoted-insert"
    fi
  fi
  if [[ -z "${_OMP_ZSH_ORIG_CTRLJ_WIDGET:-}" ]]; then
    local _omp_cj_bind="${$(bindkey '^J' 2>/dev/null)##* }"
    _omp_cj_bind="${_omp_cj_bind#\"}"
    _omp_cj_bind="${_omp_cj_bind%\"}"
    _omp_cj_bind="${_omp_cj_bind#\'}"
    _omp_cj_bind="${_omp_cj_bind%\'}"
    if [[ -n "$_omp_cj_bind" && "$_omp_cj_bind" != "_omp_zsh_ctrl_j_widget" && "$_omp_cj_bind" != "undefined-key" ]]; then
      typeset -g _OMP_ZSH_ORIG_CTRLJ_WIDGET="$_omp_cj_bind"
    else
      typeset -g _OMP_ZSH_ORIG_CTRLJ_WIDGET="accept-line"
    fi
  fi
  zle -N accept-line _omp_zsh_accept_line
  zle -N _omp_zsh_complete_widget
  zle -N _omp_zsh_cycle_agent_widget
  zle -N _omp_zsh_paste_image_widget
  zle -N _omp_zsh_ctrl_v_widget
  zle -N _omp_zsh_newline_widget
  zle -N _omp_zsh_ctrl_j_widget
  zle -N bracketed-paste _omp_zsh_bracketed_paste
  zle -N _omp_zsh_focus_hud_widget
  zle -N _omp_zsh_stash_prompt_widget
  bindkey '^I' _omp_zsh_complete_widget
  bindkey '^V' _omp_zsh_ctrl_v_widget
  bindkey '^J' _omp_zsh_ctrl_j_widget
  bindkey '^[^M' _omp_zsh_newline_widget
  bindkey '^[^J' _omp_zsh_newline_widget
  bindkey $'\e[13;2u' _omp_zsh_newline_widget
  bindkey $'\e[27;2;13~' _omp_zsh_newline_widget
  bindkey $'\e[13;5u' _omp_zsh_newline_widget
  bindkey $'\e[27;5;13~' _omp_zsh_newline_widget
  local _omp_newline_key="${OMP_ZSH_NEWLINE_KEY:-}"
  if [[ -n "$_omp_newline_key" ]]; then
    bindkey "$_omp_newline_key" _omp_zsh_newline_widget
  fi
  local _omp_cycle_key="${OMP_ZSH_AGENT_CYCLE_KEY-^[a}"
  if [[ -n "$_omp_cycle_key" ]]; then
    bindkey "$_omp_cycle_key" _omp_zsh_cycle_agent_widget
  fi
  local _omp_paste_key="${OMP_ZSH_PASTE_IMAGE_KEY-^[v}"
  if [[ -n "$_omp_paste_key" ]]; then
    bindkey "$_omp_paste_key" _omp_zsh_paste_image_widget
  fi
  local _omp_hud_key="${OMP_ZSH_HUD_FOCUS_KEY-^[i}"
  if [[ -n "$_omp_hud_key" ]]; then
    bindkey "$_omp_hud_key" _omp_zsh_focus_hud_widget
    if [[ "$_omp_hud_key" == "^[i" ]]; then
      bindkey $'\e[105;3u' _omp_zsh_focus_hud_widget
      bindkey $'\e[73;3u' _omp_zsh_focus_hud_widget
      bindkey $'\e[27;3;105~' _omp_zsh_focus_hud_widget
      bindkey $'\e[27;3;73~' _omp_zsh_focus_hud_widget
    fi
  fi
  local _omp_stash_key="${OMP_ZSH_STASH_PROMPT_KEY-^[s}"
  if [[ -n "$_omp_stash_key" ]]; then
    bindkey "$_omp_stash_key" _omp_zsh_stash_prompt_widget
  fi
  local -a _omp_keymaps=("${(f)$(bindkey -l 2>/dev/null)}")
  if (( ${_omp_keymaps[(Ie)viins]} )); then
    bindkey -M viins '^I' _omp_zsh_complete_widget
    bindkey -M viins '^M' accept-line
    bindkey -M viins '^V' _omp_zsh_ctrl_v_widget
    bindkey -M viins '^J' _omp_zsh_ctrl_j_widget
    bindkey -M viins '^[^M' _omp_zsh_newline_widget
    bindkey -M viins '^[^J' _omp_zsh_newline_widget
    bindkey -M viins $'\e[13;2u' _omp_zsh_newline_widget
    bindkey -M viins $'\e[27;2;13~' _omp_zsh_newline_widget
    bindkey -M viins $'\e[13;5u' _omp_zsh_newline_widget
    bindkey -M viins $'\e[27;5;13~' _omp_zsh_newline_widget
    if [[ -n "$_omp_newline_key" ]]; then
      bindkey -M viins "$_omp_newline_key" _omp_zsh_newline_widget
    fi
    if [[ -n "$_omp_cycle_key" ]]; then
      bindkey -M viins "$_omp_cycle_key" _omp_zsh_cycle_agent_widget
    fi
    if [[ -n "$_omp_paste_key" ]]; then
      bindkey -M viins "$_omp_paste_key" _omp_zsh_paste_image_widget
    fi
    if [[ -n "$_omp_hud_key" ]]; then
      bindkey -M viins "$_omp_hud_key" _omp_zsh_focus_hud_widget
      if [[ "$_omp_hud_key" == "^[i" ]]; then
        bindkey -M viins $'\e[105;3u' _omp_zsh_focus_hud_widget
        bindkey -M viins $'\e[73;3u' _omp_zsh_focus_hud_widget
        bindkey -M viins $'\e[27;3;105~' _omp_zsh_focus_hud_widget
        bindkey -M viins $'\e[27;3;73~' _omp_zsh_focus_hud_widget
      fi
    fi
    if [[ -n "$_omp_stash_key" ]]; then
      bindkey -M viins "$_omp_stash_key" _omp_zsh_stash_prompt_widget
    fi
  fi
}

_omp_zsh_bind_widgets

if (( ! ${+zvm_after_init_commands} )); then
  typeset -ga zvm_after_init_commands=()
fi
if (( ${zvm_after_init_commands[(Ie)_omp_zsh_bind_widgets]} == 0 )); then
  zvm_after_init_commands+=(_omp_zsh_bind_widgets)
fi

# ---------------------------------------------------------------------------
# Custom zsh-syntax-highlighting rules for `: <prompt>` and `:<cmd>`
# ---------------------------------------------------------------------------
typeset -gA ZSH_HIGHLIGHT_STYLES
: ${ZSH_HIGHLIGHT_STYLES[omp-prefix]:=fg=cyan,bold}
: ${ZSH_HIGHLIGHT_STYLES[omp-command]:=fg=green,bold}
: ${ZSH_HIGHLIGHT_STYLES[omp-agent]:=fg=yellow,bold}
: ${ZSH_HIGHLIGHT_STYLES[omp-command-unknown]:=fg=red,bold}
: ${ZSH_HIGHLIGHT_STYLES[omp-subcommand]:=fg=yellow}
: ${ZSH_HIGHLIGHT_STYLES[omp-flag]:=fg=cyan}
: ${ZSH_HIGHLIGHT_STYLES[omp-model]:=fg=cyan}
: ${ZSH_HIGHLIGHT_STYLES[omp-effort]:=fg=magenta,bold}
: ${ZSH_HIGHLIGHT_STYLES[omp-arg]:=none}
: ${ZSH_HIGHLIGHT_STYLES[omp-prompt]:=none}
: ${ZSH_HIGHLIGHT_STYLES[omp-file-ref]:=fg=cyan,underline}
: ${ZSH_HIGHLIGHT_STYLES[omp-paste-ref]:=fg=magenta,bold}
: ${ZSH_HIGHLIGHT_STYLES[omp-inline-code]:=fg=yellow}
_omp_zsh_hl_add() {
  local -i start=$1 end=$2
  local style_key=$3
  (( start < end )) || return
  if (( $+functions[_zsh_highlight_add_highlight] )); then
    _zsh_highlight_add_highlight $start $end "$style_key"
  else
    local style="${ZSH_HIGHLIGHT_STYLES[$style_key]:-none}"
    region_highlight+=("$start $end $style, memo=zsh-syntax-highlighting")
  fi
}

_omp_zsh_hl_prompt_body() {
  local buf="$1"
  local -i start_i=$2
  local -i len=${#buf}
  (( start_i <= len )) || return

  _omp_zsh_hl_add $(( start_i - 1 )) $len omp-prompt
  (( len <= 4000 )) || return

  local -i i=$start_i j
  local ch
  while (( i <= len )); do
    ch="${buf[i]}"
    # Collapsed large-paste marker: `[Paste #N, +M lines]` or `[Paste #N, K chars]`
    if [[ "$ch" == "[" && "${buf[i,i+6]}" == "[Paste " ]]; then
      j=$(( i + 7 ))
      while (( j <= len )) && [[ "${buf[j]}" != "]" ]]; do
        (( j++ ))
      done
      if (( j <= len )) && [[ "${buf[i,j]}" =~ '^\[Paste #[0-9]+(, (\+[0-9]+ lines|[0-9]+ chars))?\]$' ]]; then
        _omp_zsh_hl_add $(( i - 1 )) $j omp-paste-ref
        i=$(( j + 1 ))
        continue
      fi
    fi
    # Matched inline backtick span
    if [[ "$ch" == '`' ]]; then
      j=$(( i + 1 ))
      while (( j <= len )) && [[ "${buf[j]}" != '`' ]]; do
        (( j++ ))
      done
      if (( j <= len )); then
        _omp_zsh_hl_add $(( i - 1 )) $j omp-inline-code
        i=$(( j + 1 ))
        continue
      fi
    fi
    # `@file` reference (after whitespace)
    if [[ "$ch" == "@" ]] && { (( i == start_i )) || { (( i > 1 )) && [[ "${buf[i-1]}" == [[:space:]] ]]; }; }; then
      if (( i + 1 <= len )) && [[ "${buf[i+1]}" == ('"'|"'") ]]; then
        local qch="${buf[i+1]}"
        j=$(( i + 2 ))
        while (( j <= len )) && [[ "${buf[j]}" != "$qch" ]]; do
          (( j++ ))
        done
        if (( j <= len && j > i + 2 )); then
          _omp_zsh_hl_add $(( i - 1 )) $j omp-file-ref
          i=$(( j + 1 ))
          continue
        fi
      fi
      j=$(( i + 1 ))
      while (( j <= len )) && [[ "${buf[j]}" != [[:space:]] ]]; do
        (( j++ ))
      done
      if (( j > i + 1 )); then
        _omp_zsh_hl_add $(( i - 1 )) $(( j - 1 )) omp-file-ref
        i=$j
        continue
      fi
    fi
    (( i++ ))
  done
}

_omp_zsh_highlight_paint() {
  emulate -L zsh
  setopt localoptions extendedglob

  local buf="$BUFFER"
  local -i len=${#buf}
  (( len >= 1 )) || return

  # Leading `:` prefix
  _omp_zsh_hl_add 0 1 omp-prefix
  (( len > 1 )) || return

  local -i i j tok_start tok_end arg_idx colon_pos run_options=1
  local cmd norm_cmd token base effort ch

  # 1. Meta-commands (`:<cmd>` or `::<git-ui-cmd>`, no space after `:`)
  if [[ "${buf[2]}" != [[:space:]] ]]; then
    if [[ "${buf[2]}" == ':' ]]; then
      _omp_zsh_hl_add 1 2 omp-prefix
      i=3
      while (( i <= len )) && [[ "${buf[i]}" != [[:space:]] ]]; do
        (( i++ ))
      done
      if (( i > 3 )); then
        norm_cmd="${buf[3,i-1]}"
        case "$norm_cmd" in
          diff|d|git|g|commit|gc|undo|u|gs|status|stash|gb|branch|wt|worktree)
            _omp_zsh_hl_add 2 $(( i - 1 )) omp-command
            ;;
          *)
            _omp_zsh_hl_add 2 $(( i - 1 )) omp-command-unknown
            ;;
        esac
      fi
    else
      i=2
      if [[ "${buf[i]}" == ('!'|'>'|';'|'?'|'+') ]]; then
        (( i++ ))
      else
        while (( i <= len )) && [[ "${buf[i]}" != [[:space:]] ]]; do
          (( i++ ))
        done
      fi
      # Command covers 1-based [2, i-1] -> 0-based [1, i-1)
      cmd="${buf[2,i-1]}"
      norm_cmd="$cmd"
      case "$norm_cmd" in
        settings|se|config|cf|config-edit|ce)
          _omp_zsh_hl_add 1 $(( i - 1 )) omp-command
          ;;
        1|once|oneshot|0|tmp|temp|ephemeral|new|reset|n|tui|'+'|resume|rs|sessions|session|s|continue|c|delete|del|rm|model|models|m|switch|config-model|cm|modelpreset|preset|mp|effort|ef|fast|slow|compact|co|handoff|ho|shake|clear|rename|rn|fork|clone|tree|tr|log|branch|rewind|rw|redo|goal|'>'|btw|';'|todo|td|local|browse|url|open|copy|y|export|share|dump|context|dirs|add-dir|ad|remove-dir|rd|move|mv|fresh|trace|tools|mcp|ssh|plugins|plugin|pl|marketplace|mk|reload-plugins|rp|skills|skill|sk|skill:?*|agent|a|agents|ag|hub|subagents|jobs|vibe|tan|cleanse|ps|memory|mm|forget-approvals|fa|changelog|news|usage|stats|git|g|diff|d|commit|gc|commit-preview|cp|undo|u|gs|stash|gb|wt|worktree|pin|unpin|ctx|info|i|status|extensions|ex|help|h|suggest|'?'|edit|ed|ask|sage|plan|p|architect|arch|doctor|retry|r|login|logout|ok|init|green|autoresearch|ar|test|lint|run|'!'|paste|steer|st|queue|q|follow-up|abort|stop|stop-continuation|watch|w|approve|ap|hud|daemon|ulw|ultrawork|ulw-plan|uplan|ulw-execute|uexec|start-work|ralph|loop|boulder|bd|verify|vg|ops|stash-prompt)
          _omp_zsh_hl_add 1 $(( i - 1 )) omp-command
          ;;
        *)
          if (( ${_OMP_ZSH_AGENT_NAMES[(Ie)$norm_cmd]} > 0 )); then
            _omp_zsh_hl_add 1 $(( i - 1 )) omp-agent
            _omp_zsh_hl_prompt_body "$buf" $i
            return
          fi
          _omp_zsh_hl_add 1 $(( i - 1 )) omp-command-unknown
          ;;
      esac
    fi

    case "$norm_cmd" in
      1|once|oneshot|0|tmp|temp|ephemeral|new|reset|n|ask|sage|plan|p|architect|arch|suggest|'?'|tui|'+'|edit|ed|ok|init|green|autoresearch|ar|paste|steer|st|queue|q|follow-up|skill:?*)
        _omp_zsh_hl_prompt_body "$buf" $i
        return
        ;;
    esac

    # Tokenize remaining arguments with exact character positions
    arg_idx=0
    while (( i <= len )); do
      while (( i <= len )) && [[ "${buf[i]}" == [[:space:]] ]]; do
        (( i++ ))
      done
      (( i <= len )) || break
      tok_start=$(( i - 1 ))
      j=$i
      while (( j <= len )) && [[ "${buf[j]}" != [[:space:]] ]]; do
        (( j++ ))
      done
      tok_end=$(( j - 1 ))
      token="${buf[i,j-1]}"
      (( arg_idx++ ))

      if [[ "$norm_cmd" == (run|'!') ]]; then
        if (( run_options )) && [[ "$token" == (-y|--yes|--) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
          [[ "$token" == -- ]] && run_options=0
        else
          run_options=0
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (model|models|m|switch|config-model|cm) ]]; then
        if [[ "$token" == (--all|-a) ]] || { [[ "$norm_cmd" == (config-model|cm) ]] && [[ "$token" == (--project|-p) ]]; }; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        elif [[ "$token" == (list|ls|find|search|reset|default) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        elif [[ "$token" == :* ]]; then
          effort="${token#:}"
          if [[ "$effort" == (off|minimal|low|medium|high|xhigh|max|auto) ]]; then
            _omp_zsh_hl_add $tok_start $tok_end omp-effort
          else
            _omp_zsh_hl_add $tok_start $tok_end omp-command-unknown
          fi
        elif [[ "$token" == */* ]]; then
          effort="${token##*:}"
          if [[ "$token" == *:* ]] && [[ "$effort" == (off|minimal|low|medium|high|xhigh|max|auto) ]]; then
            base="${token%:*}"
            colon_pos=$(( tok_start + ${#base} ))
            _omp_zsh_hl_add $tok_start $colon_pos omp-model
            _omp_zsh_hl_add $colon_pos $tok_end omp-effort
          else
            _omp_zsh_hl_add $tok_start $tok_end omp-model
          fi
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (sessions|session|s) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (list|ls|info|delete|del|rm|-) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        elif [[ "$token" == (--cwd|--all|-a|--force|-f|--yes|-y|.) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (delete|del|rm) ]]; then
        if [[ "$token" == (--force|-f|--yes|-y) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (fast|slow) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (on|ultra|ultrafast|priority|flex|off|none|standard|status) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (modelpreset|preset|mp) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (list|ls|save|switch|delete|rm) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (todo|td) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (list|ls|append|start|done|drop|rm|copy|export|import|edit) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (settings|se|config|cf|config-edit|ce) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (list|get|set|reset|edit|path|help|all|appearance|model|interaction|context|memory|files|shell|tools|tasks|providers|internal|omp-zsh) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        elif [[ "$token" == --* ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (mcp|ssh|plugins|plugin|pl|marketplace|mk|skills|skill|sk|status|extensions|ex|memory|mm|changelog|news) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" != -* ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        elif [[ "$token" == -* ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (agent|a) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (list|ls|cycle|next|new|create|reset|default|build|-) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        elif [[ "$token" == -* ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (agents|ag) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (ui|panel|list|ls|unpack) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        elif [[ "$token" == -* ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == ps ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (list|info|logs|stop|kill|restart|send|mode) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        elif [[ "$token" == -* ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == cleanse ]]; then
        if [[ "$token" == -* ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (continue|c|resume|rs) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == "-" ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        elif [[ "$norm_cmd" == (continue|c) && "$token" == (--any|--all|-a) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == "ctx" ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (status|list|ls|clear|reset|on|enable|off|disable|scrollback|sb) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (effort|ef) ]]; then
        local eff_tok="${token#:}"
        if (( arg_idx == 1 )) && [[ "$eff_tok" == (off|minimal|low|medium|high|xhigh|max|auto) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-effort
        elif (( arg_idx == 1 )) && [[ "$token" == (reset|default|pick) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-command-unknown
        fi
      elif [[ "$norm_cmd" == (compact|co) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (soft|remote|snapcompact|handoff) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == "shake" ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (elide|images|thinking) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-command-unknown
        fi
      elif [[ "$norm_cmd" == (copy|y) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (text|reply|code|cmd|command|link|url|local|transcript|context|all) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-command-unknown
        fi
      elif [[ "$norm_cmd" == "dump" ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (all|anon|anonymize) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        elif [[ "$token" == -* ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (btw|';') ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (list|ls|show|view|use|select|new|+) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        elif (( arg_idx == 1 )) && [[ "$token" == @?* ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-model
        elif (( arg_idx == 1 )) && [[ "$token" == (-r|--reply|--id) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (goal|'>') ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (status|get|show|resume|pause|drop|clear|cancel|start|create|help) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        elif [[ "$token" == -* ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == "hud" ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (open|close|toggle|focus|status) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == "daemon" ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (status|start|stop|restart) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (boulder|bd) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (status|show|resume|pause|stop|notepad|notes|ledger|audit|clear) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == "tan" ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (list|ls|show|steer|inject|cancel|spawn|tui) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == "ops" ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (subagents|loops|tan|services) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      elif [[ "$norm_cmd" == (plan|p) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (show|edit|list|ls|save|approve|review|deep|execute|exec) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        elif [[ "$token" == -* ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      else
        if [[ "$token" == -* ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      fi

      i=$j
    done
    return
  fi

  # 2. Natural-language prompt (`: <prompt>`): neutralize Zsh shell syntax highlighting,
  #    and lightly highlight `@file` references and matched inline `` `code` `` spans.
  _omp_zsh_hl_prompt_body "$buf" 2
}

_omp_zsh_install_highlighter() {
  (( $+functions[_zsh_highlight_highlighter_main_paint] )) || return 1
  (( $+functions[_omp_zsh_orig_main_paint] )) && return 0
  functions[_omp_zsh_orig_main_paint]="${functions[_zsh_highlight_highlighter_main_paint]}"
  _zsh_highlight_highlighter_main_paint() {
    if (( _OMP_ZSH_HIDE_PROMPT )) || [[ "$BUFFER" == "_omp_zsh_exec_pending" || "$BUFFER" == *"_omp_zsh_pipe_dispatch"* ]]; then
      return
    fi
    if [[ "$BUFFER" == :* ]]; then
      _omp_zsh_highlight_paint
      return
    fi
    _omp_zsh_orig_main_paint "$@"
    if _omp_zsh_find_pipe_prompt "$BUFFER"; then
      local -i rpos=$_OMP_ZSH_PIPE_RHS_POS
      local -i blen=${#BUFFER}
      _omp_zsh_hl_add $(( rpos - 1 )) $rpos omp-prefix
      if (( rpos < blen )); then
        local next_c="${BUFFER[rpos+1]}"
        if [[ "$next_c" == [[:space:]] ]]; then
          _omp_zsh_hl_add $rpos $blen omp-prompt
        else
          local -i ce=$(( rpos + 1 ))
          while (( ce <= blen )) && [[ "${BUFFER[ce]}" != [[:space:]] ]]; do
            (( ce++ ))
          done
          _omp_zsh_hl_add $rpos $(( ce - 1 )) omp-command
          (( ce <= blen )) && _omp_zsh_hl_add $(( ce - 1 )) $blen omp-prompt
        fi
      fi
    fi
  }
  return 0
}

_omp_zsh_install_highlighter || true
