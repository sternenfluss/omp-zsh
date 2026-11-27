#!/bin/sh
set -eu

REPO_URL="${OMP_ZSH_REPO:-https://github.com/sternenfluss/omp-zsh.git}"
REPO_REF="${OMP_ZSH_REF:-}"

INSTALL_DIR=""
BIN_DIR="${OMP_ZSH_BIN_DIR:-$HOME/.local/bin}"
ZSHRC="${ZDOTDIR:-$HOME}/.zshrc"
STARSHIP_CFG="${STARSHIP_CONFIG:-$HOME/.config/starship.toml}"

MODE_LINK=0
MODE_OMZ=0
EDIT_ZSHRC=1
EDIT_BIN=1
EDIT_STARSHIP="auto" # auto | yes | no

MARKER_START="# >>> omp-zsh >>>"
MARKER_END="# <<< omp-zsh <<<"

usage() {
  cat <<'EOF'
Install omp-zsh into your Zsh environment.

Usage:
  ./install.sh [options]
  curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/HEAD/install.sh | sh
  curl -fsSL https://raw.githubusercontent.com/sternenfluss/omp-zsh/HEAD/install.sh | sh -s -- [options]

Options:
  --dir <path>            Installation directory
                          (default: ${XDG_DATA_HOME:-~/.local/share}/omp-zsh)
  --link                  Use the local checkout in-place instead of copying/cloning
  --omz                   Install as an Oh My Zsh custom plugin
  --bin-dir <path>        Symlink omp-zsh & omp-starship-model here (default: ~/.local/bin)
  --no-bin                Skip creating symlinks in --bin-dir
  --zshrc <path>          Zsh config file to update (default: ${ZDOTDIR:-~}/.zshrc)
  --no-zshrc              Do not modify .zshrc
  --starship              Create/update Starship config with [custom.omp]
  --starship-config <p>   Starship config path (default: ~/.config/starship.toml)
  --no-starship           Do not modify Starship config
  --repo <url>            Git repository URL when cloning
  --ref <branch>          Git branch or tag when cloning (default: repository HEAD)
  -h, --help              Show this help
EOF
}

resolve_dir() {
  target="$1"
  while [ -L "$target" ]; do
    dir=$(CDPATH= cd -- "$(dirname -- "$target")" && pwd)
    link=$(readlink "$target")
    case "$link" in
      /*) target="$link" ;;
      *) target="$dir/$link" ;;
    esac
  done
  CDPATH= cd -- "$(dirname -- "$target")" && pwd
}

upsert_marked_block() {
  target_file="$1"
  block_content="$2"

  mkdir -p "$(dirname -- "$target_file")"
  if [ ! -f "$target_file" ]; then
    : > "$target_file"
  fi

  tmp_file=$(mktemp "${TMPDIR:-/tmp}/omp-zsh-edit.XXXXXX")
  awk -v s="$MARKER_START" -v e="$MARKER_END" '
    $0 == s { skip = 1; next }
    $0 == e { skip = 0; next }
    !skip { lines[++n] = $0 }
    END {
      while (n > 0 && lines[n] ~ /^[[:space:]]*$/) n--
      for (i = 1; i <= n; i++) print lines[i]
    }
  ' "$target_file" > "$tmp_file"

  # Ensure a blank line before appending if file is non-empty
  if [ -s "$tmp_file" ]; then
    printf '\n' >> "$tmp_file"
  fi
  printf '%s\n%s\n%s\n' "$MARKER_START" "$block_content" "$MARKER_END" >> "$tmp_file"
  mv "$tmp_file" "$target_file"
}

format_home_path() {
  p="$1"
  case "$p" in
    "$HOME"/*)
      rel="${p#"$HOME"/}"
      printf '"$HOME/%s"' "$rel"
      ;;
    *)
      printf "'%s'" "$(printf '%s' "$p" | sed "s/'/'\\\\''/g")"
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
    --link)
      MODE_LINK=1
      shift
      ;;
    --omz)
      MODE_OMZ=1
      shift
      ;;
    --bin-dir)
      [ $# -ge 2 ] || { printf 'Missing value for --bin-dir\n' >&2; exit 1; }
      BIN_DIR="$2"
      shift 2
      ;;
    --no-bin)
      EDIT_BIN=0
      shift
      ;;
    --zshrc)
      [ $# -ge 2 ] || { printf 'Missing value for --zshrc\n' >&2; exit 1; }
      ZSHRC="$2"
      shift 2
      ;;
    --no-zshrc)
      EDIT_ZSHRC=0
      shift
      ;;
    --starship)
      EDIT_STARSHIP="yes"
      shift
      ;;
    --starship-config)
      [ $# -ge 2 ] || { printf 'Missing value for --starship-config\n' >&2; exit 1; }
      STARSHIP_CFG="$2"
      shift 2
      ;;
    --no-starship)
      EDIT_STARSHIP="no"
      shift
      ;;
    --repo)
      [ $# -ge 2 ] || { printf 'Missing value for --repo\n' >&2; exit 1; }
      REPO_URL="$2"
      shift 2
      ;;
    --ref)
      [ $# -ge 2 ] || { printf 'Missing value for --ref\n' >&2; exit 1; }
      REPO_REF="$2"
      shift 2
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

LOCAL_CHECKOUT=""
if [ -n "${0:-}" ] && [ -f "$0" ]; then
  candidate_dir=$(resolve_dir "$0")
  if [ -f "$candidate_dir/omp-zsh.plugin.zsh" ]; then
    LOCAL_CHECKOUT="$candidate_dir"
  fi
fi

if [ -z "$INSTALL_DIR" ]; then
  if [ "$MODE_LINK" -eq 1 ]; then
    if [ -z "$LOCAL_CHECKOUT" ]; then
      printf 'Error: --link requires running install.sh from a local omp-zsh checkout.\n' >&2
      exit 1
    fi
    INSTALL_DIR="$LOCAL_CHECKOUT"
  elif [ "$MODE_OMZ" -eq 1 ]; then
    INSTALL_DIR="${ZSH_CUSTOM:-$HOME/.oh-my-zsh/custom}/plugins/omp-zsh"
  else
    INSTALL_DIR="${OMP_ZSH_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/omp-zsh}"
  fi
fi

printf 'Installing omp-zsh...\n'

if [ "$MODE_LINK" -eq 1 ]; then
  printf '  Using local checkout: %s\n' "$INSTALL_DIR"
elif [ -n "$LOCAL_CHECKOUT" ]; then
  src_real=$(CDPATH= cd -- "$LOCAL_CHECKOUT" && pwd)
  mkdir -p "$INSTALL_DIR"
  dst_real=$(CDPATH= cd -- "$INSTALL_DIR" && pwd)
  if [ "$src_real" != "$dst_real" ]; then
    printf '  Copying files from %s -> %s\n' "$src_real" "$dst_real"
    rm -rf "$dst_real/bin" "$dst_real/src"
    cp "$src_real/omp-zsh.plugin.zsh" "$dst_real/"
    [ -f "$src_real/package.json" ] && cp "$src_real/package.json" "$dst_real/"
    [ -f "$src_real/README.md" ] && cp "$src_real/README.md" "$dst_real/"
    [ -f "$src_real/install.sh" ] && cp "$src_real/install.sh" "$dst_real/"
    [ -f "$src_real/uninstall.sh" ] && cp "$src_real/uninstall.sh" "$dst_real/"
    cp -R "$src_real/bin" "$dst_real/bin"
    cp -R "$src_real/src" "$dst_real/src"
  else
    printf '  Already at %s\n' "$dst_real"
  fi
  INSTALL_DIR="$dst_real"
else
  if ! command -v git >/dev/null 2>&1; then
    printf 'Error: git is required to clone %s\n' "$REPO_URL" >&2
    exit 1
  fi
  if [ -d "$INSTALL_DIR/.git" ]; then
    printf '  Updating existing checkout in %s\n' "$INSTALL_DIR"
    if [ -n "$REPO_REF" ]; then
      git -C "$INSTALL_DIR" pull --ff-only origin "$REPO_REF"
    else
      git -C "$INSTALL_DIR" pull --ff-only
    fi
  elif [ -e "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
    printf 'Error: %s already exists and is not a git repo. Pass --dir or remove it first.\n' "$INSTALL_DIR" >&2
    exit 1
  else
    mkdir -p "$(dirname -- "$INSTALL_DIR")"
    if [ -n "$REPO_REF" ]; then
      printf '  Cloning %s (%s) -> %s\n' "$REPO_URL" "$REPO_REF" "$INSTALL_DIR"
      git clone --depth 1 --branch "$REPO_REF" "$REPO_URL" "$INSTALL_DIR"
    else
      printf '  Cloning %s -> %s\n' "$REPO_URL" "$INSTALL_DIR"
      git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
    fi
  fi
  INSTALL_DIR=$(CDPATH= cd -- "$INSTALL_DIR" && pwd)
fi

chmod +x \
  "$INSTALL_DIR/bin/omp-zsh" \
  "$INSTALL_DIR/bin/omp-starship-model" \
  "$INSTALL_DIR/src/runner.ts" \
  "$INSTALL_DIR/src/cli.ts"
[ -f "$INSTALL_DIR/install.sh" ] && chmod +x "$INSTALL_DIR/install.sh"
[ -f "$INSTALL_DIR/uninstall.sh" ] && chmod +x "$INSTALL_DIR/uninstall.sh"

if [ "$EDIT_BIN" -eq 1 ]; then
  mkdir -p "$BIN_DIR"
  ln -sf "$INSTALL_DIR/bin/omp-zsh" "$BIN_DIR/omp-zsh"
  ln -sf "$INSTALL_DIR/bin/omp-starship-model" "$BIN_DIR/omp-starship-model"
  printf '  Linked binaries in %s\n' "$BIN_DIR"
fi

if [ "$EDIT_ZSHRC" -eq 1 ]; then
  if [ "$MODE_OMZ" -eq 1 ]; then
    printf '  Oh My Zsh plugin installed. Add "omp-zsh" to plugins=(...) in %s\n' "$ZSHRC"
  else
    plugin_expr=$(format_home_path "$INSTALL_DIR/omp-zsh.plugin.zsh")
    upsert_marked_block "$ZSHRC" "source $plugin_expr"
    printf '  Updated %s\n' "$ZSHRC"
  fi
fi

should_edit_starship=0
if [ "$EDIT_STARSHIP" = "yes" ]; then
  should_edit_starship=1
elif [ "$EDIT_STARSHIP" = "auto" ] && [ -f "$STARSHIP_CFG" ]; then
  should_edit_starship=1
fi

if [ "$should_edit_starship" -eq 1 ]; then
  has_marker=0
  has_custom_omp=0
  if [ -f "$STARSHIP_CFG" ]; then
    grep -Fq "$MARKER_START" "$STARSHIP_CFG" 2>/dev/null && has_marker=1 || true
    grep -Eq '^[[:space:]]*\[custom\.omp\]' "$STARSHIP_CFG" 2>/dev/null && has_custom_omp=1 || true
  fi

  if [ "$has_custom_omp" -eq 1 ] && [ "$has_marker" -eq 0 ]; then
    printf '  Starship [custom.omp] already exists in %s (left untouched)\n' "$STARSHIP_CFG"
  else
    starship_block=$(cat <<'EOF'
[custom.omp]
command = 'omp-starship-model'
when = 'command -v omp-starship-model >/dev/null 2>&1'
format = '[\[omp: $output\]]($style)'
style = '242'
EOF
)
    upsert_marked_block "$STARSHIP_CFG" "$starship_block"
    printf '  Updated %s with [custom.omp]\n' "$STARSHIP_CFG"
  fi

  if [ -f "$STARSHIP_CFG" ] && ! grep -Fq '${custom.omp}' "$STARSHIP_CFG" 2>/dev/null; then
    printf "  Tip: add right_format = '\${custom.omp}' (or include \${custom.omp} in format) in %s\n" "$STARSHIP_CFG"
  fi
fi

printf '\nDependency check:\n'
"$INSTALL_DIR/bin/omp-zsh" doctor || true

printf '\nDone! Reload your shell with:\n  exec zsh\n'
