# The bridge is private to a single ZLE line. Never start a daemon for a hint.
typeset -gi _OMP_ZSH_PREDICT_FD=-1 _OMP_ZSH_PREDICT_READY=0 _OMP_ZSH_PREDICT_REV=0
typeset -g _OMP_ZSH_PREDICT_BUFFER='' _OMP_ZSH_PREDICT_KIND='' _OMP_ZSH_PREDICT_TEXT=''
typeset -g _OMP_ZSH_PREDICT_SUFFIX='' _OMP_ZSH_PREDICT_PARTIAL=''
typeset -g _OMP_ZSH_PREDICT_CWD='' _OMP_ZSH_PREDICT_SESSION=''
typeset -gA _OMP_ZSH_PREDICT_OLD
typeset -ga _OMP_ZSH_PREDICT_CHOICES=()
typeset -g _OMP_ZSH_PREDICT_INSERTED=''
typeset -gi _OMP_ZSH_PREDICT_WATCH=0 _OMP_ZSH_PREDICT_PENDING=0

_omp_zsh_predict_candidate() {
  (( ${#1} <= 640 )) && [[ "$1" != *[[:cntrl:]]* ]] || return 1
  case "$1" in
    ': '*|':>'*|':;'*)
      local text="${1[3,-1]}" choice
      if [[ "$1" == ': '* && "${OMP_ZSH_PREDICT_NEXT:-}" != 0 && "${OMP_ZSH_DAEMON:-}" != 0 && -n "${OMP_ZSH_SESSION_ID:-}" ]]; then
        # A whole-message prediction takes priority over a word completion.
        if [[ "$1" != "$_OMP_ZSH_PREDICT_INSERTED" ]]; then
          for choice in "${_OMP_ZSH_PREDICT_CHOICES[@]}"; do
            if [[ "$choice" == "$text"?* ]]; then
              reply=(next "$text" "${choice[${#text}+1,-1]}")
              return 0
            fi
          done
        fi
        if [[ -z "$text" || "$1" == "$_OMP_ZSH_PREDICT_INSERTED" || "${OMP_ZSH_PREDICT_WORD:-}" != 1 ]]; then
          reply=(next "$text")
          return 0
        fi
      fi
      [[ "${OMP_ZSH_PREDICT_WORD:-}" == 1 ]] || return 1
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
     "${KEYMAP:-main}" == (main|emacs|viins) ]] && (( ! REGION_ACTIVE && CURSOR == ${#BUFFER} ))
}

_omp_zsh_predict_current() {
  [[ "$BUFFER" == "$_OMP_ZSH_PREDICT_BUFFER" ]] && _omp_zsh_predict_eligible
}

# zsh-autosuggestions fills POSTDISPLAY from history, often with the exact
# prompt just submitted. Leave it as a fallback until OMP has a match. Never
# claim arbitrary text from other plugins or a bare shell draft.
_omp_zsh_predict_display_available() {
  [[ -z "$POSTDISPLAY" ]] ||
    [[ "$BUFFER" == (': '*|':>'*|':;'*) && -n "${_ZSH_AUTOSUGGEST_LAST_HIGHLIGHT:-}" &&
       "$_ZSH_AUTOSUGGEST_LAST_HIGHLIGHT" == "${#BUFFER} $(( ${#BUFFER} + ${#POSTDISPLAY} )) ${ZSH_AUTOSUGGEST_HIGHLIGHT_STYLE:-}" ]]
}

_omp_zsh_predict_visible() {
  [[ -n "$_OMP_ZSH_PREDICT_SUFFIX" && "$POSTDISPLAY" == "$_OMP_ZSH_PREDICT_SUFFIX" ]] && _omp_zsh_predict_current
}

_omp_zsh_predict_history() {
  # A late async response (including an empty miss) must not erase a match.
  _omp_zsh_predict_visible && return 0
  zle _omp_zsh_original_history_suggest -- "$@"
  local rc=$?
  # The async history widget runs its own `zle -R` outside line-pre-redraw.
  (( _OMP_ZSH_PREDICT_PENDING )) && _omp_zsh_predict_status
  return $rc
}

_omp_zsh_predict_right() {
  # zsh-autosuggestions treats *any* POSTDISPLAY as its own on Right.
  if _omp_zsh_predict_visible; then
    zle .forward-char
  else
    zle forward-char -w
  fi
}

_omp_zsh_predict_paint() {
  region_highlight=("${(@)region_highlight:#*memo=omp-zsh-predict}")
  if [[ -n "$_OMP_ZSH_PREDICT_SUFFIX" && "$_OMP_ZSH_PREDICT_KIND" != intent ]]; then
    local style=fg=8
    if [[ "$_OMP_ZSH_PREDICT_KIND" == next ]]; then
      style=fg=cyan
      [[ -n "${NO_COLOR:-}" ]] && style=bold,underline
    elif [[ -n "${NO_COLOR:-}" ]]; then
      style=underline
    fi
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
  _OMP_ZSH_PREDICT_PENDING=0
  _OMP_ZSH_PREDICT_CWD='' _OMP_ZSH_PREDICT_SESSION=''
  _OMP_ZSH_PREDICT_CHOICES=() _OMP_ZSH_PREDICT_INSERTED=''
  _omp_zsh_predict_clear
}

_omp_zsh_predict_disable() {
  # A stale socket or failed bridge must not spawn Bun on every key.
  (( _OMP_ZSH_PREDICT_PENDING )) && zle -R ''
  _omp_zsh_predict_finish
  _OMP_ZSH_PREDICT_FD=-2
  return 0
}

_omp_zsh_predict_send() {
  # An empty kind cancels the debounce without transmitting the new buffer.
  if [[ "$1" == next ]]; then
    zpty -w omp-zsh-predict "$_OMP_ZSH_PREDICT_REV" 2>/dev/null || _omp_zsh_predict_disable
    return
  fi
  zpty -w omp-zsh-predict "$_OMP_ZSH_PREDICT_REV"$'\t'"$1"$'\t'"${2:-}" 2>/dev/null || _omp_zsh_predict_disable
}

_omp_zsh_predict_show() {
  [[ "$1" == "$_OMP_ZSH_PREDICT_REV" && -n "$2" ]] && _omp_zsh_predict_current && _omp_zsh_predict_display_available || return 1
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
  while [[ "$_OMP_ZSH_PREDICT_PARTIAL" == *$'\n'* ]]; do
    line="${_OMP_ZSH_PREDICT_PARTIAL%%$'\n'*}"
    _OMP_ZSH_PREDICT_PARTIAL="${_OMP_ZSH_PREDICT_PARTIAL#*$'\n'}"
    _omp_zsh_predict_record "${line%$'\r'}"
  done
  return 0
}

_omp_zsh_predict_record() {
  local line="$1"
  if [[ "$line" == ready ]]; then
    _OMP_ZSH_PREDICT_READY=1
    _omp_zsh_predict_current && _omp_zsh_predict_send "$_OMP_ZSH_PREDICT_KIND" "$_OMP_ZSH_PREDICT_TEXT"
  elif [[ "$line" == predicting ]]; then
    _OMP_ZSH_PREDICT_PENDING=1
    _omp_zsh_predict_status
  elif [[ "$line" == choices || "$line" == choices$'\t'* ]]; then
    local -i pending=$_OMP_ZSH_PREDICT_PENDING had_choices=${#_OMP_ZSH_PREDICT_CHOICES}
    _OMP_ZSH_PREDICT_PENDING=0
    _OMP_ZSH_PREDICT_CHOICES=() _OMP_ZSH_PREDICT_INSERTED=''
    if [[ "$line" != choices ]]; then
      local values="${line#*$'\t'}"
      _OMP_ZSH_PREDICT_CHOICES=("${(@ps:\t:)values}")
    fi
    if [[ -z "$BUFFER" && -n "${_OMP_ZSH_PREDICT_CHOICES[1]:-}" && "$PWD" == "$_OMP_ZSH_PREDICT_CWD" &&
          "${OMP_ZSH_SESSION_ID:-}" == "$_OMP_ZSH_PREDICT_SESSION" ]]; then
      zle -R 'OMP: next prompt ready · type : then Space'
    elif [[ "$_OMP_ZSH_PREDICT_KIND" == next || ( "$_OMP_ZSH_PREDICT_KIND" == word && "$BUFFER" == ': '* && -n "${_OMP_ZSH_PREDICT_CHOICES[1]:-}" ) ]]; then
      _omp_zsh_predict_clear
      _omp_zsh_predict_redraw
      zle -R ''
    elif (( pending || had_choices )) && [[ -z "$BUFFER" || "$BUFFER" == ': '* ]]; then
      # Abstention or invalidation: drop the status, not a live word or history hint.
      zle -R ''
    fi
  elif _omp_zsh_predict_show "${line%%$'\t'*}" "${line#*$'\t'}"; then
    if [[ "$_OMP_ZSH_PREDICT_KIND" == intent ]]; then
      zle -R 'Shift-Right or Alt-Right: prefix with ": " to ask omp'
    else
      [[ "$_OMP_ZSH_PREDICT_KIND" == word ]] && _omp_zsh_predict_send shown
      _omp_zsh_predict_paint
      _omp_zsh_predict_status || zle -R
    fi
  fi
  return 0
}

# Status text lives below ZLE, never in POSTDISPLAY or the editable buffer.
_omp_zsh_predict_status() {
  (( _OMP_ZSH_PREDICT_PENDING )) && [[ -z "${_OMP_ZSH_GUARD_HINT:-}" && -z "${_OMP_ZSH_PREVIEW_DESCRIPTION:-}" &&
    ( -z "$BUFFER" || "$BUFFER" == ': '* ) && "$PWD" == "$_OMP_ZSH_PREDICT_CWD" &&
    "${OMP_ZSH_SESSION_ID:-}" == "$_OMP_ZSH_PREDICT_SESSION" ]] || return 1
  zle -R 'OMP: predicting…'
}

_omp_zsh_predict_redraw() {
  emulate -L zsh
  (( _OMP_ZSH_PREDICT_FD != -2 )) || return 0
  (( _OMP_ZSH_PREDICT_PENDING )) && _omp_zsh_predict_status
  local -a reply
  local previous="$_OMP_ZSH_PREDICT_KIND" REPLY
  [[ "$BUFFER" == "$_OMP_ZSH_PREDICT_INSERTED" ]] || _OMP_ZSH_PREDICT_INSERTED=''
  if [[ -n "$previous" ]]; then
    if _omp_zsh_predict_current && [[ "$POSTDISPLAY" == "$_OMP_ZSH_PREDICT_SUFFIX" || "$previous" == intent && -z "$POSTDISPLAY" ]]; then
      [[ -n "$POSTDISPLAY" ]] && _omp_zsh_predict_paint
      return 0
    fi
    _omp_zsh_predict_clear
  fi
  if (( ! PENDING && ! KEYS_QUEUED_COUNT )) && _omp_zsh_predict_eligible && _omp_zsh_predict_display_available && _omp_zsh_predict_candidate "$BUFFER"; then
    _OMP_ZSH_PREDICT_BUFFER="$BUFFER" _OMP_ZSH_PREDICT_KIND="${reply[1]}" _OMP_ZSH_PREDICT_TEXT="${reply[2]}"
  elif [[ -z "$previous" ]]; then
    return 0
  fi
  (( ++_OMP_ZSH_PREDICT_REV ))
  if [[ "$_OMP_ZSH_PREDICT_KIND" == next && -n "${reply[3]:-}" ]]; then
    POSTDISPLAY="${reply[3]}" _OMP_ZSH_PREDICT_SUFFIX="${reply[3]}"
    _omp_zsh_predict_paint
  fi
  # A matching edit needs no bridge round trip. Only a previous word or
  # intent query needs cancellation when ownership changes to the composer.
  [[ "$previous" == next && "$_OMP_ZSH_PREDICT_KIND" == next ]] && return 0
  if (( _OMP_ZSH_PREDICT_FD == -1 )); then
    _omp_zsh_predict_open
  elif (( _OMP_ZSH_PREDICT_READY )); then
    _omp_zsh_predict_send "$_OMP_ZSH_PREDICT_KIND" "$_OMP_ZSH_PREDICT_TEXT"
  fi
  return 0
}

_omp_zsh_predict_init() {
  # An interrupt can skip line-finish. Retire its bridge before a late reply
  # can paint the next line, even if that line is still empty.
  (( _OMP_ZSH_PREDICT_FD == -1 )) || _omp_zsh_predict_finish
  # Only the first prompt after an eligible turn needs a proactive lookup.
  # The daemon, not this one-shot hint, determines whether work is pending.
  (( _OMP_ZSH_PREDICT_WATCH )) || return 0
  _OMP_ZSH_PREDICT_WATCH=0
  [[ "$CONTEXT" == start && "$TERM" != dumb && -n "${OMP_ZSH_SESSION_ID:-}" &&
     "${OMP_ZSH_PREDICT_NEXT:-}" != 0 && "${OMP_ZSH_DAEMON:-}" != 0 ]] || return 0
  _omp_zsh_predict_open
}

_omp_zsh_predict_open() {
  emulate -L zsh
  local REPLY socket="$(_omp_zsh_daemon_socket_path)"
  if [[ ! -S "$socket" || ! -O "$socket" || "${OMP_ZSH_DAEMON:-}" == 0 ]]; then
    # Only word prediction can use a sessionless local RPC.
    [[ "${OMP_ZSH_PREDICT_WORD:-}" == 1 && "$BUFFER" == (': '*|':>'*|':;'*) ]] || return 0
    socket=''
  fi
  _OMP_ZSH_PREDICT_FD=-2
  zmodload zsh/zpty 2>/dev/null || return 0
  zpty -b omp-zsh-predict 'exec bun "${_OMP_ZSH_DIR}/src/next/predict-bridge.ts" "$socket" 2>/dev/null' || return 0
  _OMP_ZSH_PREDICT_FD=$REPLY
  _OMP_ZSH_PREDICT_CWD="$PWD" _OMP_ZSH_PREDICT_SESSION="${OMP_ZSH_SESSION_ID:-}"
  zle -F -w "$_OMP_ZSH_PREDICT_FD" _omp_zsh_predict_ready || _omp_zsh_predict_disable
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
      [[ "$_OMP_ZSH_PREDICT_KIND" == next ]] && _OMP_ZSH_PREDICT_INSERTED="$BUFFER"
      [[ "$_OMP_ZSH_PREDICT_KIND" == word ]] && _omp_zsh_predict_send accepted
      _omp_zsh_predict_clear
      return 0
    fi
  fi
  # Two keypresses may arrive before ZLE redraws. The inserted draft, not
  # the retired ghost, owns cycling until the user edits or leaves the line.
  if [[ -n "$_OMP_ZSH_PREDICT_INSERTED" && "$BUFFER" == "$_OMP_ZSH_PREDICT_INSERTED" && -z "$POSTDISPLAY" ]] &&
     (( ${#_OMP_ZSH_PREDICT_CHOICES} > 1 )) && _omp_zsh_predict_eligible; then
    local i
    for (( i=1; i <= ${#_OMP_ZSH_PREDICT_CHOICES}; ++i )); do
      if [[ "$BUFFER" == ": ${_OMP_ZSH_PREDICT_CHOICES[i]}" ]]; then
        BUFFER=": ${_OMP_ZSH_PREDICT_CHOICES[i % ${#_OMP_ZSH_PREDICT_CHOICES} + 1]}"
        CURSOR=${#BUFFER}
        _OMP_ZSH_PREDICT_INSERTED="$BUFFER"
        return 0
      fi
    done
  fi
  zle "${_OMP_ZSH_PREDICT_OLD[$WIDGET]:-undefined-key}"
}

_omp_zsh_predict_bind() {
  emulate -L zsh
  [[ "${OMP_ZSH_PREDICT_WORD:-}" == 1 || -n "${OMP_ZSH_INTENT_MODEL:-}" ||
     ( "${OMP_ZSH_PREDICT_NEXT:-}" != 0 && "${OMP_ZSH_DAEMON:-}" != 0 ) ]] || return 0
  autoload -Uz add-zle-hook-widget
  add-zle-hook-widget line-init _omp_zsh_predict_init
  add-zle-hook-widget line-pre-redraw _omp_zsh_predict_redraw
  add-zle-hook-widget line-finish _omp_zsh_predict_finish
  zle -N _omp_zsh_predict_ready
  local map widget prior arrow key
  if [[ "${widgets[autosuggest-suggest]:-}" == user:_zsh_autosuggest_widget_suggest ]]; then
    zle -A autosuggest-suggest _omp_zsh_original_history_suggest
    zle -N autosuggest-suggest _omp_zsh_predict_history
    zle -N _omp_zsh_predict_right
    for map in emacs viins; do
      for arrow in $'\e[C' $'\eOC'; do
        [[ "$(bindkey -M "$map" "$arrow" 2>/dev/null)" == *' forward-char' ]] && bindkey -M "$map" "$arrow" _omp_zsh_predict_right
      done
    done
  fi
  for map in emacs viins; do
    for key in $'\e[1;2C' $'\e[1;3C'; do
      # Shift and Alt may have different original actions in each keymap.
      widget="_omp_zsh_predict_accept_$map"
      [[ "$key" == $'\e[1;2C' ]] && widget+='_shift'
      prior="$(bindkey -M "$map" "$key" 2>/dev/null)"
      [[ "$prior" == *' "'* ]] && continue  # preserve user string macros
      prior="${prior##* }"
      [[ "$prior" == "$widget" ]] || _OMP_ZSH_PREDICT_OLD[$widget]="$prior"
      zle -N "$widget" _omp_zsh_predict_accept
      bindkey -M "$map" "$key" "$widget"
    done
  done
}
