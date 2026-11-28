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
fi

_omp_zsh_dim() {
  print -r -- $'\e[2;38;5;245m'"$1"$'\e[0m'
}

_omp_zsh_err() {
  print -u2 -r -- $'\e[31m'"$1"$'\e[0m'
}

_omp_zsh_reset_session() {
  export OMP_ZSH_SESSION_ID=""
  export OMP_ZSH_SESSION_FILE=""
  export OMP_ZSH_MODEL=""
  _omp_zsh_dim "Cleared shell session. Next ':' prompt starts a new omp session."
}

_omp_zsh_print_help() {
  print -r -- $'\e[1;36momp-zsh inline commands\e[0m'
  print -r -- "  : <prompt>            Send prompt inline (requires a space after ':'; continues in this shell)"
  print -r -- "  :model                Interactive model picker (fzf: Enter select, Ctrl-T +effort, Ctrl-A all)"
  print -r -- "  :model <spec|query>   Switch model (provider/model[:effort], :effort shorthand, or search)"
  print -r -- "  :model list [query]   List configured models (add --all for full catalog; alias: :models)"
  print -r -- "  :model reset          Clear shell model override"
  print -r -- "  :sessions [query]     Interactive session picker (Enter attach, Ctrl-O TUI, Ctrl-D delete; aliases: :session, :s)"
  print -r -- "  :sessions list [q]    List recent sessions (add --cwd for current directory)"
  print -r -- "  :resume [id|query]    Attach to session by ID prefix, search, or interactive picker"
  print -r -- "  :continue [--any]     Attach to most recent session in cwd (fallback: global; alias: :c)"
  print -r -- "  :delete [-f] [id|q]   Delete active (or named/picked) session and its artifacts (aliases: :del, :rm)"
  print -r -- "  :new                  Clear current shell session so the next ':' starts fresh"
  print -r -- "  :tui                  Open current shell session in full interactive omp TUI"
  print -r -- "  :status               Show current shell session ID, file, and active model"
  print -r -- "  :help                 Show this help"
  print -r -- $'\e[2;38;5;245m  Note: :/cmd aliases (e.g. :/model) also work. Prefix with a space (" : ...") for Zsh builtin ":".\e[0m'
}

_omp_zsh_prune_stale_session() {
  if [[ -n "$OMP_ZSH_SESSION_FILE" && ! -f "$OMP_ZSH_SESSION_FILE" ]]; then
    local short_id="${OMP_ZSH_SESSION_ID[1,8]:-session}"
    export OMP_ZSH_SESSION_ID=""
    export OMP_ZSH_SESSION_FILE=""
    export OMP_ZSH_MODEL=""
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
  shift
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

  if [[ -n "$changed_path" ]]; then
    local -a lines=("${(@f)$(<"$changed_path")}")
    local bc_file="${lines[2]:-}"
    local is_fresh=0
    local l
    for l in "${lines[@]:2}"; do
      [[ "$l" == "fresh" ]] && is_fresh=1
    done

    if (( is_fresh )) || [[ -z "$bc_file" || ! -f "$bc_file" ]]; then
      if [[ -n "$OMP_ZSH_SESSION_ID" || -n "$OMP_ZSH_SESSION_FILE" ]]; then
        export OMP_ZSH_SESSION_ID=""
        export OMP_ZSH_SESSION_FILE=""
        export OMP_ZSH_MODEL=""
        export OMP_ZSH_MODEL_OVERRIDE=""
        _omp_zsh_dim "Cleared shell session (fresh session in omp TUI)."
      fi
      return 0
    fi

    local state_file
    state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 0
    if bun "${_OMP_ZSH_DIR}/src/cli.ts" session-inspect "$bc_file" --active "$OMP_ZSH_SESSION_ID" --state-file "$state_file" 2>/dev/null; then
      _omp_zsh_apply_session_state "$state_file"
    fi
    rm -f "$state_file"
    return 0
  fi

  # No breadcrumb change: still catch externally deleted session and clear override on :tui exit
  if _omp_zsh_prune_stale_session; then
    return 0
  fi
  if (( was_tui )) && [[ -n "$OMP_ZSH_SESSION_FILE" && -f "$OMP_ZSH_SESSION_FILE" ]]; then
    export OMP_ZSH_MODEL_OVERRIDE=""
  fi
}

_omp_zsh_run_omp_interactive() {
  local was_tui="$1"
  shift
  local -a paths=("${(@f)$(_omp_zsh_breadcrumb_paths)}")
  local -A before_sigs=()
  local p sig
  for p in "${paths[@]}"; do
    [[ -n "$p" && -f "$p" ]] || continue
    sig=$(_omp_zsh_breadcrumb_sig "$p") && before_sigs[$p]="$sig"
  done

  command omp "$@"
  local rc=$?

  _omp_zsh_sync_from_tui "$was_tui" "${(@kv)before_sigs}"
  return $rc
}

_omp_zsh_open_tui() {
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
  _omp_zsh_run_omp_interactive 1 "${omp_args[@]}"
}

# Wrap interactive `omp` invocations so quitting omp TUI hands its session back to this Zsh shell.
# Set OMP_ZSH_INHERIT_TUI=0 to disable wrapping plain `omp`.
omp() {
  if [[ "${OMP_ZSH_INHERIT_TUI:-1}" != "1" || ! -t 0 || ! -t 1 ]]; then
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
  local OMP_ZSH_ACTION=""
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
  esac
}

_omp_zsh_apply_session_state() {
  local state_file="$1"
  [[ -s "$state_file" ]] || return 0
  local OMP_ZSH_ACTION="" OMP_ZSH_SESSION_TITLE="" OMP_ZSH_SESSION_FALLBACK=""
  local OMP_ZSH_DELETED_ID="" OMP_ZSH_DELETED_TITLE=""
  source "$state_file"
  case "$OMP_ZSH_ACTION" in
    new)
      _omp_zsh_reset_session
      ;;
    attach)
      export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
      local short_id="${OMP_ZSH_SESSION_ID[1,8]}"
      local note=""
      [[ "$OMP_ZSH_SESSION_FALLBACK" == "1" ]] && note=" [latest global]"
      if [[ -n "$OMP_ZSH_SESSION_TITLE" ]]; then
        _omp_zsh_dim "Attached to ${short_id} (${OMP_ZSH_MODEL:-default})${note}: ${OMP_ZSH_SESSION_TITLE}"
      else
        _omp_zsh_dim "Attached to ${short_id} (${OMP_ZSH_MODEL:-default})${note}"
      fi
      ;;
    tui)
      export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
      _omp_zsh_open_tui
      return $?
      ;;
    inherit)
      export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
      export OMP_ZSH_MODEL_OVERRIDE=""
      local short_id="${OMP_ZSH_SESSION_ID[1,8]}"
      if [[ -n "$OMP_ZSH_SESSION_TITLE" ]]; then
        _omp_zsh_dim "Inherited session ${short_id} (${OMP_ZSH_MODEL:-default}): ${OMP_ZSH_SESSION_TITLE}"
      else
        _omp_zsh_dim "Inherited session ${short_id} (${OMP_ZSH_MODEL:-default})"
      fi
      ;;
    inherit_same)
      export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
      export OMP_ZSH_MODEL_OVERRIDE=""
      ;;
    deleted_active)
      export OMP_ZSH_SESSION_ID=""
      export OMP_ZSH_SESSION_FILE=""
      export OMP_ZSH_MODEL=""
      if [[ -n "$OMP_ZSH_DELETED_TITLE" ]]; then
        _omp_zsh_dim "Deleted active session ${OMP_ZSH_DELETED_ID}: ${OMP_ZSH_DELETED_TITLE}. Next ':' starts a new session."
      else
        _omp_zsh_dim "Deleted active session ${OMP_ZSH_DELETED_ID}. Next ':' starts a new session."
      fi
      ;;
    deleted)
      if [[ -n "$OMP_ZSH_DELETED_TITLE" ]]; then
        _omp_zsh_dim "Deleted session ${OMP_ZSH_DELETED_ID}: ${OMP_ZSH_DELETED_TITLE}"
      else
        _omp_zsh_dim "Deleted session ${OMP_ZSH_DELETED_ID}."
      fi
      ;;
    cleared)
      export OMP_ZSH_SESSION_ID=""
      export OMP_ZSH_SESSION_FILE=""
      export OMP_ZSH_MODEL=""
      _omp_zsh_dim "Active session no longer exists on disk. Cleared shell session."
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

  bun "$cli" session-delete "${del_args[@]}"
  rc=$?
  if (( rc == 0 )); then
    _omp_zsh_apply_session_state "$state_file"
    rc=$?
  fi
  rm -f "$state_file"
  return $rc
}

_omp_zsh_dispatch() {
  local raw="$1"
  local body="${raw#:}"

  # Meta-commands come directly after `:` (`:new`, `:model`; `:/new` alias also supported).
  # Chat prompts start with at least one space after `:` (`: explain this`, `: /review`).
  if [[ -n "$body" && "$body" != [[:space:]]* ]]; then
    local raw_cmd="${body%%[[:space:]]*}"
    local cmd="${raw_cmd#/}"
    local arg="${body#"$raw_cmd"}"
    arg="${arg#"${arg%%[![:space:]]*}"}"
    arg="${arg%"${arg##*[![:space:]]}"}"

    local cli="${_OMP_ZSH_DIR}/src/cli.ts"
    local state_file rc current

    case "$cmd" in
      new|reset)
        _omp_zsh_reset_session
        return 0
        ;;
      tui)
        _omp_zsh_open_tui
        return $?
        ;;
      resume)
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        if [[ -z "$arg" ]]; then
          bun "$cli" sessions-pick --active "$OMP_ZSH_SESSION_ID" --state-file "$state_file"
        else
          bun "$cli" sessions-resolve --active "$OMP_ZSH_SESSION_ID" --state-file "$state_file" -- "$arg"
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
        local sub="${arg%%[[:space:]]*}"
        local rest="${arg#"$sub"}"
        rest="${rest#"${rest%%[![:space:]]*}"}"

        if [[ "$sub" == "list" || "$sub" == "ls" ]]; then
          local -a list_args=(--active "$OMP_ZSH_SESSION_ID")
          if [[ "$rest" == "--cwd"* ]]; then
            list_args+=(--cwd "$PWD")
            rest="${rest#--cwd}"
            rest="${rest#"${rest%%[![:space:]]*}"}"
          fi
          [[ -n "$rest" ]] && list_args+=(--query "$rest")
          bun "$cli" sessions-list "${list_args[@]}"
          return $?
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
        bun "$cli" sessions-pick "${pick_args[@]}"
        rc=$?
        if (( rc == 0 )); then
          _omp_zsh_apply_session_state "$state_file"
          rc=$?
        fi
        rm -f "$state_file"
        return $rc
        ;;
      continue|c)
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
      model)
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
      delete|del|rm)
        _omp_zsh_run_delete "$arg"
        return $?
        ;;
      status)
        _omp_zsh_prune_stale_session || true
        current=$("${_OMP_ZSH_DIR}/bin/omp-starship-model" --plain 2>/dev/null)
        print -r -- "session:  ${OMP_ZSH_SESSION_ID:-<none (next ':' starts new)>}"
        print -r -- "file:     ${OMP_ZSH_SESSION_FILE:-<none>}"
        print -r -- "model:    ${current:-<default>}"
        [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && print -r -- "override: $OMP_ZSH_MODEL_OVERRIDE"
        return 0
        ;;
      help)
        _omp_zsh_print_help
        return 0
        ;;
      *)
        _omp_zsh_err "Unknown omp-zsh command: :${raw_cmd} (try :help)"
        return 1
        ;;
    esac
  fi

  local prompt="${body#"${body%%[![:space:]]*}"}"
  [[ -z "$prompt" ]] && return 0
  _omp_zsh_prune_stale_session || true

  local state_file
  state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1

  local -a runner_args=(--state-file "$state_file")
  if [[ -n "$OMP_ZSH_SESSION_ID" ]]; then
    runner_args+=(--session "$OMP_ZSH_SESSION_ID")
  fi
  if [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]]; then
    runner_args+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
  fi
  runner_args+=(-- "$prompt")

  bun "${_OMP_ZSH_DIR}/src/runner.ts" "${runner_args[@]}"
  local rc=$?

  if [[ -s "$state_file" ]]; then
    source "$state_file"
    export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
  fi
  rm -f "$state_file"
  return $rc
}

typeset -g _OMP_ZSH_PENDING_RAW=""
typeset -g _OMP_ZSH_SAVED_PROMPT=""
typeset -g _OMP_ZSH_SAVED_RPROMPT=""
typeset -g _OMP_ZSH_HIDE_PROMPT=0

_omp_zsh_precmd() {
  (( $+functions[_omp_zsh_orig_main_paint] )) || _omp_zsh_install_highlighter
  if (( _OMP_ZSH_HIDE_PROMPT )); then
    PROMPT="$_OMP_ZSH_SAVED_PROMPT"
    RPROMPT="$_OMP_ZSH_SAVED_RPROMPT"
    _OMP_ZSH_HIDE_PROMPT=0
  fi
  if [[ -n "$_OMP_ZSH_PENDING_RAW" ]]; then
    local raw="$_OMP_ZSH_PENDING_RAW"
    _OMP_ZSH_PENDING_RAW=""
    (( $+functions[prompt_starship_preexec] )) && prompt_starship_preexec "$raw" "$raw" "$raw"
    _omp_zsh_dispatch "$raw"
    return $?
  fi
}

# Run before prompt_starship_precmd so Starship sees updated session model and duration
precmd_functions=(_omp_zsh_precmd "${(@)precmd_functions:#_omp_zsh_precmd}")

_omp_zsh_accept_line() {
  if [[ "$CONTEXT" == start && "$BUFFER" == :* ]]; then
    local raw="$BUFFER"
    local body="${raw#:}"
    local trimmed="${body#"${body%%[![:space:]]*}"}"
    if [[ -n "$trimmed" ]]; then
      # Save the original `: ...` line to history instead of a rewritten command
      print -s -- "$raw" 2>/dev/null
      # Commit `: ...` visually, exit ZLE with empty hidden prompt, and run outside ZLE in precmd
      _OMP_ZSH_PENDING_RAW="$raw"
      _OMP_ZSH_SAVED_PROMPT="$PROMPT"
      _OMP_ZSH_SAVED_RPROMPT="$RPROMPT"
      _OMP_ZSH_HIDE_PROMPT=1
      POSTDISPLAY=""
      zle -R
      zle -I
      PROMPT=""
      RPROMPT=""
      BUFFER=""
      CURSOR=0
      zle .accept-line
      return 0
    fi
  fi
  zle .accept-line
}

if [[ -o interactive && -o zle ]]; then
  zle -N accept-line _omp_zsh_accept_line
fi

# ---------------------------------------------------------------------------
# Custom zsh-syntax-highlighting rules for `: <prompt>` and `:<cmd>` / `:/<cmd>`
# ---------------------------------------------------------------------------
typeset -gA ZSH_HIGHLIGHT_STYLES
: ${ZSH_HIGHLIGHT_STYLES[omp-prefix]:=fg=cyan,bold}
: ${ZSH_HIGHLIGHT_STYLES[omp-command]:=fg=green,bold}
: ${ZSH_HIGHLIGHT_STYLES[omp-command-unknown]:=fg=red,bold}
: ${ZSH_HIGHLIGHT_STYLES[omp-subcommand]:=fg=yellow}
: ${ZSH_HIGHLIGHT_STYLES[omp-flag]:=fg=cyan}
: ${ZSH_HIGHLIGHT_STYLES[omp-model]:=fg=cyan}
: ${ZSH_HIGHLIGHT_STYLES[omp-effort]:=fg=magenta,bold}
: ${ZSH_HIGHLIGHT_STYLES[omp-arg]:=none}
: ${ZSH_HIGHLIGHT_STYLES[omp-prompt]:=none}
: ${ZSH_HIGHLIGHT_STYLES[omp-file-ref]:=fg=cyan,underline}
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

_omp_zsh_highlight_paint() {
  emulate -L zsh
  setopt localoptions extendedglob

  local buf="$BUFFER"
  local -i len=${#buf}
  (( len >= 1 )) || return

  # Leading `:` prefix
  _omp_zsh_hl_add 0 1 omp-prefix
  (( len > 1 )) || return

  local -i i j tok_start tok_end arg_idx colon_pos
  local cmd norm_cmd token base effort ch

  # 1. Meta-commands (`:<cmd>` or `:/<cmd>`, no space after `:`)
  if [[ "${buf[2]}" != [[:space:]] ]]; then
    i=2
    while (( i <= len )) && [[ "${buf[i]}" != [[:space:]] ]]; do
      (( i++ ))
    done
    # Command covers 1-based [2, i-1] -> 0-based [1, i-1)
    cmd="${buf[2,i-1]}"
    norm_cmd="${cmd#/}"
    case "$norm_cmd" in
      new|reset|tui|resume|sessions|session|s|continue|c|delete|del|rm|model|models|status|help)
        _omp_zsh_hl_add 1 $(( i - 1 )) omp-command
        ;;
      *)
        _omp_zsh_hl_add 1 $(( i - 1 )) omp-command-unknown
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

      if [[ "$norm_cmd" == (model|models) ]]; then
        if (( arg_idx == 1 )) && [[ "$token" == (list|ls|find|search|reset|default) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-subcommand
        elif [[ "$token" == (--all|-a) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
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
        if (( arg_idx == 1 )) && [[ "$token" == (list|ls|delete|del|rm) ]]; then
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
      elif [[ "$norm_cmd" == (continue|c) ]]; then
        if [[ "$token" == (--any|--all|-a) ]]; then
          _omp_zsh_hl_add $tok_start $tok_end omp-flag
        else
          _omp_zsh_hl_add $tok_start $tok_end omp-arg
        fi
      else
        if [[ "$token" == --* ]]; then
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
  _omp_zsh_hl_add 1 $len omp-prompt

  i=2
  while (( i <= len )); do
    ch="${buf[i]}"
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
    if [[ "$ch" == "@" ]] && [[ "${buf[i-1]}" == [[:space:]] ]]; then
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

_omp_zsh_install_highlighter() {
  (( $+functions[_zsh_highlight_highlighter_main_paint] )) || return 1
  (( $+functions[_omp_zsh_orig_main_paint] )) && return 0
  functions[_omp_zsh_orig_main_paint]="${functions[_zsh_highlight_highlighter_main_paint]}"
  _zsh_highlight_highlighter_main_paint() {
    if [[ "$BUFFER" == :* ]]; then
      _omp_zsh_highlight_paint
      return
    fi
    _omp_zsh_orig_main_paint "$@"
  }
  return 0
}

_omp_zsh_install_highlighter || true
