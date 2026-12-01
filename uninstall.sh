#!/bin/sh
set -eu

INSTALL_DIR=""
BIN_DIR="${OMP_ZSH_BIN_DIR:-$HOME/.local/bin}"
ZSHRC="${ZDOTDIR:-$HOME}/.zshrc"
STARSHIP_CFG="${STARSHIP_CONFIG:-$HOME/.config/starship.toml}"
MODE_OMZ=0
MODE_SIDE_BY_SIDE=0
KEEP_FILES=0
MARKER_START="# >>> omp-zsh >>>"
MARKER_END="# <<< omp-zsh <<<"

usage() {
  cat <<'EOF'
Uninstall omp-zsh from your Zsh environment.

Usage:
  omp-zsh uninstall [options]
  ./uninstall.sh [options]

Options:
  --dir <path>            Installation directory to remove
                          (default: ${XDG_DATA_HOME:-~/.local/share}/omp-zsh, or omp-zsh-next with --side-by-side)
  --side-by-side          Remove only a side-by-side omp-zsh-next install (leaves mainline omp-zsh,
                          .zshrc, and starship.toml completely untouched)
  --omz                   Target Oh My Zsh custom plugin directory
  --bin-dir <path>        Directory containing symlinks (default: ~/.local/bin)
  --zshrc <path>          Zsh config file to clean (default: ${ZDOTDIR:-~}/.zshrc)
  --starship-config <p>   Starship config path to clean (default: ~/.config/starship.toml)
  --keep-files            Remove config blocks and symlinks, keep installation directory
  -h, --help              Show this help
EOF
}

remove_marked_block() {
  target_file="$1"
  [ -f "$target_file" ] || return 0
  grep -Fq "$MARKER_START" "$target_file" 2>/dev/null || return 0

  tmp_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-clean.XXXXXX")
  awk -v s="$MARKER_START" -v e="$MARKER_END" '
    $0 == s { skip = 1; next }
    $0 == e { skip = 0; next }
    !skip { lines[++n] = $0 }
    END {
      while (n > 0 && lines[n] ~ /^[[:space:]]*$/) n--
      for (i = 1; i <= n; i++) print lines[i]
    }
  ' "$target_file" > "$tmp_file"
  mv "$tmp_file" "$target_file"
  printf '  Removed omp-zsh block from %s\n' "$target_file"
}

remove_managed_symlink() {
  link_path="$1"
  expected_suffix="$2"
  [ -L "$link_path" ] || return 0
  target=$(readlink "$link_path" 2>/dev/null || true)
  case "$target" in
    *"$expected_suffix")
      rm -f "$link_path"
      printf '  Removed symlink %s\n' "$link_path"
      ;;
  esac
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      [ $# -ge 2 ] || { printf 'Missing value for --dir\n' >&2; exit 1; }
      INSTALL_DIR="$2"
      shift 2
      ;;
    --omz)
      MODE_OMZ=1
      shift
      ;;
    --side-by-side|--isolated)
      MODE_SIDE_BY_SIDE=1
      shift
      ;;
    --bin-dir)
      [ $# -ge 2 ] || { printf 'Missing value for --bin-dir\n' >&2; exit 1; }
      BIN_DIR="$2"
      shift 2
      ;;
    --zshrc)
      [ $# -ge 2 ] || { printf 'Missing value for --zshrc\n' >&2; exit 1; }
      ZSHRC="$2"
      shift 2
      ;;
    --starship-config)
      [ $# -ge 2 ] || { printf 'Missing value for --starship-config\n' >&2; exit 1; }
      STARSHIP_CFG="$2"
      shift 2
      ;;
    --keep-files)
      KEEP_FILES=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown option: %s\n' "$1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [ -z "$INSTALL_DIR" ]; then
  if [ "$MODE_SIDE_BY_SIDE" -eq 1 ]; then
    INSTALL_DIR="${OMP_ZSH_NEXT_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/omp-zsh-next}"
  elif [ "$MODE_OMZ" -eq 1 ]; then
    INSTALL_DIR="${ZSH_CUSTOM:-$HOME/.oh-my-zsh/custom}/plugins/omp-zsh"
  else
    INSTALL_DIR="${OMP_ZSH_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/omp-zsh}"
  fi
fi

if [ "$MODE_SIDE_BY_SIDE" -eq 1 ]; then
  printf 'Uninstalling side-by-side omp-zsh-next (leaving mainline omp-zsh intact)...\n'
  remove_managed_symlink "$BIN_DIR/omp-zsh-next" "/bin/omp-zsh"
else
  printf 'Uninstalling omp-zsh...\n'
  remove_marked_block "$ZSHRC"
  remove_marked_block "$STARSHIP_CFG"
  remove_managed_symlink "$BIN_DIR/omp-zsh" "/bin/omp-zsh"
  remove_managed_symlink "$BIN_DIR/omp-starship-model" "/bin/omp-starship-model"
fi

if [ "$KEEP_FILES" -eq 0 ] && [ -d "$INSTALL_DIR" ]; then
  case "$INSTALL_DIR" in
    ""|"/"|"$HOME")
      printf '  Refusing to remove unsafe path: %s\n' "$INSTALL_DIR" >&2
      ;;
    *)
      if [ -f "$INSTALL_DIR/omp-zsh.plugin.zsh" ]; then
        rm -rf "$INSTALL_DIR"
        printf '  Removed %s\n' "$INSTALL_DIR"
      else
        printf '  Skipped %s (does not look like an omp-zsh install)\n' "$INSTALL_DIR"
      fi
      ;;
  esac
fi

printf 'Done. Reload your shell with: exec zsh\n'
