# omp-zsh: Inline `:` commands and session-aware prompt integration for Oh My Pi (omp)

typeset -g _OMP_ZSH_DIR="${0:A:h}"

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
  print -r -- "  : <prompt>        Send prompt inline (fresh session on first use, continues within this shell)"
  print -r -- "  :/new             Start a fresh session on the next ':' prompt"
  print -r -- "  :/tui             Open current shell session in full omp TUI"
  print -r -- "  :/resume <id>     Attach this shell to an existing session by ID prefix"
  print -r -- "  :/model [spec]    Show or override model for this shell (':/model reset' to clear)"
  print -r -- "  :/status          Show current shell session ID, file, and active model"
  print -r -- "  :/help            Show this help"
  print -r -- $'\e[2;38;5;245m  Tip: prefix with a leading space (" : ...") to run Zsh builtin ":" directly.\e[0m'
}

_omp_zsh_dispatch() {
  local raw="$1"
  local body="${raw#:}"

  # Slash meta-commands (no space after `:`, e.g. `:/new`, `:/tui`) never collide with `: model`
  if [[ "$body" == /* ]]; then
    local cmd="${body%%[[:space:]]*}"
    local arg="${body#"$cmd"}"
    arg="${arg#"${arg%%[![:space:]]*}"}"
    arg="${arg%"${arg##*[![:space:]]}"}"

    case "$cmd" in
      /new|/reset)
        _omp_zsh_reset_session
        return 0
        ;;
      /tui)
        if [[ -n "$OMP_ZSH_SESSION_ID" ]]; then
          omp --resume "$OMP_ZSH_SESSION_ID"
        else
          omp
        fi
        return $?
        ;;
      /resume)
        if [[ -z "$arg" ]]; then
          _omp_zsh_err "Usage: :/resume <session-id-prefix>"
          return 1
        fi
        local state_file
        state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
        bun "${_OMP_ZSH_DIR}/src/runner.ts" --resolve-session "$arg" --state-file "$state_file"
        local rc=$?
        if (( rc == 0 )) && [[ -s "$state_file" ]]; then
          source "$state_file"
          export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
          _omp_zsh_dim "Attached to session ${OMP_ZSH_SESSION_ID} (${OMP_ZSH_MODEL:-default})"
        fi
        rm -f "$state_file"
        return $rc
        ;;
      /model)
        if [[ -z "$arg" ]]; then
          local current
          current=$("${_OMP_ZSH_DIR}/bin/omp-starship-model" 2>/dev/null)
          _omp_zsh_dim "Active model: ${current:-unknown}"
          return 0
        elif [[ "$arg" == "reset" || "$arg" == "default" ]]; then
          export OMP_ZSH_MODEL_OVERRIDE=""
          _omp_zsh_dim "Cleared model override."
          return 0
        else
          export OMP_ZSH_MODEL_OVERRIDE="$arg"
          _omp_zsh_dim "Model override set to: ${arg}"
          return 0
        fi
        ;;
      /status)
        local current
        current=$("${_OMP_ZSH_DIR}/bin/omp-starship-model" 2>/dev/null)
        print -r -- "session: ${OMP_ZSH_SESSION_ID:-<none (next ':' starts new)>}"
        print -r -- "file:    ${OMP_ZSH_SESSION_FILE:-<none>}"
        print -r -- "model:   ${current:-<default>}"
        [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && print -r -- "override: $OMP_ZSH_MODEL_OVERRIDE"
        return 0
        ;;
      /help)
        _omp_zsh_print_help
        return 0
        ;;
      *)
        _omp_zsh_err "Unknown omp-zsh command: :${cmd} (try :/help)"
        return 1
        ;;
    esac
  fi

  local prompt="${body#"${body%%[![:space:]]*}"}"
  [[ -z "$prompt" ]] && return 0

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

zle -N accept-line _omp_zsh_accept_line
