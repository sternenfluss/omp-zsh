# Kept in src/ so archive and Git installs use the same editor code. Preview is
# advisory; Enter rechecks the expanded draft before any history or dispatch.
typeset -g _OMP_ZSH_GUARD_DRAFT='' _OMP_ZSH_GUARD_KEY='' _OMP_ZSH_GUARD_WORD='' _OMP_ZSH_GUARD_EDITS=''
typeset -g _OMP_ZSH_GUARD_APPROVED='' _OMP_ZSH_GUARD_HINT='' _OMP_ZSH_PREVIEW_BUFFER='' _OMP_ZSH_PREVIEW_DESCRIPTION=''
typeset -gi _OMP_ZSH_GUARD_PLUGIN=0 _OMP_ZSH_PREVIEW_FD=-1 _OMP_ZSH_PREVIEW_REV=0 _OMP_ZSH_PREVIEW_READY=0 _OMP_ZSH_PREVIEW_REVIEW=0
typeset -ga _OMP_ZSH_PREVIEW_RANGES=()

_omp_zsh_guard_reset() {
  _OMP_ZSH_GUARD_DRAFT='' _OMP_ZSH_GUARD_KEY='' _OMP_ZSH_GUARD_WORD='' _OMP_ZSH_GUARD_EDITS=''
  _OMP_ZSH_GUARD_APPROVED='' _OMP_ZSH_GUARD_HINT=''
  _OMP_ZSH_PREVIEW_REVIEW=0
}

_omp_zsh_intent_candidate() {
  [[ "$1" == :* && "$1" != (::*|':!'*|:run[[:space:]]*|:help|:abort|:stop) ]] || return 1
  [[ "$1" == (*ultrathink*|*chillax*|*orchestrate*|*workflowz*|*jevify*|:ulw*|:ultrawork*|:hyperplan[[:space:]]*|:goal[[:space:]]*|':>'*|:ralph[[:space:]]*|:loop[[:space:]]*|:plan[[:space:]]*|:p[[:space:]]*|:uplan[[:space:]]*|:uexec[[:space:]]*|:start-work[[:space:]]*|:verify[[:space:]]*|:vg[[:space:]]*|:boulder[[:space:]]*|:bd[[:space:]]*) ]] && return 0
  [[ "${OMP_ZSH_INTENT_GATE:-0}" == 1 && "${1:l}" == (*ulw*|*ultrawork*|*think*) ]]
}

# Preserve shell spelling for highlight positions, along with the exact words
# used by the workflow parser. Never lex ordinary prose as a shell command.
_omp_zsh_draft_fields() {
  local line="$1" verb="${1#:}" arg tok
  reply=("$_OMP_ZSH_GUARD_APPROVED" "$line")
  [[ "$verb" == [[:space:]]* ]] && return 0
  if [[ "${verb[1]}" == '>' ]]; then
    arg="${verb[2,-1]}" verb='>'
  else
    verb="${verb%%[[:space:]]*}"
    arg="${line[${#verb}+2,-1]}"
  fi
  case "$verb" in
    goal|'>'|loop|ralph|ulw-plan|uplan|hyperplan|start-work|ulw-execute|uexec|plan|p|architect|arch|tan|verify|vg|boulder|bd)
      [[ -n "${arg//[[:space:]]/}" ]] || return 0
      for tok in "${(@Z+n+)arg}"; do
        reply+=("$tok" "${(Q)tok}")
      done ;;
  esac
}

_omp_zsh_guard_accept() {
  emulate -L zsh
  local draft="$1" response guard_key
  local -a reply values
  _OMP_ZSH_GUARD_PLUGIN=0
  _omp_zsh_intent_candidate "$draft" || return 0
  if [[ "$draft" == *$'\0'* ]]; then
    zle -M 'Remove NUL characters before sending this prompt.'
    return 1
  fi
  if [[ "$_OMP_ZSH_GUARD_DRAFT" != "$BUFFER" ]]; then
    _omp_zsh_guard_reset
  fi
  _omp_zsh_draft_fields "$draft"
  response=$(print -rn -- "${(pj:\0:)reply}" | OMP_ZSH_INTENT_GATE="${OMP_ZSH_INTENT_GATE:-0}" \
    OMP_ZSH_MAGIC_KEYWORDS="${OMP_ZSH_MAGIC_KEYWORDS:-smart}" bun "${_OMP_ZSH_DIR}/src/next/intent-review.ts") || {
      zle -M 'Could not review the prompt; draft kept.'
      return 1
    }
  values=("${(@0)response}")
  if [[ "${values[6]}" != end ]]; then
    zle -M 'Incomplete intent review; draft kept.'
    return 1
  fi
  guard_key="${values[2]}:${PWD}:${OMP_ZSH_SESSION_ID:-}:${HISTNO:-0}"
  if [[ -n "$_OMP_ZSH_GUARD_APPROVED" && "$_OMP_ZSH_GUARD_KEY" != "$guard_key" ]]; then
    _omp_zsh_guard_reset
    zle -M 'Intent changed. Review the draft again.'
    return 1
  fi
  if [[ "${values[1]}" == send ]]; then
    _omp_zsh_guard_reset
    return 0
  fi
  if [[ "${values[1]}" == confirm && "$_OMP_ZSH_GUARD_KEY" == "$guard_key" && "${LASTWIDGET:-}" == (accept-line|_omp_zsh_preview_ready) ]] &&
     (( ! PENDING && ! KEYS_QUEUED_COUNT )); then
    _OMP_ZSH_GUARD_PLUGIN=1
    _omp_zsh_guard_reset
    return 0
  fi
  _OMP_ZSH_GUARD_DRAFT="$BUFFER" _OMP_ZSH_GUARD_KEY='' _OMP_ZSH_GUARD_WORD='' _OMP_ZSH_GUARD_EDITS=''
  _OMP_ZSH_GUARD_HINT="${values[5]}"
  if [[ "${values[1]}" != blocked ]]; then
    # Never let a pasted newline or queued second Enter authorize a trigger.
    if (( ! PENDING && ! KEYS_QUEUED_COUNT )); then
      _OMP_ZSH_GUARD_KEY="$guard_key"
      _OMP_ZSH_GUARD_WORD="${values[3]}" _OMP_ZSH_GUARD_EDITS="${values[4]}"
    fi
    if [[ "${values[1]}" == confirm ]]; then
      _OMP_ZSH_GUARD_HINT+=$'\nEnter: send as written · '
    elif [[ -n "${values[3]}" ]]; then
      _OMP_ZSH_GUARD_HINT+=$'\nAlt-K: authorize '"${values[3]} · "
    else
      _OMP_ZSH_GUARD_HINT+=$'\nUse an explicit :keyword alias · '
    fi
    _OMP_ZSH_GUARD_HINT+='Alt-L: make literal · edit to cancel'
    _OMP_ZSH_PREVIEW_REVIEW=1
    (( _OMP_ZSH_PREVIEW_READY )) && _omp_zsh_preview_send
  fi
  zle -M "$_OMP_ZSH_GUARD_HINT"
  return 1
}

_omp_zsh_literal_widget() {
  emulate -L zsh
  if [[ -z "$_OMP_ZSH_GUARD_EDITS" || "$_OMP_ZSH_GUARD_DRAFT" != "$BUFFER" ]]; then
    zle "${_OMP_ZSH_OLD_LITERAL[$KEYMAP]:-down-case-word}"
    return
  fi
  local REPLY line range
  _omp_zsh_expand_paste_markers "$BUFFER"
  line="$REPLY"
  local -a edits=("${(@s:,:)_OMP_ZSH_GUARD_EDITS}")
  local -i i start end
  for (( i=${#edits}; i>0; --i )); do
    range="${edits[i]}"
    start=${range%:*} end=${range#*:}
    line="${line[1,start]}"'`'"${line[start+1,end]}"'`'"${line[end+1,-1]}"
  done
  BUFFER="$line"
  CURSOR=${#BUFFER}
  _omp_zsh_guard_reset
}

_omp_zsh_authorize_widget() {
  if [[ -z "$_OMP_ZSH_GUARD_WORD" || "$_OMP_ZSH_GUARD_DRAFT" != "$BUFFER" ]] || (( PENDING || KEYS_QUEUED_COUNT )); then
    zle "${_OMP_ZSH_OLD_AUTHORIZE[$KEYMAP]:-undefined-key}"
    return
  fi
  _OMP_ZSH_GUARD_APPROVED+="${_OMP_ZSH_GUARD_APPROVED:+,}$_OMP_ZSH_GUARD_WORD"
  zle -M "Authorized $_OMP_ZSH_GUARD_WORD on this draft only. Enter to review and send."
  _OMP_ZSH_GUARD_WORD='' _OMP_ZSH_GUARD_EDITS='' _OMP_ZSH_GUARD_HINT=''
}

# One private, nonblocking child only while editing a candidate. No use of
# coproc (which belongs to the user), no timer process, no redraw on idle lines.
_omp_zsh_preview_close() {
  if (( _OMP_ZSH_PREVIEW_FD >= 0 )); then
    zle -F "$_OMP_ZSH_PREVIEW_FD" 2>/dev/null
    zpty -d omp-zsh-preview 2>/dev/null
    _OMP_ZSH_PREVIEW_FD=-1
  fi
  _OMP_ZSH_PREVIEW_BUFFER='' _OMP_ZSH_PREVIEW_DESCRIPTION=''
  _OMP_ZSH_PREVIEW_READY=0 _OMP_ZSH_PREVIEW_REVIEW=0
  _OMP_ZSH_PREVIEW_RANGES=()
}

_omp_zsh_guard_finish() {
  _omp_zsh_preview_close
  _omp_zsh_guard_reset
}

_omp_zsh_preview_send() {
  local -a reply
  local kind=preview
  (( _OMP_ZSH_PREVIEW_REVIEW )) && kind=review
  _omp_zsh_draft_fields "$_OMP_ZSH_PREVIEW_BUFFER"
  local frame="$kind"$'\x1f'"${(pj:\x1f:)reply}"
  frame="${frame//\%/%25}"
  frame="${frame//$'\n'/%0A}"
  frame="${frame//$'\r'/%0D}"
  zpty -w omp-zsh-preview "${_OMP_ZSH_PREVIEW_REV}"$'\x1f'"$frame" || _omp_zsh_preview_close
}

_omp_zsh_preview_ready() {
  emulate -L zsh
  local line data
  if [[ -n "${2:-}" ]] || ! zpty -r omp-zsh-preview line $'*\n'; then
    _omp_zsh_preview_close
    return
  fi
  if [[ "$line" == ready* ]]; then
    _OMP_ZSH_PREVIEW_READY=1
    _omp_zsh_preview_send
    return
  fi
  [[ "${line%%|*}" == "$_OMP_ZSH_PREVIEW_REV" && "$BUFFER" == "$_OMP_ZSH_PREVIEW_BUFFER" ]] || return 0
  data="${line#*|}"
  _OMP_ZSH_PREVIEW_DESCRIPTION="${data%%|*}"
  data="${data#*|}" data="${data%%$'\n'*}" data="${data%$'\r'}"
  _OMP_ZSH_PREVIEW_RANGES=("${(@s:;:)data}")
  # zle -R from an fd callback does not invoke line-pre-redraw.
  _omp_zsh_preview_paint
  [[ -z "$_OMP_ZSH_GUARD_HINT" ]] && zle -R "$_OMP_ZSH_PREVIEW_DESCRIPTION"
}

_omp_zsh_preview_paint() {
  local range
  region_highlight=("${(@)region_highlight:#*memo=omp-zsh-intent}")
  for range in "${_OMP_ZSH_PREVIEW_RANGES[@]}"; do
    [[ -n "$range" ]] && region_highlight+=("$range memo=omp-zsh-intent")
  done
  return 0
}

_omp_zsh_preview_redraw() {
  emulate -L zsh
  if [[ -n "$_OMP_ZSH_GUARD_DRAFT" && ( "$BUFFER" != "$_OMP_ZSH_GUARD_DRAFT" || "${LASTWIDGET:-}" != (accept-line|_omp_zsh_authorize_widget|_omp_zsh_preview_ready) ) ]]; then
    _omp_zsh_guard_reset
  fi
  local mode="${OMP_ZSH_MAGIC_HIGHLIGHT:-gradient}" REPLY
  if [[ "$CONTEXT" != start || "$mode" == off || -n "${NO_COLOR:-}" || "$TERM" == dumb || "$BUFFER" == *$'\x1f'* ]] ||
     (( ${#BUFFER} > 1600 )) || ! _omp_zsh_intent_candidate "$BUFFER"; then
    if [[ -n "$_OMP_ZSH_PREVIEW_BUFFER" ]]; then
      _omp_zsh_preview_close
      _omp_zsh_preview_paint
    fi
    return 0
  fi
  if [[ "$BUFFER" != "$_OMP_ZSH_PREVIEW_BUFFER" ]]; then
    _OMP_ZSH_PREVIEW_BUFFER="$BUFFER" _OMP_ZSH_PREVIEW_DESCRIPTION=''
    _OMP_ZSH_PREVIEW_RANGES=()
    (( ++_OMP_ZSH_PREVIEW_REV ))
    if (( _OMP_ZSH_PREVIEW_FD < 0 )); then
      zmodload zsh/zpty 2>/dev/null || return 0
      [[ "$mode" == (static|gradient|shimmer) ]] || mode=static
      [[ -n "${REDUCE_MOTION:-}" ]] && mode=static
      [[ "$TERM" != *256color* && -z "${COLORTERM:-}" ]] && mode=static
      local -x OMP_ZSH_MAGIC_KEYWORDS="${OMP_ZSH_MAGIC_KEYWORDS:-smart}" OMP_ZSH_INTENT_GATE="${OMP_ZSH_INTENT_GATE:-0}"
      zpty -b omp-zsh-preview 'exec bun "${_OMP_ZSH_DIR}/src/next/intent-preview.ts" "$mode"' || return 0
      _OMP_ZSH_PREVIEW_FD=$REPLY
      zle -F -w "$_OMP_ZSH_PREVIEW_FD" _omp_zsh_preview_ready
    elif (( _OMP_ZSH_PREVIEW_READY )); then
      _omp_zsh_preview_send
    fi
  fi
  _omp_zsh_preview_paint
}

typeset -gA _OMP_ZSH_OLD_LITERAL _OMP_ZSH_OLD_AUTHORIZE
_omp_zsh_intent_bind() {
  emulate -L zsh
  autoload -Uz add-zle-hook-widget
  add-zle-hook-widget line-pre-redraw _omp_zsh_preview_redraw
  add-zle-hook-widget line-finish _omp_zsh_guard_finish
  zle -N _omp_zsh_preview_ready
  zle -N _omp_zsh_literal_widget
  zle -N _omp_zsh_authorize_widget
  local map widget
  for map in emacs viins; do
    widget="${$(bindkey -M "$map" '^[l' 2>/dev/null)##* }"
    [[ "$widget" == _omp_zsh_literal_widget ]] || _OMP_ZSH_OLD_LITERAL[$map]="$widget"
    widget="${$(bindkey -M "$map" '^[k' 2>/dev/null)##* }"
    [[ "$widget" == _omp_zsh_authorize_widget ]] || _OMP_ZSH_OLD_AUTHORIZE[$map]="$widget"
    bindkey -M "$map" '^[l' _omp_zsh_literal_widget
    bindkey -M "$map" '^[k' _omp_zsh_authorize_widget
  done
}
