# Shared workflow dispatch. Keep user argv intact; the parser owns option values,
# --, aliases, controls and routing. Only the two launcher CLIs consume an extra --.
_omp_zsh_workflow() {
  local command_name="$1" raw_args="$2" route state_file rc
  local -a spellings=() words=() flags=()
  if [[ -n "$raw_args" ]]; then
    spellings=("${(@Z+n+)raw_args}")
    words=("${(@Q)spellings}")
  fi
  route=$(command bun "${_OMP_ZSH_DIR}/src/next/workflow-options.ts" route "$command_name" "${words[@]}") || return 1
  # Unquoted newlines separate words, not commands. Keep them when joining
  # adjacent prose, never when they separate an option, value or subcommand.
  if [[ "$raw_args" == *$'\n'* ]]; then
    local indices=":${route#*:}:" rest="$raw_args" spelling gap
    local -a joined=()
    local -i i=0
    for spelling in "${spellings[@]}"; do
      (( ++i ))
      gap="${rest%%"$spelling"*}"
      rest="${rest#*"$spelling"}"
      if [[ "$gap" == *$'\n'* && "$indices" == *":$((i-2)):$((i-1)):"* ]]; then
        joined[-1]+="${gap}${words[i]}"
      else
        joined+=("${words[i]}")
      fi
    done
    words=("${joined[@]}")
  fi
  route="${route%%:*}"
  if [[ "$command_name" == (plan|p) ]]; then
    shift words
  fi

  if [[ "$command_name" == hyperplan ]]; then
    _omp_zsh_prune_stale_session || true
    bun "${_OMP_ZSH_DIR}/src/next/team/hyperplan.ts" "$$" "${words[@]}"
    return $?
  fi
  case "$route" in
    ulw-plan|show|edit|list|save|approve|review)
      local -a plan_cmd=(bun "${_OMP_ZSH_DIR}/src/next/plan-workflow.ts" "$route"
        --cwd "$PWD" --session "${OMP_ZSH_SESSION_ID:-}" --session-file "${OMP_ZSH_SESSION_FILE:-}" "${words[@]}")
      if [[ "$route" == ulw-plan && -n "$OMP_ZSH_SESSION_ID" ]]; then
        _omp_zsh_daemon_with_lease_released "${plan_cmd[@]}"
      else
        "${plan_cmd[@]}"
      fi
      return $?
      ;;
    verify)
      flags=(--cwd "$PWD")
      [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && flags+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
      bun "${_OMP_ZSH_DIR}/src/next/verify-gate.ts" "${flags[@]}" "${words[@]}"
      return $?
      ;;
    boulder)
      bun "${_OMP_ZSH_DIR}/src/next/orchestrator.ts" boulder --cwd "$PWD" "${words[@]}"
      return $?
      ;;
  esac

  _omp_zsh_prune_stale_session || true
  [[ -n "$OMP_ZSH_MODEL_OVERRIDE" ]] && flags+=(--model "$OMP_ZSH_MODEL_OVERRIDE")
  # Preserve the resume subcommand so the same grammar consumes it on both transports.
  local engine="${route#bg-}"
  [[ "$command_name" == (boulder|bd) ]] && engine=boulder
  if [[ "$route" == bg-* ]]; then
    flags+=(--shell-pid "$$" --cwd "$PWD")
    if [[ "$engine" != goal ]]; then
      bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" orch-start "${flags[@]}" -- "$engine" "${words[@]}"
      return $?
    fi
  fi

  state_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-state.XXXXXX") || return 1
  flags+=(--state-file "$state_file")
  [[ -n "$OMP_ZSH_SESSION_ID" ]] && flags+=(--session "$OMP_ZSH_SESSION_ID")
  local goal_ack_file=""
  if [[ -n "${OMP_ZSH_SERVICE_TIER:-}" && "$route" == (goal|goal-control|bg-goal) ]]; then
    flags+=(--service-tier "$OMP_ZSH_SERVICE_TIER")
  fi
  if [[ "$route" == bg-goal ]]; then
    bun "${_OMP_ZSH_DIR}/src/daemon/client.ts" goal-bg "${flags[@]}" -- "${words[@]}"
  elif [[ "$route" == (goal|goal-control) ]]; then
    local dir
    for dir in "${OMP_ZSH_EXTRA_DIRS[@]}"; do
      [[ -n "$dir" ]] && flags+=(--add-dir "$dir")
    done
    if [[ "$route" == goal ]]; then
      _omp_zsh_git_capture_turn_snapshot || true
      if _omp_zsh_term_collect_delta "$OMP_ZSH_SESSION_ID"; then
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
      fi
    fi
    _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/goal.ts" "${flags[@]}" -- "${words[@]}"
  else
    [[ -n "$OMP_ZSH_SESSION_FILE" ]] && flags+=(--session-file "$OMP_ZSH_SESSION_FILE")
    _omp_zsh_daemon_with_lease_released bun "${_OMP_ZSH_DIR}/src/next/orchestrator.ts" "$engine" --cwd "$PWD" "${flags[@]}" "${words[@]}"
  fi
  rc=$?
  if [[ -s "$state_file" ]]; then
    source "$state_file"
    export OMP_ZSH_SESSION_ID OMP_ZSH_SESSION_FILE OMP_ZSH_MODEL
    # Background goal state came from the resident host; don't sync it back
    # into a running turn (or release its lease).
    [[ "$route" == bg-goal ]] || _omp_zsh_daemon_sync_session_if_running
  fi
  if [[ -n "$goal_ack_file" ]]; then
    _omp_zsh_term_apply_ack "$goal_ack_file" "$OMP_ZSH_SESSION_ID"
    rm -f "$goal_ack_file"
  fi
  rm -f "$state_file"
  return $rc
}
