# The bridge is private to a single ZLE line. Cold daemons, ordinary commands
# and another plugin's POSTDISPLAY never require starting a predictor.
typeset -gi _OMP_ZSH_PREDICT_FD=-1 _OMP_ZSH_PREDICT_READY=0 _OMP_ZSH_PREDICT_REV=0
typeset -g _OMP_ZSH_PREDICT_BUFFER='' _OMP_ZSH_PREDICT_KIND='' _OMP_ZSH_PREDICT_TEXT=''
typeset -g _OMP_ZSH_PREDICT_SUFFIX='' _OMP_ZSH_PREDICT_PARTIAL=''
typeset -g _OMP_ZSH_PREDICT_CWD='' _OMP_ZSH_PREDICT_SESSION=''
typeset -gA _OMP_ZSH_PREDICT_OLD

_omp_zsh_predict_candidate() {
  (( ${#1} <= 640 )) && [[ "$1" != *[[:cntrl:]]* ]] || return 1
  case "$1" in
    ': ')
      [[ "${OMP_ZSH_PREDICT_NEXT:-}" == 1 ]] || return 1
      reply=(next '') ;;
    ': '*|':>'*|':;'*)
      [[ "${OMP_ZSH_PREDICT_WORD:-}" == 1 ]] || return 1
      local text="${1[3,-1]}"
      [[ "$1" == ': '* ]] || text="${text# }"
      [[ -n "${text// /}" ]] || return 1
      reply=(word "$text") ;;
    *)
      # Only ambiguous bare words. Exclude shell syntax, assignments, paths,
      # flags, long opaque strings and common credential labels before IPC.
      [[ -n "${OMP_ZSH_INTENT_MODEL:-}" ]] || return 1
      local MATCH MBEGIN MEND match mbegin mend
      local prose='^[[:alpha:]]{1,24}( +[[:alpha:]]{1,24})+ *$'
      [[ "$1" =~ $prose ]] || return 1
      [[ " ${1:l} " != *' '(password*|passwd*|passphrase*|secret*|*token*|*key|keys|bearer|auth*|credential*|cookie*|private|login|otp|pin)' '* ]] || return 1
      local first="${1%% *}"
      [[ ! -e "$first" && ! -e "$1" ]] || return 1
      builtin whence -w -- "$first" >/dev/null && return 1
      reply=(intent "$1") ;;
  esac
}

_omp_zsh_predict_eligible() {
  # Directory-changing widgets can run without ending a ZLE line. A bridge
  # inherits the context it was started in, never the replacement context.
  if (( _OMP_ZSH_PREDICT_FD >= 0 )); then
    [[ "$PWD" == "$_OMP_ZSH_PREDICT_CWD" && "${OMP_ZSH_SESSION_ID:-}" == "$_OMP_ZSH_PREDICT_SESSION" ]] || return 1
  fi
  [[ "$CONTEXT" == start && -n "$BUFFER" && "$TERM" != dumb && -z "${_OMP_ZSH_GUARD_DRAFT:-}" &&
     "${KEYMAP:-main}" == (main|emacs|viins) ]] && (( CURSOR == ${#BUFFER} ))
}

_omp_zsh_predict_current() {
  [[ "$BUFFER" == "$_OMP_ZSH_PREDICT_BUFFER" ]] && _omp_zsh_predict_eligible
}

_omp_zsh_predict_paint() {
  region_highlight=("${(@)region_highlight:#*memo=omp-zsh-predict}")
  if [[ -n "$_OMP_ZSH_PREDICT_SUFFIX" && "$_OMP_ZSH_PREDICT_KIND" != intent ]]; then
    local style=fg=8
    [[ -n "${NO_COLOR:-}" ]] && style=underline
    region_highlight+=("${#BUFFER} $(( ${#BUFFER} + ${#_OMP_ZSH_PREDICT_SUFFIX} )) $style memo=omp-zsh-predict")
  fi
}

_omp_zsh_predict_clear() {
  if [[ -n "$_OMP_ZSH_PREDICT_SUFFIX" && "$_OMP_ZSH_PREDICT_KIND" != intent ]]; then
    [[ "$POSTDISPLAY" == "$_OMP_ZSH_PREDICT_SUFFIX" ]] && POSTDISPLAY=''
    _OMP_ZSH_PREDICT_SUFFIX=''
    _omp_zsh_predict_paint
  fi
  _OMP_ZSH_PREDICT_BUFFER='' _OMP_ZSH_PREDICT_KIND='' _OMP_ZSH_PREDICT_TEXT='' _OMP_ZSH_PREDICT_SUFFIX=''
}

_omp_zsh_predict_finish() {
  emulate -L zsh
  if (( _OMP_ZSH_PREDICT_FD >= 0 )); then
    zle -F "$_OMP_ZSH_PREDICT_FD" 2>/dev/null
    zpty -d omp-zsh-predict 2>/dev/null
  fi
  _OMP_ZSH_PREDICT_FD=-1 _OMP_ZSH_PREDICT_READY=0 _OMP_ZSH_PREDICT_PARTIAL=''
  _OMP_ZSH_PREDICT_CWD='' _OMP_ZSH_PREDICT_SESSION=''
  _omp_zsh_predict_clear
}

_omp_zsh_predict_disable() {
  # A stale socket or failed bridge must not spawn Bun on every key.
  _omp_zsh_predict_finish
  _OMP_ZSH_PREDICT_FD=-2
  return 0
}

_omp_zsh_predict_send() {
  # An empty kind cancels the debounce without transmitting the new buffer.
  zpty -w omp-zsh-predict "$_OMP_ZSH_PREDICT_REV"$'\t'"$1"$'\t'"${2:-}" 2>/dev/null || _omp_zsh_predict_disable
}

_omp_zsh_predict_show() {
  [[ "$1" == "$_OMP_ZSH_PREDICT_REV" && -n "$2" && -z "$POSTDISPLAY" ]] && _omp_zsh_predict_current || return 1
  if [[ "$_OMP_ZSH_PREDICT_KIND" == intent ]]; then
    # Never put a command-line hint in a position autosuggest could insert.
    [[ "$2" == ': ' ]] || return 1
  else
    POSTDISPLAY="$2"
  fi
  _OMP_ZSH_PREDICT_SUFFIX="$2"
}

_omp_zsh_predict_ready() {
  emulate -L zsh
  local chunk line
  if [[ -n "${2:-}" ]] || ! zpty -r omp-zsh-predict chunk; then
    _omp_zsh_predict_disable
    return 0
  fi
  # Nonblocking zpty may return a partial line. Never wait for a pattern.
  _OMP_ZSH_PREDICT_PARTIAL+="$chunk"
  [[ "$chunk" == *$'\n' ]] || return 0
  line="${_OMP_ZSH_PREDICT_PARTIAL%$'\n'}" _OMP_ZSH_PREDICT_PARTIAL=''
  line="${line%$'\r'}"
  if [[ "$line" == ready ]]; then
    _OMP_ZSH_PREDICT_READY=1
    _omp_zsh_predict_current && _omp_zsh_predict_send "$_OMP_ZSH_PREDICT_KIND" "$_OMP_ZSH_PREDICT_TEXT"
  elif _omp_zsh_predict_show "${line%%$'\t'*}" "${line#*$'\t'}"; then
    if [[ "$_OMP_ZSH_PREDICT_KIND" == intent ]]; then
      zle -R 'Alt-Right: prefix with ": " to ask omp'
    else
      [[ "$_OMP_ZSH_PREDICT_KIND" == word ]] && _omp_zsh_predict_send shown
      _omp_zsh_predict_paint
      zle -R
    fi
  fi
  return 0
}

_omp_zsh_predict_redraw() {
  emulate -L zsh
  (( _OMP_ZSH_PREDICT_FD != -2 )) || return 0
  local -a reply
  local previous="$_OMP_ZSH_PREDICT_KIND" REPLY
  if [[ -n "$previous" ]]; then
    if _omp_zsh_predict_current && [[ "$POSTDISPLAY" == "$_OMP_ZSH_PREDICT_SUFFIX" || "$previous" == intent && -z "$POSTDISPLAY" ]]; then
      [[ -n "$POSTDISPLAY" ]] && _omp_zsh_predict_paint
      return 0
    fi
    _omp_zsh_predict_clear
  fi
  if (( ! PENDING && ! KEYS_QUEUED_COUNT )) && [[ -z "$POSTDISPLAY" ]] && _omp_zsh_predict_eligible && _omp_zsh_predict_candidate "$BUFFER"; then
    _OMP_ZSH_PREDICT_BUFFER="$BUFFER" _OMP_ZSH_PREDICT_KIND="${reply[1]}" _OMP_ZSH_PREDICT_TEXT="${reply[2]}"
  elif [[ -z "$previous" ]]; then
    return 0
  fi
  (( ++_OMP_ZSH_PREDICT_REV ))
  if (( _OMP_ZSH_PREDICT_FD == -1 )); then
    # At most one start attempt per line, including stale or absent sockets.
    _OMP_ZSH_PREDICT_FD=-2
    local socket="$(_omp_zsh_daemon_socket_path)"
    [[ -S "$socket" && -O "$socket" ]] && zmodload zsh/zpty 2>/dev/null || return 0
    zpty -b omp-zsh-predict 'exec bun "${_OMP_ZSH_DIR}/src/next/predict-bridge.ts" "$socket" 2>/dev/null' || return 0
    _OMP_ZSH_PREDICT_FD=$REPLY
    _OMP_ZSH_PREDICT_CWD="$PWD" _OMP_ZSH_PREDICT_SESSION="${OMP_ZSH_SESSION_ID:-}"
    zle -F -w "$_OMP_ZSH_PREDICT_FD" _omp_zsh_predict_ready || _omp_zsh_predict_disable
  elif (( _OMP_ZSH_PREDICT_READY )); then
    _omp_zsh_predict_send "$_OMP_ZSH_PREDICT_KIND" "$_OMP_ZSH_PREDICT_TEXT"
  fi
  return 0
}

_omp_zsh_predict_accept() {
  emulate -L zsh
  if [[ -n "$_OMP_ZSH_PREDICT_SUFFIX" ]] && _omp_zsh_predict_current; then
    if [[ "$_OMP_ZSH_PREDICT_KIND" == intent && -z "$POSTDISPLAY" ]]; then
      BUFFER=": $BUFFER"
      CURSOR=${#BUFFER}
      _omp_zsh_predict_clear
      return 0
    elif [[ "$_OMP_ZSH_PREDICT_KIND" != intent && "$POSTDISPLAY" == "$_OMP_ZSH_PREDICT_SUFFIX" ]]; then
      LBUFFER+="$_OMP_ZSH_PREDICT_SUFFIX"
      [[ "$_OMP_ZSH_PREDICT_KIND" == word ]] && _omp_zsh_predict_send accepted
      _omp_zsh_predict_clear
      return 0
    fi
  fi
  zle "${_OMP_ZSH_PREDICT_OLD[$WIDGET]:-undefined-key}"
}

_omp_zsh_predict_bind() {
  emulate -L zsh
  [[ "${OMP_ZSH_PREDICT_WORD:-}" == 1 || "${OMP_ZSH_PREDICT_NEXT:-}" == 1 || -n "${OMP_ZSH_INTENT_MODEL:-}" ]] || return 0
  autoload -Uz add-zle-hook-widget
  add-zle-hook-widget line-pre-redraw _omp_zsh_predict_redraw
  add-zle-hook-widget line-finish _omp_zsh_predict_finish
  zle -N _omp_zsh_predict_ready
  local map widget prior key=$'\e[1;3C'
  for map in emacs viins; do
    widget="_omp_zsh_predict_accept_$map"
    prior="$(bindkey -M "$map" "$key" 2>/dev/null)"
    [[ "$prior" == *' "'* ]] && continue  # preserve user string macros
    prior="${prior##* }"
    [[ "$prior" == "$widget" ]] || _OMP_ZSH_PREDICT_OLD[$widget]="$prior"
    zle -N "$widget" _omp_zsh_predict_accept
    bindkey -M "$map" "$key" "$widget"
  done
}
