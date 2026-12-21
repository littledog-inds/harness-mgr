#!/usr/bin/env bash
set -euo pipefail

# Harness Manager (hm) installer for Linux, macOS, and WSL.
# Default mode installs from GitHub Release archives (no git required).
# Pass --git to install/update via git clone / git pull --ff-only.

readonly REPO_SLUG="littledog-inds/harness-mgr"
readonly PREV_REPO_SLUG="ookla-ariel-ride/harness-mgr"
readonly LEGACY_REPO_SLUG="ookla-ariel-ride/harness-manager"
readonly REPO_URL="https://github.com/${REPO_SLUG}.git"
readonly LATEST_RELEASE_API="https://api.github.com/repos/${REPO_SLUG}/releases/latest"
readonly ARCHIVE_BASE_URL="https://github.com/${REPO_SLUG}/archive/refs/tags"
MIN_NODE_MAJOR=26
MIN_NODE_MINOR=0
MIN_NODE_VERSION="${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0"
readonly VERSION_TAG_REGEX='^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
readonly RELEASE_MARKER_FILE=".hm-installer-release.json"
readonly RELEASE_MARKER_OWNER="harness-mgr-installer"
readonly LEGACY_RELEASE_MARKER_OWNER="harness-manager-installer"
readonly WRAPPER_MARKER="# harness-mgr-shim"
readonly LEGACY_WRAPPER_MARKER_SHIM="# harness-manager-shim"
readonly LEGACY_WRAPPER_MARKER_OLD="# harness-manager-wrapper"
readonly RC_BLOCK_START="# >>> harness-mgr >>>"
readonly RC_BLOCK_END="# <<< harness-mgr <<<"
readonly LEGACY_RC_BLOCK_START="# >>> harness-manager >>>"
readonly LEGACY_RC_BLOCK_END="# <<< harness-manager <<<"
readonly NERD_FONT_ARCHIVE_URL="https://github.com/ryanoasis/nerd-fonts/releases/latest/download/JetBrainsMono.zip"
readonly NERD_FONT_FILE_ERE='(NerdFont|Nerd[_ -]?Font|Caskaydia|MesloLG[SM]?.*NF|NF[MP]?[-_.])'

CHECK_ONLY=0
YES_MODE=0
USE_GIT=0
INSTALL_FONT=0
REQUESTED_VERSION=""
CUSTOM_DIR=""

TMP_WRAPPER=""
TMP_MAN=""
TMP_NPM_CACHE=""
STAGING_DIR=""
FONT_STAGING_DIR=""
NEXT_DIR=""
LOCK_DIR=""
LEGACY_LOCK_DIR=""

cleanup() {
  if [ -n "${TMP_WRAPPER:-}" ] && [ -e "$TMP_WRAPPER" ]; then
    rm -f "$TMP_WRAPPER"
  fi
  if [ -n "${TMP_MAN:-}" ] && { [ -e "$TMP_MAN" ] || [ -L "$TMP_MAN" ]; }; then
    rm -rf "$TMP_MAN"
  fi
  if [ -n "${TMP_NPM_CACHE:-}" ] && [ -d "$TMP_NPM_CACHE" ]; then
    rm -rf "$TMP_NPM_CACHE" 2>/dev/null || true
  fi
  if [ -n "${STAGING_DIR:-}" ] && [ -d "$STAGING_DIR" ]; then
    rm -rf "$STAGING_DIR"
  fi
  if [ -n "${FONT_STAGING_DIR:-}" ] && [ -d "$FONT_STAGING_DIR" ]; then
    rm -rf "$FONT_STAGING_DIR"
  fi
  if [ -n "${NEXT_DIR:-}" ] && [ -d "$NEXT_DIR" ]; then
    rm -rf "$NEXT_DIR"
  fi
  if [ -n "${LEGACY_LOCK_DIR:-}" ] && [ -d "$LEGACY_LOCK_DIR" ]; then
    rmdir "$LEGACY_LOCK_DIR" 2>/dev/null || rm -rf "$LEGACY_LOCK_DIR" 2>/dev/null || true
  fi
  if [ -n "${LOCK_DIR:-}" ] && [ -d "$LOCK_DIR" ]; then
    rmdir "$LOCK_DIR" 2>/dev/null || rm -rf "$LOCK_DIR" 2>/dev/null || true
  fi
}
trap cleanup EXIT

# Colors (disabled when stdout is not a TTY or NO_COLOR is set)
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_BOLD=$'\033[1m'
  C_RED=$'\033[31m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_CYAN=$'\033[36m'
  C_DIM=$'\033[2m'
  C_RESET=$'\033[0m'
else
  C_BOLD=""
  C_RED=""
  C_GREEN=""
  C_YELLOW=""
  C_CYAN=""
  C_DIM=""
  C_RESET=""
fi

info()  { printf '%s%s%s\n' "$C_CYAN" "$*" "$C_RESET"; }
ok()    { printf '%s%s%s\n' "$C_GREEN" "$*" "$C_RESET"; }
warn()  { printf '%s%s%s\n' "$C_YELLOW" "$*" "$C_RESET" >&2; }
err()   { printf '%sError: %s%s\n' "$C_RED" "$*" "$C_RESET" >&2; }

usage() {
  cat <<EOF
Usage: install.sh [OPTIONS]

Install or update Harness Manager (hm) on Linux, macOS, or WSL.
By default, downloads the latest GitHub Release archive (v3 requires node >= ${MIN_NODE_VERSION},
tar, and curl or wget — no git required).

Options:
  --version <tag>   Install a specific release tag (e.g. v2.3.0; release mode only).
  --git             Install/update using git clone / git pull --ff-only instead of a release archive.
  --check-only      Verify prerequisites and current install state without modifying anything.
                    Exits 0 if prerequisites are satisfied and the target has no conflicts.
  --yes, -y         Non-interactive mode for coding agents and CI.
  --install-font    Install JetBrainsMono Nerd Font for rich TUI/CLI icons (optional;
                    hm falls back to Unicode/ASCII when absent). In interactive mode
                    without --yes, the installer prompts [y/N] if no Nerd Font is found
                    (skipped on WSL unless --install-font is passed).
  --dir <path>      Custom install directory
                    (default: \${XDG_DATA_HOME:-\$HOME/.local/share}/harness-mgr/app).
  --help, -h        Show this help message and exit.

Examples:
  ./scripts/install.sh
  ./scripts/install.sh --version v2.3.0
  ./scripts/install.sh --git --yes
  ./scripts/install.sh --install-font --yes
  ./scripts/install.sh --check-only
EOF
}

is_valid_version_tag() {
  local tag="$1"
  [[ "$tag" =~ $VERSION_TAG_REGEX ]]
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --check-only)
      CHECK_ONLY=1
      shift
      ;;
    --yes|-y)
      YES_MODE=1
      shift
      ;;
    --git)
      USE_GIT=1
      shift
      ;;
    --install-font)
      INSTALL_FONT=1
      shift
      ;;
    --version)
      if [ "$#" -lt 2 ] || [ -z "$2" ] || [[ "$2" == -* ]]; then
        err "--version requires a release tag argument (e.g. v2.3.0)."
        printf "Run '%s --help' for usage.\n" "$0" >&2
        exit 2
      fi
      REQUESTED_VERSION="$2"
      shift 2
      ;;
    --version=*)
      REQUESTED_VERSION="${1#--version=}"
      if [ -z "$REQUESTED_VERSION" ]; then
        err "--version requires a non-empty release tag argument (e.g. v2.3.0)."
        printf "Run '%s --help' for usage.\n" "$0" >&2
        exit 2
      fi
      shift
      ;;
    --dir)
      if [ "$#" -lt 2 ] || [ -z "$2" ] || [[ "$2" == -* ]]; then
        err "--dir requires a path argument."
        printf "Run '%s --help' for usage.\n" "$0" >&2
        exit 2
      fi
      CUSTOM_DIR="$2"
      shift 2
      ;;
    --dir=*)
      CUSTOM_DIR="${1#--dir=}"
      if [ -z "$CUSTOM_DIR" ]; then
        err "--dir requires a non-empty path argument."
        printf "Run '%s --help' for usage.\n" "$0" >&2
        exit 2
      fi
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    --)
      shift
      if [ "$#" -gt 0 ]; then
        err "Unexpected argument: $1"
        printf "Run '%s --help' for usage.\n" "$0" >&2
        exit 2
      fi
      ;;
    -*)
      err "Unknown option: $1"
      printf "Run '%s --help' for usage.\n" "$0" >&2
      exit 2
      ;;
    *)
      err "Unexpected argument: $1"
      printf "Run '%s --help' for usage.\n" "$0" >&2
      exit 2
      ;;
  esac
done

if [ -n "$REQUESTED_VERSION" ]; then
  if [ "$USE_GIT" -eq 1 ]; then
    err "--version cannot be combined with --git."
    exit 2
  fi
  if ! is_valid_version_tag "$REQUESTED_VERSION"; then
    err "Invalid --version tag '${REQUESTED_VERSION}'. Expected format like v2.3.0 or 2.3.0."
    exit 2
  fi
fi

set_release_node_minimum() {
  if [[ "$1" =~ ^v?([01]\.|2\.([0-9]|1[0-6])\.) ]]; then
    MIN_NODE_MAJOR=20
    MIN_NODE_MINOR=0
  elif [[ "$1" =~ ^v?2\. ]]; then
    MIN_NODE_MAJOR=22
    MIN_NODE_MINOR=0
  fi
  MIN_NODE_VERSION="${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0"
  # resolve_latest_archive temporarily lowers the probe minimum, not the installation advice.
  RECOMMENDED_NODE_VERSION="$MIN_NODE_VERSION"
}
set_release_node_minimum "$REQUESTED_VERSION"

has_control_chars() {
  local val="$1"
  case "$val" in
    *$'\x01'*|*$'\x02'*|*$'\x03'*|*$'\x04'*|*$'\x05'*|*$'\x06'*|*$'\x07'*|\
    *$'\x08'*|*$'\x09'*|*$'\x0a'*|*$'\x0b'*|*$'\x0c'*|*$'\x0d'*|*$'\x0e'*|*$'\x0f'*|\
    *$'\x10'*|*$'\x11'*|*$'\x12'*|*$'\x13'*|*$'\x14'*|*$'\x15'*|*$'\x16'*|*$'\x17'*|\
    *$'\x18'*|*$'\x19'*|*$'\x1a'*|*$'\x1b'*|*$'\x1c'*|*$'\x1d'*|*$'\x1e'*|*$'\x1f'*|*$'\x7f'*)
      return 0
      ;;
  esac
  return 1
}

if [ -z "${HOME:-}" ]; then
  err "HOME environment variable is not set."
  exit 1
fi
if has_control_chars "$HOME"; then
  err "Refusing HOME path containing newline or control characters."
  exit 2
fi
if [ -n "$CUSTOM_DIR" ] && has_control_chars "$CUSTOM_DIR"; then
  err "Refusing --dir path containing newline or control characters."
  exit 2
fi

canonicalize_dir() {
  (cd -P -- "$1" 2>/dev/null && pwd -P)
}

# Resolve an absolute path left-to-right so symlinks are resolved physically
# before any '..' segment consumes a parent component (POSIX semantics).
# Trailing symlinks without a following '..' are preserved so [ -L "$INSTALL_DIR" ]
# can still detect and reject symlink targets.
normalize_path() {
  local raw="$1"
  if [ -z "$raw" ]; then
    printf ''
    return 0
  fi
  local cur="/"
  local rest="${raw}/"
  local seg=""
  while [ -n "$rest" ]; do
    seg="${rest%%/*}"
    rest="${rest#*/}"
    if [ -z "$seg" ] || [ "$seg" = "." ]; then
      continue
    elif [ "$seg" = ".." ]; then
      if [ "$cur" = "/" ]; then
        continue
      fi
      if [ -d "$cur" ]; then
        local phys=""
        if phys="$(canonicalize_dir "$cur")" && [ -n "$phys" ]; then
          cur="$phys"
        elif [ -L "$cur" ]; then
          return 1
        fi
      elif [ -L "$cur" ] || [ -e "$cur" ]; then
        return 1
      fi
      if [ "$cur" = "/" ]; then
        continue
      fi
      cur="${cur%/*}"
      [ -n "$cur" ] || cur="/"
    else
      if [ "$cur" = "/" ]; then
        cur="/${seg}"
      else
        cur="${cur}/${seg}"
      fi
    fi
  done
  printf '%s' "$cur"
}

USING_DEFAULT_DIR=0
LEGACY_INSTALL_DIR=""
if [ -n "$CUSTOM_DIR" ]; then
  case "$CUSTOM_DIR" in
    "~")   INSTALL_DIR="$HOME" ;;
    "~/"*) INSTALL_DIR="${HOME%/}/${CUSTOM_DIR#"~/"}" ;;
    /*)    INSTALL_DIR="$CUSTOM_DIR" ;;
    *)     INSTALL_DIR="${PWD%/}/${CUSTOM_DIR}" ;;
  esac
else
  USING_DEFAULT_DIR=1
  XDG_DATA_BASE="${XDG_DATA_HOME:-$HOME/.local/share}"
  case "$XDG_DATA_BASE" in
    /*)
      INSTALL_DIR="${XDG_DATA_BASE}/harness-mgr/app"
      LEGACY_INSTALL_DIR="${XDG_DATA_BASE}/harness-manager/app"
      ;;
    *)
      INSTALL_DIR="${PWD%/}/${XDG_DATA_BASE}/harness-mgr/app"
      LEGACY_INSTALL_DIR="${PWD%/}/${XDG_DATA_BASE}/harness-manager/app"
      ;;
  esac
fi

if [ -n "$LEGACY_INSTALL_DIR" ] && ! has_control_chars "$LEGACY_INSTALL_DIR"; then
  LEGACY_INSTALL_DIR="$(normalize_path "$LEGACY_INSTALL_DIR" 2>/dev/null || true)"
else
  LEGACY_INSTALL_DIR=""
fi

if has_control_chars "$INSTALL_DIR"; then
  err "Refusing install directory path containing newline or control characters."
  exit 2
fi

if ! INSTALL_DIR="$(normalize_path "$INSTALL_DIR")"; then
  err "Invalid install directory path: '${CUSTOM_DIR:-$INSTALL_DIR}'."
  exit 2
fi

if [ -z "$INSTALL_DIR" ] || [ "$INSTALL_DIR" = "/" ]; then
  err "Refusing to use '${INSTALL_DIR:-<empty>}' as the install directory."
  exit 2
fi

if ! BIN_DIR="$(normalize_path "${HOME%/}/.local/bin")"; then
  err "Could not resolve wrapper bin directory under HOME='${HOME}'."
  exit 1
fi
WRAPPER_PATH="${BIN_DIR}/hm"

# Safely single-quote any string as a POSIX shell literal (Bash 3.2+ safe).
shell_single_quote() {
  local val="$1"
  local sq="'"
  local esc="'\\''"
  local out="'"
  while [[ "$val" == *"$sq"* ]]; do
    out+="${val%%"$sq"*}${esc}"
    val="${val#*"$sq"}"
  done
  out+="${val}'"
  printf '%s' "$out"
}

is_dir_empty() {
  local dir="$1"
  (
    shopt -s nullglob dotglob
    local entries=("$dir"/*)
    (( ${#entries[@]} == 0 ))
  )
}

is_in_path() {
  local target="${1%/}"
  case ":${PATH:-}:" in
    *":${target}:"*|*":${target}/:"*) return 0 ;;
    *) return 1 ;;
  esac
}

run_git() {
  env \
    -u GIT_DIR \
    -u GIT_WORK_TREE \
    -u GIT_INDEX_FILE \
    -u GIT_COMMON_DIR \
    -u GIT_OBJECT_DIRECTORY \
    -u GIT_ALTERNATE_OBJECT_DIRECTORIES \
    -u GIT_NAMESPACE \
    git "$@"
}

resolve_existing_canonical_path() {
  local target
  target="$(normalize_path "$1")" || return 1
  [ -n "$target" ] || return 1
  local probe="$target"
  local suffix=""
  while [ "$probe" != "/" ] && [ ! -d "$probe" ]; do
    local base="${probe##*/}"
    if [ -n "$suffix" ]; then
      suffix="${base}/${suffix}"
    else
      suffix="$base"
    fi
    probe="${probe%/*}"
    [ -n "$probe" ] || probe="/"
  done
  local resolved=""
  resolved="$(canonicalize_dir "$probe" 2>/dev/null || true)"
  if [ -z "$resolved" ]; then
    printf '%s' "$target"
    return 0
  fi
  if [ -n "$suffix" ]; then
    normalize_path "${resolved%/}/${suffix}"
  else
    normalize_path "$resolved"
  fi
}

ascii_swap_case() {
  printf '%s' "$1" | tr 'A-Za-z' 'a-zA-Z'
}

ascii_to_lower() {
  printf '%s' "$1" | tr 'A-Z' 'a-z'
}

same_filesystem_device() {
  local a="$1"
  local b="$2"
  if [ "${NODE_WSL_INTEROP:-0}" -ne 1 ] && command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("fs");
      try {
        process.exit(fs.statSync(process.argv[1]).dev === fs.statSync(process.argv[2]).dev ? 0 : 1);
      } catch {
        process.exit(1);
      }
    ' -- "$a" "$b" 2>/dev/null
    return $?
  fi
  local dev_a="" dev_b=""
  if dev_a="$(stat -c '%d' "$a" 2>/dev/null)" && dev_b="$(stat -c '%d' "$b" 2>/dev/null)"; then
    [ -n "$dev_a" ] && [ "$dev_a" = "$dev_b" ]
    return $?
  fi
  if dev_a="$(stat -f '%d' "$a" 2>/dev/null)" && dev_b="$(stat -f '%d' "$b" 2>/dev/null)"; then
    [ -n "$dev_a" ] && [ "$dev_a" = "$dev_b" ]
    return $?
  fi
  return 1
}

is_case_insensitive_fs() {
  local dir="$1"
  [ -d "$dir" ] || return 1

  # 1. Probe an existing entry inside dir whose name contains ASCII letters.
  local probe_result=""
  probe_result="$(
    shopt -s nullglob dotglob
    for entry in "${dir%/}"/*; do
      local base="${entry##*/}"
      local flipped
      flipped="$(ascii_swap_case "$base")"
      if [ "$flipped" = "$base" ]; then
        continue
      fi
      local alt="${dir%/}/${flipped}"
      if [ "$entry" -ef "$alt" ] 2>/dev/null; then
        printf 'yes'
        exit 0
      elif [ ! -e "$alt" ] && [ ! -L "$alt" ]; then
        printf 'no'
        exit 0
      fi
    done
  )"
  if [ "$probe_result" = "yes" ]; then
    return 0
  elif [ "$probe_result" = "no" ]; then
    return 1
  fi

  # 2. If dir has no ASCII-letter entries, probe dir itself when on the same device as its parent.
  local norm_dir
  norm_dir="$(canonicalize_dir "$dir" 2>/dev/null || printf '%s' "$dir")"
  if [ -n "$norm_dir" ] && [ "$norm_dir" != "/" ]; then
    local base="${norm_dir##*/}"
    local parent="${norm_dir%/*}"
    [ -n "$parent" ] || parent="/"
    local flipped
    flipped="$(ascii_swap_case "$base")"
    if [ "$flipped" != "$base" ] && same_filesystem_device "$norm_dir" "$parent"; then
      local alt="${parent%/}/${flipped}"
      if [ "$norm_dir" -ef "$alt" ] 2>/dev/null; then
        return 0
      elif [ ! -e "$alt" ] && [ ! -L "$alt" ]; then
        return 1
      fi
    fi
  fi

  # 3. Platform fallback when filesystem case sensitivity cannot be probed.
  local os_name=""
  os_name="$(uname -s 2>/dev/null || true)"
  case "$os_name" in
    Darwin|CYGWIN*|MINGW*|MSYS*)
      return 0
      ;;
    Linux)
      if [ -r /proc/version ] && grep -Eiq 'microsoft|wsl' /proc/version 2>/dev/null; then
        case "$norm_dir" in
          /mnt/*) return 0 ;;
        esac
      fi
      ;;
  esac
  return 1
}

SPLIT_ANCESTOR=""
SPLIT_SUFFIX=""

split_existing_ancestor() {
  local target="$1"
  local probe="$target"
  local suffix=""
  while [ "$probe" != "/" ] && [ ! -d "$probe" ]; do
    local base="${probe##*/}"
    if [ -n "$suffix" ]; then
      suffix="${base}/${suffix}"
    else
      suffix="$base"
    fi
    probe="${probe%/*}"
    [ -n "$probe" ] || probe="/"
  done
  SPLIT_ANCESTOR="$probe"
  SPLIT_SUFFIX="$suffix"
}

is_same_or_ancestor_existing() {
  local maybe_anc="$1"
  local target="$2"
  local cur
  cur="$(canonicalize_dir "$target" 2>/dev/null || printf '%s' "$target")"
  while :; do
    if [ "$cur" -ef "$maybe_anc" ] 2>/dev/null; then
      return 0
    fi
    if [ "$cur" = "/" ]; then
      return 1
    fi
    cur="${cur%/*}"
    [ -n "$cur" ] || cur="/"
  done
}

paths_overlap() {
  local a="$1"
  local b="$2"
  [ -n "$a" ] && [ -n "$b" ] || return 1
  if [ "$a" = "$b" ]; then
    return 0
  fi
  if [ "$a" = "/" ] || [[ "$b" == "${a}/"* ]]; then
    return 0
  fi
  if [ "$b" = "/" ] || [[ "$a" == "${b}/"* ]]; then
    return 0
  fi
  return 1
}

has_bin_dir_conflict() {
  local dir bin_norm
  dir="$(normalize_path "$1")" || return 0
  bin_norm="$(normalize_path "$BIN_DIR")" || return 0
  if paths_overlap "$dir" "$bin_norm"; then
    return 0
  fi
  local dir_real bin_real
  dir_real="$(resolve_existing_canonical_path "$dir" || true)"
  bin_real="$(resolve_existing_canonical_path "$bin_norm" || true)"
  if [ -n "$dir_real" ] && [ -n "$bin_real" ] && paths_overlap "$dir_real" "$bin_real"; then
    return 0
  fi

  local dir_anc="" dir_rem="" bin_anc="" bin_rem=""
  split_existing_ancestor "$dir"
  dir_anc="$SPLIT_ANCESTOR"
  dir_rem="$SPLIT_SUFFIX"
  split_existing_ancestor "$bin_norm"
  bin_anc="$SPLIT_ANCESTOR"
  bin_rem="$SPLIT_SUFFIX"

  if [ "$dir_anc" -ef "$bin_anc" ] 2>/dev/null; then
    if [ -z "$dir_rem" ] || [ -z "$bin_rem" ]; then
      return 0
    fi
    if is_case_insensitive_fs "$bin_anc"; then
      local dir_rem_lc bin_rem_lc
      dir_rem_lc="$(ascii_to_lower "$dir_rem")"
      bin_rem_lc="$(ascii_to_lower "$bin_rem")"
      if paths_overlap "/${dir_rem_lc}" "/${bin_rem_lc}"; then
        return 0
      fi
    elif paths_overlap "/${dir_rem}" "/${bin_rem}"; then
      return 0
    fi
    return 1
  fi

  if [ -z "$dir_rem" ] && is_same_or_ancestor_existing "$dir_anc" "$bin_anc"; then
    return 0
  fi
  if [ -z "$bin_rem" ] && is_same_or_ancestor_existing "$bin_anc" "$dir_anc"; then
    return 0
  fi

  return 1
}

paths_refer_to_same_file() {
  local a="$1"
  local b="$2"
  [ -n "$a" ] && [ -n "$b" ] || return 1
  if [ "$a" = "$b" ]; then
    return 0
  fi
  if [ "$a" -ef "$b" ] 2>/dev/null; then
    return 0
  fi
  local a_norm b_norm
  a_norm="$(resolve_existing_canonical_path "$a" || true)"
  b_norm="$(resolve_existing_canonical_path "$b" || true)"
  [ -n "$a_norm" ] && [ "$a_norm" = "$b_norm" ]
}

# True when $1 and $2 name the same directory entry: equal basenames in the same physical parent directory.
# The final component is never followed, so two different entries whose symlinks reach one file do not match.
paths_refer_to_same_dir_entry() {
  local a="${1%/}" b="${2%/}"
  [ -n "$a" ] && [ -n "$b" ] || return 1
  [ "${a##*/}" = "${b##*/}" ] || return 1
  local a_parent="${a%/*}" b_parent="${b%/*}"
  [ -n "$a_parent" ] || a_parent="/"
  [ -n "$b_parent" ] || b_parent="/"
  paths_refer_to_same_file "$a_parent" "$b_parent"
}

rename_exact() {
  local src="$1"
  local dst="$2"
  if command -v node >/dev/null 2>&1; then
    local node_src="$src" node_dst="$dst"
    case "$(uname -s 2>/dev/null || true)" in
      CYGWIN*|MINGW*|MSYS*)
        if command -v cygpath >/dev/null 2>&1; then
          node_src="$(cygpath -w "$src")"
          node_dst="$(cygpath -w "$dst")"
        fi
        ;;
    esac
    printf '%s\0%s' "$node_src" "$node_dst" | node -e '
      const fs = require("fs");
      const buf = fs.readFileSync(0);
      const sep = buf.indexOf(0);
      if (sep <= 0 || sep >= buf.length - 1 || buf.indexOf(0, sep + 1) !== -1) {
        process.exit(1);
      }
      fs.renameSync(buf.subarray(0, sep), buf.subarray(sep + 1));
    '
    return $?
  fi
  # Fallback only if Node is unavailable: refuse moving into an existing directory.
  if [ -d "$dst" ] && [ ! -L "$dst" ]; then
    return 1
  fi
  mv -f -- "$src" "$dst"
}

is_canonical_origin_url() {
  local url="$1"
  case "$url" in
    "https://github.com/${REPO_SLUG}"|\
    "https://github.com/${REPO_SLUG}.git"|\
    "git@github.com:${REPO_SLUG}"|\
    "git@github.com:${REPO_SLUG}.git"|\
    "ssh://git@github.com/${REPO_SLUG}"|\
    "ssh://git@github.com/${REPO_SLUG}.git"|\
    "https://github.com/${PREV_REPO_SLUG}"|\
    "https://github.com/${PREV_REPO_SLUG}.git"|\
    "git@github.com:${PREV_REPO_SLUG}"|\
    "git@github.com:${PREV_REPO_SLUG}.git"|\
    "ssh://git@github.com/${PREV_REPO_SLUG}"|\
    "ssh://git@github.com/${PREV_REPO_SLUG}.git"|\
    "https://github.com/${LEGACY_REPO_SLUG}"|\
    "https://github.com/${LEGACY_REPO_SLUG}.git"|\
    "git@github.com:${LEGACY_REPO_SLUG}"|\
    "git@github.com:${LEGACY_REPO_SLUG}.git"|\
    "ssh://git@github.com/${LEGACY_REPO_SLUG}"|\
    "ssh://git@github.com/${LEGACY_REPO_SLUG}.git")
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

acquire_install_lock() {
  local parent_dir lock_path
  parent_dir="$(dirname "$INSTALL_DIR")"
  mkdir -p "$parent_dir"
  lock_path="${INSTALL_DIR}.lock"
  if ! mkdir "$lock_path" 2>/dev/null; then
    err "Another installation appears to be in progress (lock exists: ${lock_path})."
    err "Wait for it to finish, or remove '${lock_path}' if a previous run crashed."
    exit 1
  fi
  LOCK_DIR="$lock_path"
}

IS_WSL_ENV=0

is_wsl_env() {
  [ -r /proc/version ] && grep -Eiq 'microsoft|wsl' /proc/version 2>/dev/null
}

refresh_wsl_env() {
  if [ "$IS_WSL_ENV" -ne 1 ] && is_wsl_env; then
    IS_WSL_ENV=1
  fi
}

is_wsl_interop_path() {
  local p="$1"
  [ -n "$p" ] || return 1
  if [[ "$p" != */* ]]; then
    return 1
  fi
  local p_abs="$p"
  if [[ "$p_abs" != /* ]]; then
    p_abs="${PWD%/}/${p_abs}"
  fi
  case "$p_abs" in
    /mnt/*) return 0 ;;
  esac
  local norm=""
  norm="$(resolve_existing_canonical_path "$p_abs" 2>/dev/null || true)"
  case "$norm" in
    /mnt/*) return 0 ;;
  esac
  if [ -L "$p_abs" ] && command -v readlink >/dev/null 2>&1; then
    local target=""
    target="$(readlink -f "$p_abs" 2>/dev/null || true)"
    case "$target" in
      /mnt/*) return 0 ;;
    esac
  fi
  return 1
}

resolve_node_path() {
  type -P node 2>/dev/null || command -v node 2>/dev/null || true
}

GIT_OK=0
GIT_VERSION=""
NODE_OK=0
NODE_VERSION=""
NODE_BIN_PATH=""
NODE_WSL_INTEROP=0
TAR_OK=0
DOWNLOADER=""

check_prerequisites() {
  refresh_wsl_env

  GIT_OK=0
  GIT_VERSION=""
  if [ "$USE_GIT" -eq 1 ] && command -v git >/dev/null 2>&1; then
    local git_ver=""
    if git_ver="$(run_git --version 2>/dev/null)" && [ -n "$git_ver" ]; then
      GIT_OK=1
      GIT_VERSION="$git_ver"
    fi
  fi

  NODE_OK=0
  NODE_VERSION=""
  NODE_BIN_PATH=""
  NODE_WSL_INTEROP=0
  local node_path=""
  node_path="$(resolve_node_path)"
  if [ -n "$node_path" ]; then
    NODE_BIN_PATH="$node_path"
    if [ "$IS_WSL_ENV" -eq 1 ] && is_wsl_interop_path "$node_path"; then
      NODE_WSL_INTEROP=1
      warn "Detected Windows interop 'node' at '${node_path}' inside WSL."
      warn "A native Linux Node.js >= ${MIN_NODE_VERSION} is required (Windows /mnt/* binaries are not supported for WSL installs)."
    else
      NODE_VERSION="$(node -v 2>/dev/null || true)"
      NODE_VERSION="${NODE_VERSION%$'\r'}"
      if node_meets_minimum "${NODE_VERSION#v}"; then
        NODE_OK=1
      fi
    fi
  fi

  TAR_OK=0
  if command -v tar >/dev/null 2>&1; then
    TAR_OK=1
  fi

  DOWNLOADER=""
  if command -v curl >/dev/null 2>&1; then
    DOWNLOADER="curl"
  elif command -v wget >/dev/null 2>&1; then
    DOWNLOADER="wget"
  fi
}

prerequisites_satisfied() {
  if [ "$USE_GIT" -eq 1 ]; then
    [ "$GIT_OK" -eq 1 ] && [ "$NODE_OK" -eq 1 ]
  else
    [ "$NODE_OK" -eq 1 ] && [ "$TAR_OK" -eq 1 ] && [ -n "$DOWNLOADER" ]
  fi
}

is_harness_manager_package() {
  local dir="$1"
  [ -f "${dir}/package.json" ] || return 1
  if [ "$NODE_OK" -eq 1 ]; then
    node -e '
      const fs = require("node:fs");
      try {
        const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        process.exit(pkg && (pkg.name === "harness-mgr" || pkg.name === "harness-manager") ? 0 : 1);
      } catch {
        process.exit(1);
      }
    ' "${dir}/package.json" 2>/dev/null
    return $?
  fi
  grep -Eq '"name"[[:space:]]*:[[:space:]]*"harness-(mgr|manager)"' "${dir}/package.json" 2>/dev/null
}

is_harness_manager_dir() {
  local dir="$1"
  [ -f "${dir}/bin/hm.js" ] && is_harness_manager_package "$dir"
}

has_release_ownership_marker() {
  local dir="$1"
  local marker="${dir}/${RELEASE_MARKER_FILE}"
  [ -f "$marker" ] && [ ! -L "$marker" ] || return 1
  if [ "$NODE_OK" -eq 1 ]; then
    node -e '
      const fs = require("node:fs");
      try {
        const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        process.exit(
          data && (data.managedBy === "harness-mgr-installer" || data.managedBy === "harness-manager-installer") ? 0 : 1
        );
      } catch {
        process.exit(1);
      }
    ' "$marker" 2>/dev/null
    return $?
  fi
  grep -Eq '"managedBy"[[:space:]]*:[[:space:]]*"harness-(mgr|manager)-installer"' "$marker" 2>/dev/null
}

is_managed_release_dir() {
  local dir="$1"
  is_harness_manager_package "$dir" && has_release_ownership_marker "$dir"
}

release_marker_owner_for_version() {
  local raw_ver="$1"
  local clean_ver="${raw_ver#v}"
  clean_ver="${clean_ver#V}"
  local core="${clean_ver%%-*}"
  local major="${core%%.*}"
  local rest="${core#*.}"
  local minor="${rest%%.*}"
  if [[ "$major" =~ ^[0-9]+$ ]] && [[ "$minor" =~ ^[0-9]+$ ]]; then
    if (( major < 2 || (major == 2 && minor < 7) )); then
      printf '%s' "$LEGACY_RELEASE_MARKER_OWNER"
      return 0
    fi
  fi
  printf '%s' "$RELEASE_MARKER_OWNER"
}

write_release_ownership_marker() {
  local dir="$1"
  local tag="$2"
  local marker="${dir}/${RELEASE_MARKER_FILE}"
  local owner
  owner="$(release_marker_owner_for_version "$tag")"
  if ! node -e '
    const fs = require("node:fs");
    const payload = {
      managedBy: process.argv[3],
      mode: "release",
      version: process.argv[2],
    };
    fs.writeFileSync(process.argv[1], JSON.stringify(payload) + "\n", "utf8");
  ' "$marker" "$tag" "$owner"; then
    err "Failed to write release ownership marker '${marker}'."
    exit 1
  fi
}

is_safe_release_target() {
  local dir="$1"
  if has_bin_dir_conflict "$dir"; then
    return 1
  fi
  if [ -L "$dir" ]; then
    return 1
  fi
  if [ ! -e "$dir" ]; then
    return 0
  fi
  if [ ! -d "$dir" ]; then
    return 1
  fi
  if [ -e "${dir}/.git" ] || [ -L "${dir}/.git" ]; then
    return 1
  fi
  if is_dir_empty "$dir" || is_managed_release_dir "$dir"; then
    return 0
  fi
  return 1
}

assert_safe_release_target() {
  local dir="$1"
  if has_bin_dir_conflict "$dir"; then
    err "Install path '${dir}' conflicts with wrapper bin directory '${BIN_DIR}'."
    err "Refusing to use a target equal to, ancestral to, or inside '${BIN_DIR}'. Pass --dir <path> to choose another directory."
    exit 1
  fi
  if [ -L "$dir" ]; then
    err "Install path is a symbolic link: ${dir}"
    err "Remove it or specify another location with --dir <path>."
    exit 1
  fi
  if [ -e "$dir" ] && [ ! -d "$dir" ]; then
    err "Install path exists and is not a directory: ${dir}"
    err "Remove it or specify another location with --dir <path>."
    exit 1
  fi
  if [ -e "${dir}/.git" ] || [ -L "${dir}/.git" ]; then
    err "Existing directory '${dir}' is a git checkout."
    err "Re-run with --git to fast-forward update it, or pass --dir <path> for a release install."
    exit 1
  fi
  if [ -d "$dir" ] && ! is_safe_release_target "$dir"; then
    if is_harness_manager_package "$dir"; then
      err "Directory '${dir}' already exists and contains a Harness Manager package, but lacks installer ownership marker '${RELEASE_MARKER_FILE}'."
      err "Refusing to overwrite an unmanaged directory. Pass --dir <path> to use another directory."
    else
      err "Directory '${dir}' already exists, is non-empty, and is not an installer-managed Harness Manager release."
      err "Refusing to overwrite existing files. Pass --dir <path> to use another directory."
    fi
    exit 1
  fi
}

is_recognized_wrapper() {
  local path="$1"
  if [ -L "$path" ] || [ ! -f "$path" ] || [ ! -r "$path" ]; then
    return 1
  fi

  local size_raw=""
  size_raw="$(wc -c < "$path" 2>/dev/null || printf '999999')"
  size_raw="${size_raw//[[:space:]]/}"
  if ! [[ "$size_raw" =~ ^[0-9]+$ ]] || [ "$size_raw" -eq 0 ] || [ "$size_raw" -gt 4096 ]; then
    return 1
  fi

  local sq="'"
  local re_shebang='^#![[:space:]]*(/usr/bin/env[[:space:]]+(sh|bash)|/bin/(sh|bash))[[:space:]]*$'
  local re_blank='^[[:space:]]*$'
  local re_comment='^[[:space:]]*#'
  local re_set='^[[:space:]]*set[[:space:]]+-[euo]+([[:space:]]+pipefail)?[[:space:]]*$'
  local re_exec_sq="^[[:space:]]*exec[[:space:]]+node[[:space:]]+(${sq}([^${sq}]|${sq}\\\\${sq}${sq})*/bin/hm\\.js${sq})[[:space:]]+\"\\\$@\"[[:space:]]*\$"
  local re_exec_dq='^[[:space:]]*exec[[:space:]]+node[[:space:]]+("[^"]+/bin/hm\.js")[[:space:]]+"\$@"[[:space:]]*$'
  local re_exec_bare='^[[:space:]]*exec[[:space:]]+node[[:space:]]+([^[:space:]"'"'"']+/bin/hm\.js)[[:space:]]+"\$@"[[:space:]]*$'

  local line_num=0
  local has_marker=0
  local has_exec=0
  local exec_is_sq=0
  local exec_has_hm_dir=0
  local line=""
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    line_num=$((line_num + 1))
    if [ "$line_num" -gt 12 ]; then
      return 1
    fi
    if [ "$line_num" -eq 1 ]; then
      if ! [[ "$line" =~ $re_shebang ]]; then
        return 1
      fi
      continue
    fi
    if [ "$line" = "$WRAPPER_MARKER" ] || [ "$line" = "$LEGACY_WRAPPER_MARKER_SHIM" ] || [ "$line" = "$LEGACY_WRAPPER_MARKER_OLD" ]; then
      has_marker=1
      continue
    fi
    if [[ "$line" =~ $re_blank ]] || [[ "$line" =~ $re_comment ]]; then
      continue
    fi
    if [[ "$line" =~ $re_set ]]; then
      continue
    fi
    if [ "$has_exec" -eq 0 ] && [[ "$line" =~ $re_exec_sq ]]; then
      # Strictly single-quoted POSIX literal (only '\'' escapes allowed),
      # so characters like '&', ';', and spaces inside the path are inert.
      local exec_arg="${BASH_REMATCH[1]}"
      has_exec=1
      exec_is_sq=1
      case "$exec_arg" in
        *"harness-mgr"*|*"harness-manager"*)
          exec_has_hm_dir=1
          ;;
      esac
      continue
    fi
    if [ "$has_exec" -eq 0 ] && { [[ "$line" =~ $re_exec_dq ]] || [[ "$line" =~ $re_exec_bare ]]; }; then
      local exec_arg="${BASH_REMATCH[1]}"
      case "$exec_arg" in
        *";"*|*"|"*|*"&"*|*"\`"*|*"\$("*)
          return 1
          ;;
      esac
      has_exec=1
      case "$exec_arg" in
        *"harness-mgr"*|*"harness-manager"*)
          exec_has_hm_dir=1
          ;;
      esac
      continue
    fi
    return 1
  done < "$path"

  if [ "$has_exec" -ne 1 ]; then
    return 1
  fi
  if [ "$has_marker" -eq 1 ] && [ "$exec_is_sq" -eq 1 ]; then
    return 0
  fi
  if [ "$has_marker" -eq 1 ] || [ "$exec_has_hm_dir" -eq 1 ]; then
    return 0
  fi
  return 1
}

NPM_WRAPPER_CLEANUP_CMD=""

detect_npm_managed_wrapper() {
  NPM_WRAPPER_CLEANUP_CMD=""
  if [ ! -L "$WRAPPER_PATH" ] && [ ! -e "$WRAPPER_PATH" ]; then
    return 1
  fi
  resolve_hm_candidate_info "$WRAPPER_PATH" "$BIN_DIR"
  if [ "$SHADOW_INSTALL_TYPE" = "npm" ] && [ -n "${SHADOW_CLEANUP_CMD:-}" ] && [ -n "${SHADOW_NPM_PREFIX:-}" ]; then
    # Only offer `npm uninstall -g` when WRAPPER_PATH is inside the verified npm package's own bin directory
    # (never for a user-created symlink pointing to a different npm prefix).
    local expected_npm_bin="${SHADOW_NPM_PREFIX%/}/bin"
    if paths_refer_to_same_file "$expected_npm_bin" "$BIN_DIR"; then
      NPM_WRAPPER_CLEANUP_CMD="$SHADOW_CLEANUP_CMD"
      return 0
    fi
  fi
  return 1
}

assert_safe_wrapper_path() {
  if [ -e "$BIN_DIR" ] && [ ! -d "$BIN_DIR" ]; then
    err "Cannot create wrapper directory '${BIN_DIR}': path exists and is not a directory."
    exit 1
  fi
  if detect_npm_managed_wrapper; then
    local npm_cleanup_hint="${NPM_WRAPPER_CLEANUP_CMD:-npm uninstall -g harness-mgr}"
    warn "Warning: An existing npm-managed 'hm' already occupies '${WRAPPER_PATH}'."
    err "Refusing to overwrite npm-managed '${WRAPPER_PATH}'."
    err "Keep using npm ('npm install -g harness-mgr'), or uninstall the npm copy first: ${npm_cleanup_hint}"
    exit 1
  fi
  if [ -L "$WRAPPER_PATH" ]; then
    err "Refusing to overwrite '${WRAPPER_PATH}': path is an existing symbolic link."
    err "Move or remove '${WRAPPER_PATH}' if you want Harness Manager to manage the 'hm' command."
    exit 1
  fi
  if [ -d "$WRAPPER_PATH" ]; then
    err "Refusing to overwrite '${WRAPPER_PATH}': path is an existing directory."
    err "Move or remove '${WRAPPER_PATH}' if you want Harness Manager to manage the 'hm' command."
    exit 1
  fi
  if [ -e "$WRAPPER_PATH" ]; then
    if [ ! -f "$WRAPPER_PATH" ]; then
      err "Refusing to overwrite '${WRAPPER_PATH}': path exists and is not a regular file."
      exit 1
    fi
    if ! is_recognized_wrapper "$WRAPPER_PATH"; then
      err "Refusing to overwrite '${WRAPPER_PATH}': existing file is not a Harness Manager wrapper."
      err "An unrelated 'hm' command appears to be installed there. Move or remove it before retrying."
      exit 1
    fi
  fi
}

print_manual_fallback() {
  local need_git="$1"
  local need_node="$2"
  local need_tar="$3"
  local need_dl="$4"

  printf '\n%sManual installation fallback:%s\n' "$C_BOLD" "$C_RESET" >&2
  if [ "$need_git" -eq 1 ]; then
    cat >&2 <<'EOF'
  Install Git:
    macOS (Homebrew):  brew install git
    Debian/Ubuntu/WSL: sudo apt-get update && sudo apt-get install -y git
    Fedora/RHEL:       sudo dnf install -y git
    Arch Linux:        sudo pacman -S --needed git  (run 'sudo pacman -Syu' first if your database is stale)
EOF
  fi
  if [ "$need_tar" -eq 1 ] || [ "$need_dl" -eq 1 ]; then
    local tool_pkgs=""
    [ "$need_tar" -eq 1 ] && tool_pkgs="tar"
    if [ "$need_dl" -eq 1 ]; then
      tool_pkgs="${tool_pkgs:+${tool_pkgs} }curl"
    fi
    cat >&2 <<EOF
  Install archive/download tools (${tool_pkgs}):
    macOS (Homebrew):  brew install ${tool_pkgs}
    Debian/Ubuntu/WSL: sudo apt-get update && sudo apt-get install -y ${tool_pkgs}
    Fedora/RHEL:       sudo dnf install -y ${tool_pkgs}
    Arch Linux:        sudo pacman -S --needed ${tool_pkgs}  (run 'sudo pacman -Syu' first if your database is stale)
EOF
  fi
  if [ "$need_node" -eq 1 ]; then
    local recommended_major="${RECOMMENDED_NODE_VERSION%%.*}"
    cat >&2 <<EOF
  Install Node.js >= ${RECOMMENDED_NODE_VERSION} (no root required with fnm or nvm):
    Debian/Ubuntu/WSL: sudo apt-get update && sudo apt-get install -y nodejs
    fnm:               curl -fsSL https://fnm.vercel.app/install | bash && fnm install ${recommended_major} && fnm use ${recommended_major}
    nvm:               curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install ${recommended_major} && nvm use ${recommended_major}
    NodeSource (apt):  https://github.com/nodesource/distributions
    Homebrew (macOS):  brew install node
    Official download: https://nodejs.org/
EOF
  fi
  printf '\nThen re-run this installer.\n' >&2
}

detect_pkg_manager() {
  if command -v brew >/dev/null 2>&1; then
    printf 'brew'
  elif command -v apt-get >/dev/null 2>&1; then
    printf 'apt-get'
  elif command -v dnf >/dev/null 2>&1; then
    printf 'dnf'
  elif command -v pacman >/dev/null 2>&1; then
    printf 'pacman'
  else
    printf ''
  fi
}

SUDO_CMD=""
SUDO_NONINTERACTIVE=0

resolve_sudo() {
  SUDO_CMD=""
  SUDO_NONINTERACTIVE=0
  if [ "$(id -u)" -eq 0 ]; then
    return 0
  fi
  if ! command -v sudo >/dev/null 2>&1; then
    warn "Not running as root and 'sudo' is not available."
    return 1
  fi
  if [ "$YES_MODE" -eq 1 ] || [ ! -t 0 ]; then
    SUDO_CMD="sudo"
    SUDO_NONINTERACTIVE=1
    if sudo -n true 2>/dev/null; then
      return 0
    fi
    warn "Non-interactive installation requires passwordless sudo or root privileges."
    return 1
  fi
  SUDO_CMD="sudo"
  return 0
}

run_privileged() {
  if [ -n "$SUDO_CMD" ]; then
    if [ "$SUDO_NONINTERACTIVE" -eq 1 ] || [ "$YES_MODE" -eq 1 ] || [ ! -t 0 ]; then
      "$SUDO_CMD" -n "$@"
    else
      "$SUDO_CMD" "$@"
    fi
  else
    "$@"
  fi
}

get_apt_nodejs_candidate() {
  if ! command -v apt-cache >/dev/null 2>&1; then
    return 1
  fi
  local policy_out=""
  policy_out="$(LC_ALL=C apt-cache policy nodejs 2>/dev/null || true)"
  local line="" cand=""
  while IFS= read -r line; do
    case "$line" in
      *"Candidate:"*)
        cand="${line#*Candidate:}"
        cand="${cand#"${cand%%[![:space:]]*}"}"
        cand="${cand%"${cand##*[![:space:]]}"}"
        break
        ;;
    esac
  done <<< "$policy_out"
  if [ -z "$cand" ] || [ "$cand" = "(none)" ]; then
    printf '%s' "${cand:-(none)}"
    return 1
  fi
  printf '%s' "$cand"
  return 0
}

node_meets_minimum() {
  [[ "$1" =~ ^([0-9]{1,9})\.([0-9]{1,9})\.[0-9]{1,9}$ ]] || return 1
  local major=$((10#${BASH_REMATCH[1]})) minor=$((10#${BASH_REMATCH[2]}))
  (( major > MIN_NODE_MAJOR || (major == MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR) ))
}

apt_node_meets_minimum() {
  # Accept Debian epochs, repacks (+dfsg), and numeric revisions (-1nodesource1).
  # A prerelease (~rc or -rc) must not become a stable version by stripping its suffix.
  local upstream="${1#*:}"
  [[ "$upstream" =~ ^([0-9]+\.[0-9]+\.[0-9]+)($|\+|-[0-9]) ]] || return 1
  node_meets_minimum "${BASH_REMATCH[1]}"
}

install_prerequisites() {
  local need_git=0
  local need_node=0
  local need_tar=0
  local need_dl=0
  local missing_desc=""

  if [ "$USE_GIT" -eq 1 ] && [ "$GIT_OK" -eq 0 ]; then
    need_git=1
    missing_desc="git"
  fi
  if [ "$NODE_OK" -eq 0 ]; then
    need_node=1
    missing_desc="${missing_desc:+${missing_desc}, }node >= ${MIN_NODE_VERSION}"
  fi
  if [ "$USE_GIT" -eq 0 ]; then
    if [ "$TAR_OK" -eq 0 ]; then
      need_tar=1
      missing_desc="${missing_desc:+${missing_desc}, }tar"
    fi
    if [ -z "$DOWNLOADER" ]; then
      need_dl=1
      missing_desc="${missing_desc:+${missing_desc}, }curl"
    fi
  fi

  if [ "$need_git" -eq 0 ] && [ "$need_node" -eq 0 ] && [ "$need_tar" -eq 0 ] && [ "$need_dl" -eq 0 ]; then
    return 0
  fi

  local pkg_mgr
  pkg_mgr="$(detect_pkg_manager)"
  if [ -z "$pkg_mgr" ]; then
    err "Missing prerequisites (${missing_desc}) and no supported package manager (brew, apt-get, dnf, pacman) was found."
    print_manual_fallback "$need_git" "$need_node" "$need_tar" "$need_dl"
    exit 1
  fi

  info "Missing/outdated prerequisites: ${missing_desc}."
  if [ "$YES_MODE" -eq 0 ] && [ -t 0 ]; then
    local reply=""
    printf 'Install via %s now? [Y/n] ' "$pkg_mgr"
    IFS= read -r reply || true
    case "$reply" in
      [Nn]|[Nn][Oo])
        warn "Prerequisite installation cancelled."
        print_manual_fallback "$need_git" "$need_node" "$need_tar" "$need_dl"
        exit 1
        ;;
    esac
  fi

  local install_failed=0
  case "$pkg_mgr" in
    brew)
      info "Installing prerequisites with Homebrew..."
      if [ "$need_git" -eq 1 ]; then
        NONINTERACTIVE=1 brew install git || install_failed=1
      fi
      if [ "$need_tar" -eq 1 ] && [ "$install_failed" -eq 0 ]; then
        NONINTERACTIVE=1 brew install gnu-tar || install_failed=1
      fi
      if [ "$need_dl" -eq 1 ] && [ "$install_failed" -eq 0 ]; then
        NONINTERACTIVE=1 brew install curl || install_failed=1
      fi
      if [ "$need_node" -eq 1 ] && [ "$install_failed" -eq 0 ]; then
        if brew list --formula node >/dev/null 2>&1; then
          NONINTERACTIVE=1 brew upgrade node || install_failed=1
        else
          NONINTERACTIVE=1 brew install node || install_failed=1
        fi
      fi
      local brew_prefix=""
      brew_prefix="$(brew --prefix 2>/dev/null || true)"
      if [ -n "$brew_prefix" ] && [ -d "${brew_prefix}/bin" ] && ! is_in_path "${brew_prefix}/bin"; then
        PATH="${brew_prefix}/bin:${PATH}"
        export PATH
      fi
      ;;
    apt-get)
      if ! resolve_sudo; then
        print_manual_fallback "$need_git" "$need_node" "$need_tar" "$need_dl"
        exit 1
      fi
      local apt_pkgs=()
      [ "$need_git" -eq 1 ] && apt_pkgs+=(git)
      [ "$need_node" -eq 1 ] && apt_pkgs+=(nodejs)
      [ "$need_tar" -eq 1 ] && apt_pkgs+=(tar)
      [ "$need_dl" -eq 1 ] && apt_pkgs+=(curl)
      info "Installing prerequisites with apt-get (${apt_pkgs[*]})..."
      if ! run_privileged env DEBIAN_FRONTEND=noninteractive apt-get update; then
        install_failed=1
      else
        if [ "$need_node" -eq 1 ]; then
          local apt_node_cand=""
          apt_node_cand="$(get_apt_nodejs_candidate || true)"
          if ! apt_node_meets_minimum "$apt_node_cand"; then
            err "apt candidate for 'nodejs' is '${apt_node_cand:-(none)}', which does not satisfy Node.js >= ${MIN_NODE_VERSION}."
            err "Refusing to run 'apt-get install -y nodejs' with an outdated or unavailable Node.js package."
            err "Install Node.js >= ${RECOMMENDED_NODE_VERSION} via NodeSource, fnm, or nvm, then re-run this installer."
            print_manual_fallback "$need_git" "$need_node" "$need_tar" "$need_dl"
            exit 1
          fi
        fi
        if ! run_privileged env DEBIAN_FRONTEND=noninteractive apt-get install -y "${apt_pkgs[@]}"; then
          install_failed=1
        fi
      fi
      ;;
    dnf)
      if ! resolve_sudo; then
        print_manual_fallback "$need_git" "$need_node" "$need_tar" "$need_dl"
        exit 1
      fi
      local dnf_pkgs=()
      [ "$need_git" -eq 1 ] && dnf_pkgs+=(git)
      [ "$need_node" -eq 1 ] && dnf_pkgs+=(nodejs)
      [ "$need_tar" -eq 1 ] && dnf_pkgs+=(tar)
      [ "$need_dl" -eq 1 ] && dnf_pkgs+=(curl)
      info "Installing prerequisites with dnf (${dnf_pkgs[*]})..."
      if ! run_privileged dnf install -y "${dnf_pkgs[@]}"; then
        install_failed=1
      fi
      ;;
    pacman)
      if ! resolve_sudo; then
        print_manual_fallback "$need_git" "$need_node" "$need_tar" "$need_dl"
        exit 1
      fi
      local pac_pkgs=()
      [ "$need_git" -eq 1 ] && pac_pkgs+=(git)
      [ "$need_node" -eq 1 ] && pac_pkgs+=(nodejs)
      [ "$need_tar" -eq 1 ] && pac_pkgs+=(tar)
      [ "$need_dl" -eq 1 ] && pac_pkgs+=(curl)
      info "Installing prerequisites with pacman (${pac_pkgs[*]})..."
      if ! run_privileged pacman -S --needed --noconfirm "${pac_pkgs[@]}"; then
        warn "pacman installation failed. If your local package database is stale, run 'sudo pacman -Syu' separately first, then re-run this installer."
        install_failed=1
      fi
      ;;
  esac

  hash -r 2>/dev/null || true
  check_prerequisites

  if [ "$install_failed" -ne 0 ] || ! prerequisites_satisfied; then
    local still_git=0 still_node=0 still_tar=0 still_dl=0
    [ "$USE_GIT" -eq 1 ] && [ "$GIT_OK" -eq 0 ] && still_git=1
    [ "$NODE_OK" -eq 0 ] && still_node=1
    if [ "$USE_GIT" -eq 0 ]; then
      [ "$TAR_OK" -eq 0 ] && still_tar=1
      [ -z "$DOWNLOADER" ] && still_dl=1
    fi

    if [ "$still_node" -eq 1 ] && [ "$NODE_WSL_INTEROP" -eq 1 ]; then
      err "Only a Windows interop 'node' was found at '${NODE_BIN_PATH}'; Harness Manager requires a native Linux Node.js >= ${MIN_NODE_VERSION}."
    elif [ "$still_node" -eq 1 ] && [ -n "$NODE_VERSION" ]; then
      err "Node.js ${NODE_VERSION} is installed, but Harness Manager requires Node.js >= ${MIN_NODE_VERSION}."
    else
      err "Prerequisites are still not satisfied after running ${pkg_mgr}."
    fi
    print_manual_fallback "$still_git" "$still_node" "$still_tar" "$still_dl"
    exit 1
  fi

  if [ "$USE_GIT" -eq 1 ]; then
    ok "Prerequisites verified: ${GIT_VERSION}, node ${NODE_VERSION}."
  else
    ok "Prerequisites verified: node ${NODE_VERSION}, tar, ${DOWNLOADER}."
  fi
}

run_check_only() {
  check_prerequisites
  printf '%sHarness Manager (hm) — environment check%s\n' "$C_BOLD" "$C_RESET"
  if [ "$USE_GIT" -eq 1 ]; then
    printf '  mode:        git (--git)\n'
  elif [ -n "$REQUESTED_VERSION" ]; then
    printf '  mode:        release archive (%s; no git required)\n' "$REQUESTED_VERSION"
  else
    printf '  mode:        release archive (no git required)\n'
    printf '  Offline check assumes v3. Use --check-only --version <tag> to check a specific release.\n'
  fi

  if [ "$NODE_OK" -eq 1 ]; then
    printf '  node:        %sOK%s (%s >= %s)\n' "$C_GREEN" "$C_RESET" "$NODE_VERSION" "$MIN_NODE_VERSION"
  elif [ "$NODE_WSL_INTEROP" -eq 1 ]; then
    printf '  node:        %sUNSUPPORTED (WSL interop)%s (%s — native Linux node >= %s required)\n' "$C_RED" "$C_RESET" "$NODE_BIN_PATH" "$MIN_NODE_VERSION"
  elif [ -n "$NODE_VERSION" ]; then
    printf '  node:        %sOUTDATED%s (%s, requires >= %s)\n' "$C_RED" "$C_RESET" "$NODE_VERSION" "$MIN_NODE_VERSION"
  else
    printf '  node:        %sMISSING%s (requires >= %s)\n' "$C_RED" "$C_RESET" "$MIN_NODE_VERSION"
  fi

  if [ "$USE_GIT" -eq 1 ]; then
    if [ "$GIT_OK" -eq 1 ]; then
      printf '  git:         %sOK%s (%s)\n' "$C_GREEN" "$C_RESET" "$GIT_VERSION"
    else
      printf '  git:         %sMISSING%s\n' "$C_RED" "$C_RESET"
    fi
  else
    if [ "$TAR_OK" -eq 1 ]; then
      printf '  tar:         %sOK%s\n' "$C_GREEN" "$C_RESET"
    else
      printf '  tar:         %sMISSING%s\n' "$C_RED" "$C_RESET"
    fi
    if [ -n "$DOWNLOADER" ]; then
      printf '  downloader:  %sOK%s (%s)\n' "$C_GREEN" "$C_RESET" "$DOWNLOADER"
    else
      printf '  downloader:  %sMISSING%s (need curl or wget)\n' "$C_RED" "$C_RESET"
    fi
    printf '  git:         %sskipped%s (not required in release mode; only checked with --git)\n' "$C_DIM" "$C_RESET"
  fi

  local target_conflict=0
  if has_bin_dir_conflict "$INSTALL_DIR"; then
    printf '  install dir: %sCONFLICT%s (%s conflicts with wrapper bin directory %s)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR" "$BIN_DIR"
    target_conflict=1
  elif [ "$USE_GIT" -eq 1 ]; then
    if [ -L "$INSTALL_DIR" ]; then
      printf '  install dir: %sCONFLICT%s (%s is a symbolic link)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR"
      target_conflict=1
    elif [ -e "$INSTALL_DIR/.git" ] || [ -L "$INSTALL_DIR/.git" ]; then
      if [ "$GIT_OK" -ne 1 ]; then
        printf '  install dir: %sPRESENT (git)%s (%s, .git found; install git to verify)\n' "$C_YELLOW" "$C_RESET" "$INSTALL_DIR"
      else
        local inside_wt="" expected_dir="" actual_toplevel="" origin_url=""
        inside_wt="$(run_git -C "$INSTALL_DIR" rev-parse --is-inside-work-tree 2>/dev/null || true)"
        expected_dir="$(canonicalize_dir "$INSTALL_DIR" || true)"
        actual_toplevel="$(run_git -C "$INSTALL_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
        if [ -n "$actual_toplevel" ]; then
          actual_toplevel="$(canonicalize_dir "$actual_toplevel" || true)"
        fi
        origin_url="$(run_git -C "$INSTALL_DIR" remote get-url origin 2>/dev/null || run_git -C "$INSTALL_DIR" config --get remote.origin.url 2>/dev/null || true)"

        if [ "$inside_wt" != "true" ] || [ -z "$expected_dir" ] || [ "$actual_toplevel" != "$expected_dir" ]; then
          printf '  install dir: %sCONFLICT%s (%s has an invalid or non-root .git entry)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR"
          target_conflict=1
        elif ! is_canonical_origin_url "$origin_url"; then
          printf '  install dir: %sCONFLICT%s (%s is a git repo with an unrecognized origin remote)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR"
          target_conflict=1
        else
          local status_out="" status_rc=0 commit_short="" branch="" upstream_remote="" upstream_ref=""
          if status_out="$(run_git --no-optional-locks -C "$INSTALL_DIR" status --porcelain 2>/dev/null)"; then
            status_rc=0
          else
            status_rc=$?
          fi
          commit_short="$(run_git -C "$INSTALL_DIR" rev-parse --short HEAD 2>/dev/null || printf 'unknown')"
          branch="$(run_git -C "$INSTALL_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
          if [ "$status_rc" -ne 0 ]; then
            printf '  install dir: %sCONFLICT (git status failed)%s (%s @ %s, exit %s)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR" "$commit_short" "$status_rc"
            target_conflict=1
          elif [ -n "$status_out" ]; then
            printf '  install dir: %sCONFLICT (dirty git repo)%s (%s @ %s)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR" "$commit_short"
            target_conflict=1
          elif [ -z "$branch" ] || [[ "$branch" == -* ]]; then
            printf '  install dir: %sCONFLICT (detached HEAD)%s (%s @ %s)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR" "$commit_short"
            target_conflict=1
          else
            upstream_remote="$(run_git -C "$INSTALL_DIR" config --get "branch.${branch}.remote" 2>/dev/null || true)"
            upstream_ref="$(run_git -C "$INSTALL_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null || true)"
            if [ "$upstream_remote" != "origin" ] || [ "$upstream_ref" != "origin/${branch}" ]; then
              printf '  install dir: %sCONFLICT (unexpected upstream)%s (%s on branch %s)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR" "$branch"
              target_conflict=1
            else
              printf '  install dir: %sINSTALLED (git)%s (%s @ %s, clean)\n' "$C_GREEN" "$C_RESET" "$INSTALL_DIR" "$commit_short"
            fi
          fi
        fi
      fi
    elif [ -d "$INSTALL_DIR" ]; then
      if is_dir_empty "$INSTALL_DIR"; then
        printf '  install dir: %sEMPTY%s (%s)\n' "$C_DIM" "$C_RESET" "$INSTALL_DIR"
      else
        printf '  install dir: %sCONFLICT%s (%s is non-empty and not a git repository)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR"
        target_conflict=1
      fi
    elif [ -e "$INSTALL_DIR" ]; then
      printf '  install dir: %sCONFLICT%s (%s exists and is not a directory)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR"
      target_conflict=1
    else
      printf '  install dir: %snot installed%s (%s)\n' "$C_DIM" "$C_RESET" "$INSTALL_DIR"
    fi
  else
    if [ -L "$INSTALL_DIR" ]; then
      printf '  install dir: %sCONFLICT%s (%s is a symbolic link)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR"
      target_conflict=1
    elif [ -e "$INSTALL_DIR/.git" ] || [ -L "$INSTALL_DIR/.git" ]; then
      printf '  install dir: %sCONFLICT%s (%s is a git checkout; re-run with --git or pass --dir <path>)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR"
      target_conflict=1
    elif [ -d "$INSTALL_DIR" ]; then
      if is_dir_empty "$INSTALL_DIR"; then
        printf '  install dir: %sEMPTY%s (%s)\n' "$C_DIM" "$C_RESET" "$INSTALL_DIR"
      elif is_managed_release_dir "$INSTALL_DIR"; then
        printf '  install dir: %sINSTALLED (release)%s (%s)\n' "$C_GREEN" "$C_RESET" "$INSTALL_DIR"
      elif is_harness_manager_package "$INSTALL_DIR"; then
        printf '  install dir: %sCONFLICT%s (%s lacks installer ownership marker %s)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR" "$RELEASE_MARKER_FILE"
        target_conflict=1
      else
        printf '  install dir: %sCONFLICT%s (%s is non-empty and not an installer-managed harness-mgr release)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR"
        target_conflict=1
      fi
    elif [ -e "$INSTALL_DIR" ]; then
      printf '  install dir: %sCONFLICT%s (%s exists and is not a directory)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR"
      target_conflict=1
    else
      printf '  install dir: %snot installed%s (%s)\n' "$C_DIM" "$C_RESET" "$INSTALL_DIR"
    fi
  fi

  if [ "${USING_DEFAULT_DIR:-0}" -eq 1 ] && [ -n "${LEGACY_INSTALL_DIR:-}" ] && is_verified_legacy_release_dir "$LEGACY_INSTALL_DIR"; then
    printf '  legacy dir:  %sFOUND%s (%s — will migrate to %s and clean up after install)\n' "$C_CYAN" "$C_RESET" "$LEGACY_INSTALL_DIR" "$INSTALL_DIR"
  fi

  if [ -e "$BIN_DIR" ] && [ ! -d "$BIN_DIR" ]; then
    printf '  wrapper:     %sCONFLICT%s (%s exists and is not a directory)\n' "$C_RED" "$C_RESET" "$BIN_DIR"
    target_conflict=1
  elif detect_npm_managed_wrapper; then
    local npm_cleanup_hint="${NPM_WRAPPER_CLEANUP_CMD:-npm uninstall -g harness-mgr}"
    printf '  wrapper:     %sCONFLICT%s (%s is already occupied by an npm-managed hm; uninstall with: %s)\n' "$C_RED" "$C_RESET" "$WRAPPER_PATH" "$npm_cleanup_hint"
    target_conflict=1
  elif [ -L "$WRAPPER_PATH" ]; then
    printf '  wrapper:     %sCONFLICT%s (%s is a symbolic link)\n' "$C_RED" "$C_RESET" "$WRAPPER_PATH"
    target_conflict=1
  elif [ -d "$WRAPPER_PATH" ]; then
    printf '  wrapper:     %sCONFLICT%s (%s is a directory)\n' "$C_RED" "$C_RESET" "$WRAPPER_PATH"
    target_conflict=1
  elif [ -e "$WRAPPER_PATH" ]; then
    if [ ! -f "$WRAPPER_PATH" ]; then
      printf '  wrapper:     %sCONFLICT%s (%s is not a regular file)\n' "$C_RED" "$C_RESET" "$WRAPPER_PATH"
      target_conflict=1
    elif ! is_recognized_wrapper "$WRAPPER_PATH"; then
      printf '  wrapper:     %sCONFLICT%s (%s exists and is not a Harness Manager wrapper)\n' "$C_RED" "$C_RESET" "$WRAPPER_PATH"
      target_conflict=1
    elif [ -x "$WRAPPER_PATH" ]; then
      printf '  wrapper:     %sINSTALLED%s (%s)\n' "$C_GREEN" "$C_RESET" "$WRAPPER_PATH"
    else
      printf '  wrapper:     %sNOT EXECUTABLE%s (%s)\n' "$C_YELLOW" "$C_RESET" "$WRAPPER_PATH"
    fi
  else
    printf '  wrapper:     %snot installed%s (%s)\n' "$C_DIM" "$C_RESET" "$WRAPPER_PATH"
  fi

  local shadowed_hm=""
  shadowed_hm="$(find_shadowing_hm || true)"
  if is_in_path "$BIN_DIR"; then
    if [ -n "$shadowed_hm" ]; then
      printf '  PATH:        %sSHADOWED%s (%s is on PATH, but %s appears earlier)\n' "$C_YELLOW" "$C_RESET" "$BIN_DIR" "$shadowed_hm"
    else
      printf '  PATH:        %sOK%s (%s is on PATH)\n' "$C_GREEN" "$C_RESET" "$BIN_DIR"
    fi
  else
    if [ -n "$shadowed_hm" ]; then
      printf '  PATH:        %sMISSING%s (%s is not on PATH; another hm exists at %s)\n' "$C_YELLOW" "$C_RESET" "$BIN_DIR" "$shadowed_hm"
    else
      printf '  PATH:        %sMISSING%s (%s is not on PATH)\n' "$C_YELLOW" "$C_RESET" "$BIN_DIR"
    fi
  fi

  if detect_npm_prefix_bin_collision; then
    local man_path="$NPM_PREFIX_MAN_PATH"
    if [ "$NPM_PREFIX_BIN_COLLISION" -ne 1 ]; then
      # Man-page-only collision: report it even though the bin dirs differ.
      if [ -e "$man_path" ] || [ -L "$man_path" ]; then
        if is_owned_hm_man_page "$man_path" "${INSTALL_DIR}/man/hm.1"; then
          printf '  npm prefix:  %sWARNING%s (%s shares man page path %s; switching to npm later requires removing installer-owned %s first)\n' \
            "$C_YELLOW" "$C_RESET" "$NPM_COLLIDING_PREFIX" "$man_path" "$man_path"
        else
          printf '  npm prefix:  %sWARNING%s (%s shares man page path %s; switching to npm later requires inspecting %s before removing)\n' \
            "$C_YELLOW" "$C_RESET" "$NPM_COLLIDING_PREFIX" "$man_path" "$man_path"
        fi
      else
        printf '  npm prefix:  %sWARNING%s (%s shares man page path %s; switching to npm later requires checking %s if installed)\n' \
          "$C_YELLOW" "$C_RESET" "$NPM_COLLIDING_PREFIX" "$man_path" "$man_path"
      fi
    elif [ "$NPM_PREFIX_MAN_COLLISION" -eq 1 ]; then
      if [ -e "$man_path" ] || [ -L "$man_path" ]; then
        if is_owned_hm_man_page "$man_path" "${INSTALL_DIR}/man/hm.1"; then
          printf '  npm prefix:  %sWARNING%s (%s shares %s with %s; switching to npm later requires removing %s and installer-owned %s first)\n' \
            "$C_YELLOW" "$C_RESET" "$NPM_COLLIDING_PREFIX" "$BIN_DIR" "$WRAPPER_PATH" "$WRAPPER_PATH" "$man_path"
        else
          printf '  npm prefix:  %sWARNING%s (%s shares %s with %s; switching to npm later requires removing %s first and inspecting %s before removing)\n' \
            "$C_YELLOW" "$C_RESET" "$NPM_COLLIDING_PREFIX" "$BIN_DIR" "$WRAPPER_PATH" "$WRAPPER_PATH" "$man_path"
        fi
      else
        printf '  npm prefix:  %sWARNING%s (%s shares %s with %s; switching to npm later requires removing %s and checking %s if installed)\n' \
          "$C_YELLOW" "$C_RESET" "$NPM_COLLIDING_PREFIX" "$BIN_DIR" "$WRAPPER_PATH" "$WRAPPER_PATH" "$man_path"
      fi
    else
      printf '  npm prefix:  %sWARNING%s (%s shares %s with %s; switching to npm later requires removing %s first)\n' \
        "$C_YELLOW" "$C_RESET" "$NPM_COLLIDING_PREFIX" "$BIN_DIR" "$WRAPPER_PATH" "$WRAPPER_PATH"
    fi
  fi

  detect_nerd_font
  if [ "$NERD_FONT_DETECTED" -eq 1 ]; then
    printf '  nerd font:   %sOK%s (%s)\n' "$C_GREEN" "$C_RESET" "$NERD_FONT_REASON"
  else
    printf '  nerd font:   %snot detected%s (optional; hm falls back to Unicode/ASCII — pass --install-font to install JetBrainsMono Nerd Font)\n' "$C_DIM" "$C_RESET"
  fi
  if [ "$IS_WSL_ENV" -eq 1 ] && [ "$NERD_FONT_WT_HAS_NERD" -eq 0 ]; then
    printf '               %snote: on WSL, glyph rendering is controlled by your Windows host terminal font (e.g. Windows Terminal)%s\n' "$C_DIM" "$C_RESET"
  fi

  if prerequisites_satisfied && [ "$target_conflict" -eq 0 ]; then
    exit 0
  fi
  exit 1
}

fetch_url() {
  local url="$1"
  local dest="$2"

  if [[ "$url" != https://* ]]; then
    err "Refusing non-HTTPS URL: ${url}"
    return 1
  fi

  local is_github_api=0
  case "$url" in
    https://api.github.com/*) is_github_api=1 ;;
  esac

  if [ "$DOWNLOADER" = "curl" ]; then
    if [ "$is_github_api" -eq 1 ]; then
      curl -fsSL --proto '=https' --tlsv1.2 --proto-redir '=https' \
        -H 'Accept: application/vnd.github+json' \
        -H 'User-Agent: harness-mgr-installer' \
        -o "$dest" "$url"
    else
      curl -fsSL --proto '=https' --tlsv1.2 --proto-redir '=https' \
        -H 'User-Agent: harness-mgr-installer' \
        -o "$dest" "$url"
    fi
  elif [ "$DOWNLOADER" = "wget" ]; then
    if [ "$is_github_api" -eq 1 ]; then
      wget -q --https-only --secure-protocol=TLSv1_2 \
        --header='Accept: application/vnd.github+json' \
        --header='User-Agent: harness-mgr-installer' \
        -O "$dest" "$url"
    else
      wget -q --https-only --secure-protocol=TLSv1_2 \
        --header='User-Agent: harness-mgr-installer' \
        -O "$dest" "$url"
    fi
  else
    err "Neither curl nor wget is available."
    return 1
  fi
}

resolve_release_tag() {
  if [ -n "$REQUESTED_VERSION" ]; then
    local normalized="$REQUESTED_VERSION"
    if [[ "$normalized" != v* ]]; then
      normalized="v${normalized}"
    fi
    if ! is_valid_version_tag "$normalized"; then
      err "Invalid release tag '${REQUESTED_VERSION}'."
      exit 2
    fi
    printf '%s' "$normalized"
    return 0
  fi

  local meta_file="${STAGING_DIR}/latest-release.json"
  info "Fetching latest Harness Manager release metadata..." >&2
  if ! fetch_url "$LATEST_RELEASE_API" "$meta_file"; then
    err "Failed to fetch latest release info from ${LATEST_RELEASE_API}."
    err "Check network connectivity or specify a tag explicitly with --version <tag>."
    exit 1
  fi

  local tag=""
  tag="$(node -e '
    const fs = require("node:fs");
    try {
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (data && typeof data.tag_name === "string") {
        process.stdout.write(data.tag_name.trim());
      }
    } catch {
      process.exit(1);
    }
  ' "$meta_file" 2>/dev/null || true)"

  if [ -z "$tag" ] || ! is_valid_version_tag "$tag"; then
    err "Received invalid or empty release tag from GitHub API: '${tag:-<empty>}'."
    exit 1
  fi

  printf '%s' "$tag"
}

# Existing Node 20+ can read release metadata. New installs must meet the v3 minimum.
# The caller checks the actual release minimum before downloading the archive.
resolve_latest_archive() {
  local install_major="$MIN_NODE_MAJOR" install_minor="$MIN_NODE_MINOR"
  local MIN_NODE_MAJOR=20 MIN_NODE_MINOR=0 MIN_NODE_VERSION=20.0.0
  check_prerequisites
  if [ "$NODE_OK" -eq 0 ]; then
    MIN_NODE_MAJOR="$install_major"
    MIN_NODE_MINOR="$install_minor"
    MIN_NODE_VERSION="$RECOMMENDED_NODE_VERSION"
  fi
  if ! prerequisites_satisfied; then
    install_prerequisites
  fi
  assert_safe_release_target "$INSTALL_DIR"
  STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/harness-mgr-install.XXXXXX")"
  REQUESTED_VERSION="$(resolve_release_tag)"
}

install_from_release() {
  # Fail fast before downloading if $INSTALL_DIR is clearly unsafe to overwrite.
  assert_safe_release_target "$INSTALL_DIR"

  if [ -z "$STAGING_DIR" ]; then
    STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/harness-mgr-install.XXXXXX")"
  fi

  local tag
  tag="$(resolve_release_tag)"
  local archive_url="${ARCHIVE_BASE_URL}/${tag}.tar.gz"
  local archive_file="${STAGING_DIR}/release.tar.gz"
  local extract_root="${STAGING_DIR}/extract"
  mkdir -p "$extract_root"

  info "Downloading Harness Manager ${tag} (${archive_url})..."
  if ! fetch_url "$archive_url" "$archive_file" || [ ! -s "$archive_file" ]; then
    err "Failed to download release archive: ${archive_url}"
    exit 1
  fi

  info "Extracting release archive..."
  if ! tar -xzf "$archive_file" -C "$extract_root"; then
    err "Failed to extract release archive '${archive_file}'."
    exit 1
  fi

  local extracted_dir=""
  local entries=()
  shopt -s nullglob
  entries=("${extract_root}"/*)
  shopt -u nullglob
  if [ "${#entries[@]}" -eq 1 ] && [ -d "${entries[0]}" ]; then
    extracted_dir="${entries[0]}"
  elif [ -f "${extract_root}/bin/hm.js" ] && [ -f "${extract_root}/package.json" ]; then
    extracted_dir="$extract_root"
  fi

  if [ -z "$extracted_dir" ] || ! is_harness_manager_dir "$extracted_dir"; then
    err "Extracted archive does not contain a valid Harness Manager package (missing bin/hm.js or package.json)."
    exit 1
  fi

  local parent_dir
  parent_dir="$(dirname "$INSTALL_DIR")"
  mkdir -p "$parent_dir"

  # Stage on the same filesystem for an atomic, rollback-safe swap.
  NEXT_DIR="$(mktemp -d "${parent_dir}/.harness-mgr-next.XXXXXX")"
  chmod 0755 "$NEXT_DIR"
  cp -R "${extracted_dir}/." "$NEXT_DIR"

  if ! is_harness_manager_dir "$NEXT_DIR"; then
    err "Staged directory verification failed (missing bin/hm.js or package.json)."
    exit 1
  fi

  write_release_ownership_marker "$NEXT_DIR" "$tag"

  info "Verifying staged release..."
  local staged_ver=""
  if ! staged_ver="$(node "${NEXT_DIR}/bin/hm.js" --version)"; then
    err "Staged release smoke test failed ('node ${NEXT_DIR}/bin/hm.js --version' exited non-zero)."
    err "Aborting install; existing installation (if any) was left untouched."
    exit 1
  fi

  acquire_install_lock

  # Re-validate target ownership/safety and wrapper path under the lock immediately before
  # swapping so a concurrent/TOCTOU directory swap during download can never remove unrelated files.
  assert_safe_release_target "$INSTALL_DIR"
  assert_safe_wrapper_path

  if [ -d "$INSTALL_DIR" ]; then
    if is_dir_empty "$INSTALL_DIR"; then
      rmdir "$INSTALL_DIR"
      if ! rename_exact "$NEXT_DIR" "$INSTALL_DIR"; then
        err "Failed to move staged release into '${INSTALL_DIR}'."
        exit 1
      fi
      NEXT_DIR=""
    else
      local backup_parent backup_dir
      backup_parent="$(mktemp -d "${parent_dir}/.harness-mgr-backup.XXXXXX")"
      backup_dir="${backup_parent}/prev"
      if ! rename_exact "$INSTALL_DIR" "$backup_dir"; then
        rmdir "$backup_parent" 2>/dev/null || true
        err "Failed to back up existing install at '${INSTALL_DIR}'."
        exit 1
      fi
      if rename_exact "$NEXT_DIR" "$INSTALL_DIR"; then
        NEXT_DIR=""
        rm -rf "$backup_parent"
      else
        if rename_exact "$backup_dir" "$INSTALL_DIR"; then
          rmdir "$backup_parent" 2>/dev/null || rm -rf "$backup_parent" 2>/dev/null || true
          err "Failed to swap new release into '${INSTALL_DIR}' (previous install restored)."
        else
          err "Failed to swap new release into '${INSTALL_DIR}', and automatic rollback failed."
          err "Your previous installation was preserved at: ${backup_dir}"
          err "Recover manually with: mv $(shell_single_quote "$backup_dir") $(shell_single_quote "$INSTALL_DIR")"
        fi
        exit 1
      fi
    fi
  else
    if ! rename_exact "$NEXT_DIR" "$INSTALL_DIR"; then
      err "Failed to move staged release into '${INSTALL_DIR}'."
      exit 1
    fi
    NEXT_DIR=""
  fi
}

sync_repo() {
  if has_bin_dir_conflict "$INSTALL_DIR"; then
    err "Install path '${INSTALL_DIR}' conflicts with wrapper bin directory '${BIN_DIR}'."
    err "Refusing to use a target equal to, ancestral to, or inside '${BIN_DIR}'. Pass --dir <path> to choose another directory."
    exit 1
  fi
  if [ -L "$INSTALL_DIR" ]; then
    err "Install path is a symbolic link: ${INSTALL_DIR}"
    err "Remove it or specify another location with --dir <path>."
    exit 1
  fi
  if [ -e "$INSTALL_DIR" ] && [ ! -d "$INSTALL_DIR" ]; then
    err "Install path exists and is not a directory: ${INSTALL_DIR}"
    err "Remove it or specify another location with --dir <path>."
    exit 1
  fi

  acquire_install_lock

  if [ -L "$INSTALL_DIR" ]; then
    err "Install path is a symbolic link: ${INSTALL_DIR}"
    err "Remove it or specify another location with --dir <path>."
    exit 1
  fi
  if [ -e "$INSTALL_DIR" ] && [ ! -d "$INSTALL_DIR" ]; then
    err "Install path exists and is not a directory: ${INSTALL_DIR}"
    err "Remove it or specify another location with --dir <path>."
    exit 1
  fi

  if [ -e "$INSTALL_DIR/.git" ] || [ -L "$INSTALL_DIR/.git" ]; then
    local inside_wt="" expected_dir="" actual_toplevel=""
    inside_wt="$(run_git -C "$INSTALL_DIR" rev-parse --is-inside-work-tree 2>/dev/null || true)"
    expected_dir="$(canonicalize_dir "$INSTALL_DIR" || true)"
    actual_toplevel="$(run_git -C "$INSTALL_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
    if [ -n "$actual_toplevel" ]; then
      actual_toplevel="$(canonicalize_dir "$actual_toplevel" || true)"
    fi

    if [ "$inside_wt" != "true" ] || [ -z "$expected_dir" ] || [ "$actual_toplevel" != "$expected_dir" ]; then
      err "Directory does not resolve as the root of a valid git checkout: ${INSTALL_DIR}"
      err "Refusing to modify it. Choose another location with --dir <path>."
      exit 1
    fi

    local origin_url=""
    origin_url="$(run_git -C "$INSTALL_DIR" remote get-url origin 2>/dev/null || run_git -C "$INSTALL_DIR" config --get remote.origin.url 2>/dev/null || true)"
    if ! is_canonical_origin_url "$origin_url"; then
      err "Existing git repository at '${INSTALL_DIR}' does not have a canonical 'origin' remote for ${REPO_SLUG} (HTTPS or SSH)."
      err "Refusing to pull from an unrecognized remote. Pass --dir <path> to use another directory."
      exit 1
    fi

    local dirty=""
    if ! dirty="$(run_git -C "$INSTALL_DIR" status --porcelain 2>/dev/null)"; then
      err "Failed to inspect git working tree status in '${INSTALL_DIR}'."
      exit 1
    fi
    if [ -n "$dirty" ]; then
      err "Existing git repository at '${INSTALL_DIR}' has uncommitted changes:"
      printf '%s\n' "$dirty" >&2
      err "Refusing to clobber local changes. Commit/stash them or pass --dir <path>."
      exit 1
    fi

    local branch=""
    if ! branch="$(run_git -C "$INSTALL_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null)" || [ -z "$branch" ] || [[ "$branch" == -* ]]; then
      err "Existing git repository at '${INSTALL_DIR}' is in a detached HEAD state or on an invalid branch."
      err "Check out a branch tracking 'origin' or install to a fresh path with --dir <path>."
      exit 1
    fi

    local upstream_remote="" upstream_ref=""
    upstream_remote="$(run_git -C "$INSTALL_DIR" config --get "branch.${branch}.remote" 2>/dev/null || true)"
    upstream_ref="$(run_git -C "$INSTALL_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null || true)"
    if [ "$upstream_remote" != "origin" ] || [ "$upstream_ref" != "origin/${branch}" ]; then
      err "Branch '${branch}' in '${INSTALL_DIR}' is not configured to track 'origin/${branch}'."
      err "Switch to a branch tracking 'origin' or install to a fresh path with --dir <path>."
      exit 1
    fi

    info "Updating existing Harness Manager checkout in ${INSTALL_DIR} (origin/${branch})..."
    if ! run_git -C "$INSTALL_DIR" pull --ff-only origin "$branch"; then
      err "Fast-forward update failed in '${INSTALL_DIR}' (branch '${branch}' may have diverged)."
      err "Resolve git state manually or install to a fresh path with --dir <path>."
      exit 1
    fi
  elif [ -d "$INSTALL_DIR" ]; then
    if ! is_dir_empty "$INSTALL_DIR"; then
      err "Directory '${INSTALL_DIR}' already exists, is non-empty, and is not a git repository."
      err "Refusing to delete existing files. Pass --dir <path> to use another directory."
      exit 1
    fi
    info "Cloning Harness Manager into ${INSTALL_DIR}..."
    run_git clone -- "$REPO_URL" "$INSTALL_DIR"
  else
    mkdir -p "$(dirname "$INSTALL_DIR")"
    info "Cloning Harness Manager into ${INSTALL_DIR}..."
    run_git clone -- "$REPO_URL" "$INSTALL_DIR"
  fi

  if [ ! -f "${INSTALL_DIR}/bin/hm.js" ]; then
    err "Expected entrypoint '${INSTALL_DIR}/bin/hm.js' was not found after sync."
    exit 1
  fi
}

read_installed_package_version() {
  local dir="$1"
  if [ -f "${dir}/package.json" ] && [ "${NODE_OK:-0}" -eq 1 ]; then
    node -e '
      const fs = require("node:fs");
      try {
        const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        if (pkg && typeof pkg.version === "string") process.stdout.write(pkg.version.trim());
      } catch {}
    ' "${dir}/package.json" 2>/dev/null || true
    return 0
  fi
  printf '%s' "${REQUESTED_VERSION:-}"
}

wrapper_marker_for_version() {
  local raw_ver="$1"
  local clean_ver="${raw_ver#v}"
  clean_ver="${clean_ver#V}"
  local core="${clean_ver%%-*}"
  local major="${core%%.*}"
  local rest="${core#*.}"
  local minor="${rest%%.*}"
  if [[ "$major" =~ ^[0-9]+$ ]] && [[ "$minor" =~ ^[0-9]+$ ]]; then
    if (( major < 2 || (major == 2 && minor < 7) )); then
      printf '%s' "$LEGACY_WRAPPER_MARKER_OLD"
      return 0
    fi
  fi
  printf '%s' "$WRAPPER_MARKER"
}

write_wrapper() {
  assert_safe_wrapper_path
  mkdir -p "$BIN_DIR"

  local entry_quoted wrapper_content active_marker installed_pkg_ver
  installed_pkg_ver="$(read_installed_package_version "$INSTALL_DIR")"
  active_marker="$(wrapper_marker_for_version "${installed_pkg_ver:-$REQUESTED_VERSION}")"
  entry_quoted="$(shell_single_quote "${INSTALL_DIR}/bin/hm.js")"
  wrapper_content="$(cat <<EOF
#!/usr/bin/env sh
${active_marker}
set -eu
exec node ${entry_quoted} "\$@"
EOF
)"

  if command -v mktemp >/dev/null 2>&1; then
    TMP_WRAPPER="$(mktemp "${BIN_DIR}/.hm.tmp.XXXXXX")"
    printf '%s\n' "$wrapper_content" >"$TMP_WRAPPER"
    chmod 0755 "$TMP_WRAPPER"
  elif command -v node >/dev/null 2>&1; then
    TMP_WRAPPER="$(node -e '
      const fs = require("fs");
      const path = require("path");
      const crypto = require("crypto");
      const binDir = process.argv[1];
      const content = process.argv[2] + "\n";
      for (let attempt = 0; attempt < 32; attempt++) {
        const candidate = path.join(binDir, ".hm.tmp." + crypto.randomBytes(8).toString("hex"));
        let fd;
        try {
          fd = fs.openSync(candidate, "wx", 0o755);
        } catch (err) {
          if (err && err.code === "EEXIST") continue;
          throw err;
        }
        try {
          fs.writeFileSync(fd, content, "utf8");
          fs.fchmodSync(fd, 0o755);
        } catch (err) {
          try { fs.closeSync(fd); } catch {}
          try { fs.unlinkSync(candidate); } catch {}
          throw err;
        }
        fs.closeSync(fd);
        process.stdout.write(candidate);
        process.exit(0);
      }
      process.stderr.write("Could not allocate a unique temporary wrapper file.\n");
      process.exit(1);
    ' -- "$BIN_DIR" "$wrapper_content")"
  else
    err "Cannot securely create temporary wrapper file: neither 'mktemp' nor 'node' is available."
    exit 1
  fi

  assert_safe_wrapper_path
  if ! rename_exact "$TMP_WRAPPER" "$WRAPPER_PATH"; then
    err "Failed to install wrapper at '${WRAPPER_PATH}'."
    exit 1
  fi
  TMP_WRAPPER=""
}

resolve_file_realpath() {
  local target="$1"
  [ -n "$target" ] || return 1
  local os_name=""
  os_name="$(uname -s 2>/dev/null || true)"
  case "$os_name" in
    CYGWIN*|MINGW*|MSYS*)
      # On MSYS/Git Bash, prefer POSIX readlink/shell canonicalization over Windows Node drive-letter paths.
      ;;
    *)
      if [ "${NODE_WSL_INTEROP:-0}" -ne 1 ] && command -v node >/dev/null 2>&1; then
        local resolved=""
        resolved="$(node -e '
          const fs = require("node:fs");
          try {
            process.stdout.write(fs.realpathSync.native(process.argv[1]));
          } catch {
            process.exit(1);
          }
        ' -- "$target" 2>/dev/null || true)"
        if [ -n "$resolved" ]; then
          printf '%s' "$resolved"
          return 0
        fi
      fi
      ;;
  esac
  if command -v readlink >/dev/null 2>&1; then
    local rl=""
    rl="$(readlink -f -- "$target" 2>/dev/null || true)"
    if [ -n "$rl" ]; then
      printf '%s' "$rl"
      return 0
    fi
  fi
  resolve_existing_canonical_path "$target" 2>/dev/null || normalize_path "$target"
}

verify_global_npm_package() {
  local dir="$1"
  [ -n "$dir" ] || return 1
  local pkg_base="${dir##*/}"
  case "$pkg_base" in
    harness-mgr|harness-manager) ;;
    *) return 1 ;;
  esac
  local nm_dir="${dir%/*}"
  [ "${nm_dir##*/}" = "node_modules" ] || return 1
  case "/${dir}/" in
    */_npx/*|*/.npx/*) return 1 ;;
  esac
  local nm_parent="${nm_dir%/*}"
  [ -n "$nm_parent" ] || nm_parent="/"
  local marker=""
  for marker in package.json package-lock.json npm-shrinkwrap.json yarn.lock pnpm-lock.yaml bun.lock bun.lockb .git; do
    if [ -e "${nm_parent%/}/${marker}" ] || [ -L "${nm_parent%/}/${marker}" ]; then
      return 1
    fi
  done
  local pkg_json="${dir}/package.json"
  if [ -L "$pkg_json" ] || [ ! -f "$pkg_json" ] || [ -p "$pkg_json" ] || [ ! -r "$pkg_json" ]; then
    return 1
  fi
  local pkg_name=""
  pkg_name="$(head -c 65536 -- "$pkg_json" 2>/dev/null | tr -d '\000' | grep -Eo '"name"[[:space:]]*:[[:space:]]*"harness-(mgr|manager)"' | head -n 1 | sed -E 's/^.*"([^"]+)"$/\1/' || true)"
  [ "$pkg_name" = "$pkg_base" ] || return 1
  # On POSIX, `npm uninstall -g --prefix P` targets `P/lib/node_modules/<pkg>`.
  [ "${nm_parent##*/}" = "lib" ] || return 1
  local npm_prefix="${nm_parent%/lib}"
  [ -n "$npm_prefix" ] || return 1
  printf '%s\t%s' "$npm_prefix" "$pkg_name"
  return 0
}

infer_hm_install_dir_from_entry() {
  local entry="$1"
  [ -n "$entry" ] || return 1
  local norm=""
  norm="$(normalize_path "$entry" 2>/dev/null || printf '%s' "$entry")"
  local base="${norm##*/}"
  local parent="${norm%/*}"
  [ -n "$parent" ] && [ "$parent" != "$norm" ] || return 1
  local parent_base="${parent##*/}"
  case "$base" in
    hm.js|hm.mjs|hm.cjs|hm|harness-mgr)
      if [ "$parent_base" = "bin" ]; then
        local root="${parent%/*}"
        [ -n "$root" ] || root="/"
        printf '%s' "$root"
        return 0
      fi
      ;;
  esac
  return 1
}

SHADOW_TARGET_KEY=""
SHADOW_INSTALL_TYPE=""
SHADOW_CLEANUP_CMD=""
SHADOW_NPM_PREFIX=""

resolve_hm_candidate_info() {
  local cand="$1"
  local dir="$2"
  SHADOW_TARGET_KEY=""
  SHADOW_INSTALL_TYPE="manual"
  SHADOW_CLEANUP_CMD=""
  SHADOW_NPM_PREFIX=""

  local real_cand=""
  real_cand="$(resolve_file_realpath "$cand" 2>/dev/null || normalize_path "$cand")"
  local shim_kind="unknown"
  local entry_path=""
  local install_dir=""

  if [ -f "$real_cand" ] && [ ! -p "$real_cand" ] && [ -r "$real_cand" ]; then
    local head_text=""
    head_text="$(head -c 16384 -- "$real_cand" 2>/dev/null | tr -d '\000' || true)"
    if is_recognized_wrapper "$cand" 2>/dev/null; then
      shim_kind="hm-installer-wrapper"
      local exec_line=""
      exec_line="$(printf '%s\n' "$head_text" | grep -E '^[[:space:]]*exec[[:space:]]+node[[:space:]]+' | head -n 1 || true)"
      if [ -n "$exec_line" ]; then
        if [ "${NODE_WSL_INTEROP:-0}" -ne 1 ] && command -v node >/dev/null 2>&1; then
          entry_path="$(node -e '
            const line = process.argv[1] || "";
            const m = /^\s*exec\s+node\s+/.exec(line);
            if (!m) process.exit(0);
            let i = m[0].length, out = "", inS = false, inD = false;
            while (i < line.length) {
              const ch = line[i];
              if (inS) { if (ch === "\x27") inS = false; else out += ch; i++; continue; }
              if (inD) { if (ch === "\\" && i + 1 < line.length) { out += line[i + 1]; i += 2; continue; } if (ch === "\"") inD = false; else out += ch; i++; continue; }
              if (ch === "\x27") { inS = true; i++; continue; }
              if (ch === "\"") { inD = true; i++; continue; }
              if (ch === " " || ch === "\t") break;
              if (ch === "\\" && i + 1 < line.length) { out += line[i + 1]; i += 2; continue; }
              out += ch; i++;
            }
            process.stdout.write(out);
          ' -- "$exec_line" 2>/dev/null || true)"
        else
          entry_path="$(printf '%s' "$exec_line" | sed -E "s/^[[:space:]]*exec[[:space:]]+node[[:space:]]+['\"]?([^'\"[:space:]]+)['\"]?.*$/\1/" || true)"
        fi
      fi
    elif printf '%s' "$head_text" | grep -Eq '(\$basedir|\$\{basedir\})/(\.\./lib/)?node_modules/harness-(mgr|manager)/bin/hm\.js'; then
      shim_kind="npm"
      local rel_npm=""
      rel_npm="$(printf '%s' "$head_text" | grep -Eo '(\.\./lib/)?node_modules/harness-(mgr|manager)/bin/hm\.js' | head -n 1 || true)"
      if [ -n "$rel_npm" ]; then
        entry_path="${dir%/}/${rel_npm}"
      fi
    elif printf '%s' "$head_text" | grep -Eq '/Cellar/harness-mgr/[^/]+/(bin|libexec)/'; then
      shim_kind="homebrew"
      entry_path="$(printf '%s' "$head_text" | grep -Eo '/[^"'\''[:space:]]+/Cellar/harness-mgr/[^"'\''[:space:]]+' | head -n 1 || true)"
    fi
  fi

  if [ -n "$entry_path" ]; then
    if [[ "$entry_path" != /* ]]; then
      entry_path="${dir%/}/${entry_path}"
    fi
    local real_entry=""
    real_entry="$(resolve_file_realpath "$entry_path" 2>/dev/null || normalize_path "$entry_path")"
    install_dir="$(infer_hm_install_dir_from_entry "$real_entry" 2>/dev/null || true)"
  fi

  if [ -z "$install_dir" ]; then
    install_dir="$(infer_hm_install_dir_from_entry "$real_cand" 2>/dev/null || true)"
  fi

  if [ -n "$install_dir" ]; then
    install_dir="$(resolve_file_realpath "$install_dir" 2>/dev/null || normalize_path "$install_dir")"
  fi

  local verified_npm_meta=""
  case "${install_dir}:${real_cand}" in
    */Cellar/harness-mgr/*)
      SHADOW_INSTALL_TYPE="homebrew"
      ;;
    *)
      if [ -n "$install_dir" ] && [ -e "${install_dir}/.git" ]; then
        SHADOW_INSTALL_TYPE="git"
      elif [ -n "$install_dir" ] && [ -f "${install_dir}/${RELEASE_MARKER_FILE}" ]; then
        SHADOW_INSTALL_TYPE="release"
      elif [ -n "$install_dir" ] && verified_npm_meta="$(verify_global_npm_package "$install_dir" 2>/dev/null)" && [ -n "$verified_npm_meta" ]; then
        SHADOW_INSTALL_TYPE="npm"
      elif [ "$shim_kind" = "hm-installer-wrapper" ]; then
        SHADOW_INSTALL_TYPE="release"
      else
        SHADOW_INSTALL_TYPE="manual"
      fi
      ;;
  esac

  local keg_root=""
  if [ "$SHADOW_INSTALL_TYPE" = "homebrew" ]; then
    local cellar_src="${install_dir:-$real_cand}"
    keg_root="$(printf '%s' "$cellar_src" | sed -E 's|^(.*/Cellar/harness-mgr/[^/]+)(/.*)?$|\1|')"
    SHADOW_TARGET_KEY="homebrew:${keg_root}"
  elif [ -n "$install_dir" ]; then
    SHADOW_TARGET_KEY="dir:${install_dir}"
  else
    SHADOW_TARGET_KEY="bin:${real_cand}"
  fi

  if [ "$SHADOW_INSTALL_TYPE" = "npm" ] && [ -n "$verified_npm_meta" ]; then
    local npm_prefix="${verified_npm_meta%%$'\t'*}"
    local npm_pkg_name="${verified_npm_meta#*$'\t'}"
    if [ -n "$npm_prefix" ] && [ -n "$npm_pkg_name" ] && ! has_control_chars "$npm_prefix"; then
      SHADOW_NPM_PREFIX="$npm_prefix"
      SHADOW_CLEANUP_CMD="npm uninstall -g --prefix $(shell_single_quote "$npm_prefix") ${npm_pkg_name}"
    fi
  elif [ "$SHADOW_INSTALL_TYPE" = "homebrew" ] && [ -n "$keg_root" ]; then
    local brew_prefix="${keg_root%/Cellar/harness-mgr/*}"
    # Only recommend executing brew from standard trusted Homebrew prefixes (never arbitrary user-writable dirs).
    case "$brew_prefix" in
      /opt/homebrew|/usr/local|/home/linuxbrew/.linuxbrew)
        local brew_bin="${brew_prefix}/bin/brew"
        if [ -x "$brew_bin" ]; then
          SHADOW_CLEANUP_CMD="$(shell_single_quote "$brew_bin") uninstall harness-mgr"
        fi
        ;;
    esac
  elif [ "$shim_kind" = "hm-installer-wrapper" ] && [ ! -L "$cand" ] && ! has_control_chars "$cand"; then
    SHADOW_CLEANUP_CMD="rm -f $(shell_single_quote "$cand")"
  fi
}

find_shadowing_hm_entries() {
  hash -r 2>/dev/null || true
  [ -n "${PATH:-}" ] || return 1
  local install_real=""
  install_real="$(resolve_file_realpath "$INSTALL_DIR" 2>/dev/null || normalize_path "$INSTALL_DIR")"
  local own_target_key="dir:${install_real}"

  local seen_dirs=""
  local seen_targets=""
  local found_any=0
  local rest="${PATH}"
  local has_more=1
  local raw_dir=""

  while [ "$has_more" -eq 1 ]; do
    if [[ "$rest" == *:* ]]; then
      raw_dir="${rest%%:*}"
      rest="${rest#*:}"
    else
      raw_dir="$rest"
      rest=""
      has_more=0
    fi

    local dir_abs=""
    if [ -z "$raw_dir" ]; then
      # In POSIX/Bash, an empty PATH entry refers to the current working directory.
      dir_abs="$PWD"
    elif [[ "$raw_dir" != /* ]]; then
      dir_abs="${PWD%/}/${raw_dir}"
    else
      dir_abs="$raw_dir"
    fi
    local dir_norm=""
    dir_norm="$(normalize_path "$dir_abs" 2>/dev/null || printf '%s' "$dir_abs")"

    if paths_refer_to_same_file "$dir_norm" "$BIN_DIR"; then
      break
    fi

    case $'\n'"${seen_dirs}"$'\n' in
      *$'\n'"${dir_norm}"$'\n'*) ;;
      *)
        seen_dirs="${seen_dirs}${dir_norm}"$'\n'
        if [ -d "$dir_norm" ]; then
          local cand="${dir_norm%/}/hm"
          if [ -f "$cand" ] && [ -x "$cand" ]; then
            if ! paths_refer_to_same_file "$cand" "$WRAPPER_PATH"; then
              resolve_hm_candidate_info "$cand" "$dir_norm"
              if [ -z "$install_real" ] || [ "$SHADOW_TARGET_KEY" != "$own_target_key" ]; then
                case $'\n'"${seen_targets}"$'\n' in
                  *$'\n'"${SHADOW_TARGET_KEY}"$'\n'*) ;;
                  *)
                    seen_targets="${seen_targets}${SHADOW_TARGET_KEY}"$'\n'
                    if ! has_control_chars "$cand" && ! has_control_chars "$SHADOW_CLEANUP_CMD"; then
                      printf '%s\t%s\t%s\n' "$cand" "$SHADOW_INSTALL_TYPE" "$SHADOW_CLEANUP_CMD"
                      found_any=1
                    fi
                    ;;
                esac
              fi
            fi
          fi
        fi
        ;;
    esac
  done

  [ "$found_any" -eq 1 ]
}

find_shadowing_hm() {
  local first_line=""
  first_line="$(find_shadowing_hm_entries | head -n 1 || true)"
  if [ -z "$first_line" ]; then
    return 1
  fi
  printf '%s' "${first_line%%$'\t'*}"
  return 0
}

print_shadowing_hm_warnings() {
  local entries=""
  entries="$(find_shadowing_hm_entries || true)"
  if [ -z "$entries" ]; then
    return 0
  fi

  local in_bin_path=0
  if is_in_path "$BIN_DIR"; then
    in_bin_path=1
  fi

  if [ "$in_bin_path" -eq 1 ]; then
    warn "Warning: Another 'hm' / 'harness-mgr' appears earlier on PATH and shadows '${WRAPPER_PATH}':"
  else
    warn "Warning: Another 'hm' / 'harness-mgr' already exists on PATH and will shadow '${WRAPPER_PATH}':"
  fi

  local line="" s_path="" s_type="" s_cmd="" rest_tab=""
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    s_path="${line%%$'\t'*}"
    rest_tab="${line#*$'\t'}"
    s_type="${rest_tab%%$'\t'*}"
    s_cmd="${rest_tab#*$'\t'}"
    warn "  - ${s_path} (${s_type})"
    if [ -n "$s_cmd" ]; then
      warn "    Remove stale shim/install: ${s_cmd}"
    fi
  done <<< "$entries"

  if [ "$in_bin_path" -eq 1 ]; then
    warn "Remove the shadowing installation above or place '${BIN_DIR}' earlier in PATH (export PATH=\"\$HOME/.local/bin:\$PATH\")."
  else
    warn "Prepend '${BIN_DIR}' before it in PATH (export PATH=\"\$HOME/.local/bin:\$PATH\") or remove the shadowing installation above."
  fi
}

NPM_COLLIDING_PREFIX=""
NPM_PREFIX_BIN_COLLISION=0
NPM_PREFIX_MAN_COLLISION=0
NPM_PREFIX_MAN_PATH=""

# True when absolute path $1 is $2 or lies inside it. A root of "/" never matches: it is not a project directory.
path_is_same_or_inside() {
  local p="${1%/}" root="${2%/}"
  [ -n "$p" ] && [ -n "$root" ] || return 1
  case "${p}/" in
    "${root}/"*) return 0 ;;
  esac
  return 1
}

# Prints the physical directory that holds the final target of the symlink chain at $1 (at most 40 hops).
resolve_symlink_target_dir() {
  local cur="$1" link="" dir="" hops=0
  command -v readlink >/dev/null 2>&1 || return 1
  while [ -L "$cur" ]; do
    hops=$((hops + 1))
    [ "$hops" -le 40 ] || return 1
    link="$(readlink "$cur" 2>/dev/null || true)"
    [ -n "$link" ] || return 1
    case "$link" in
      /*) cur="$link" ;;
      *)
        dir="$(canonicalize_dir "${cur%/*}" 2>/dev/null || true)"
        [ -n "$dir" ] || return 1
        cur="${dir%/}/${link}"
        ;;
    esac
  done
  dir="${cur%/*}"
  [ -n "$dir" ] || dir="/"
  canonicalize_dir "$dir"
}

# True when directory $1 is the current directory, lies inside it, or lies inside a git checkout that encloses
# the current directory. The checkout is found with a filesystem walk: `git` is never run.
dir_is_inside_cwd_or_git_checkout() {
  local dir="$1" real_pwd="" probe=""
  [ -n "$dir" ] || return 1
  # Filesystem identity (-ef), never string equality: on case-insensitive volumes (default macOS APFS)
  # `/Users/Me/Proj` and `/users/me/proj` are one directory, and $PATH need not match $PWD's spelling.
  # A working directory of `/` is not a project directory and never matches.
  if ! [ "$PWD" -ef "/" ] 2>/dev/null; then
    if path_is_same_or_inside "$dir" "$PWD" || is_same_or_ancestor_existing "$PWD" "$dir"; then
      return 0
    fi
  fi
  real_pwd="$(canonicalize_dir "$PWD" 2>/dev/null || true)"
  [ -n "$real_pwd" ] || return 1
  if path_is_same_or_inside "$dir" "$real_pwd"; then
    return 0
  fi
  probe="$real_pwd"
  while [ -n "$probe" ] && [ "$probe" != "/" ]; do
    if [ -e "${probe}/.git" ]; then
      if path_is_same_or_inside "$dir" "$probe" || is_same_or_ancestor_existing "$probe" "$dir"; then
        return 0
      fi
    fi
    probe="${probe%/*}"
  done
  return 1
}

# Prints the absolute path of the npm binary on PATH, or fails when it cannot be trusted for an optional probe.
# `type -P` never returns a shell function or alias. A relative PATH hit, a project-local node_modules/.bin
# entry, and any binary whose directory OR symlink target lies in the current directory tree or an enclosing
# git checkout (for example ./bin/npm) are all refused, so the probe never runs repo-controlled code.
resolve_trusted_npm_path() {
  local cand=""
  cand="$(type -P npm 2>/dev/null || true)"
  [ -n "$cand" ] || return 1
  case "$cand" in
    /*) ;;
    *) return 1 ;;
  esac
  if has_control_chars "$cand"; then
    return 1
  fi
  if [ ! -f "$cand" ] || [ ! -x "$cand" ]; then
    return 1
  fi
  local cand_dir="${cand%/*}"
  [ -n "$cand_dir" ] || cand_dir="/"
  local real_dir="" target_dir="" check_dir=""
  real_dir="$(canonicalize_dir "$cand_dir" 2>/dev/null || true)"
  [ -n "$real_dir" ] || return 1
  if [ -L "$cand" ]; then
    # A symlink whose target cannot be resolved is refused: its real location is unknown.
    target_dir="$(resolve_symlink_target_dir "$cand" 2>/dev/null || true)"
    [ -n "$target_dir" ] || return 1
  else
    target_dir="$real_dir"
  fi
  for check_dir in "$cand_dir" "$real_dir" "$target_dir"; do
    if dir_is_inside_cwd_or_git_checkout "$check_dir"; then
      return 1
    fi
    case "$check_dir" in
      */node_modules/.bin) return 1 ;;
    esac
  done
  printf '%s\n' "$cand"
}

# Probes the global npm prefix and checks the bin dir and the hm.1 man-page destination independently.
# Returns 0 when either collides (NPM_PREFIX_BIN_COLLISION / NPM_PREFIX_MAN_COLLISION say which).
detect_npm_prefix_bin_collision() {
  NPM_COLLIDING_PREFIX=""
  NPM_PREFIX_BIN_COLLISION=0
  NPM_PREFIX_MAN_COLLISION=0
  NPM_PREFIX_MAN_PATH=""
  local npm_path=""
  npm_path="$(resolve_trusted_npm_path || true)"
  if [ -z "$npm_path" ]; then
    return 1
  fi
  if [ "${IS_WSL_ENV:-0}" -eq 1 ] && is_wsl_interop_path "$npm_path"; then
    return 1
  fi

  local probe_cache=""
  if command -v mktemp >/dev/null 2>&1; then
    probe_cache="$(mktemp -d "${TMPDIR:-/tmp}/hm-npm-probe.XXXXXX" 2>/dev/null || true)"
  fi
  if [ -n "$probe_cache" ]; then
    TMP_NPM_CACHE="$probe_cache"
  fi

  local raw_prefix=""
  if [ -n "$probe_cache" ]; then
    raw_prefix="$(
      NPM_CONFIG_UPDATE_NOTIFIER=false \
      NPM_CONFIG_CACHE="$probe_cache" \
      NPM_CONFIG_LOGS_MAX=0 \
      NODE_DISABLE_COMPILE_CACHE=1 \
      "$npm_path" prefix -g </dev/null 2>/dev/null | head -n 1 || true
    )"
    rm -rf "$probe_cache" 2>/dev/null || true
    TMP_NPM_CACHE=""
  elif [ "${CHECK_ONLY:-0}" -eq 1 ]; then
    # --check-only must never write: without a disposable cache dir npm may create ~/.npm, so skip the optional probe.
    return 1
  else
    raw_prefix="$(
      NPM_CONFIG_UPDATE_NOTIFIER=false \
      NPM_CONFIG_LOGS_MAX=0 \
      NODE_DISABLE_COMPILE_CACHE=1 \
      "$npm_path" prefix -g </dev/null 2>/dev/null | head -n 1 || true
    )"
  fi
  raw_prefix="${raw_prefix%$'\r'}"
  if [ -z "$raw_prefix" ] || has_control_chars "$raw_prefix"; then
    return 1
  fi
  case "$raw_prefix" in
    /*) ;;
    *) return 1 ;;
  esac

  local norm_prefix=""
  norm_prefix="$(normalize_path "$raw_prefix" 2>/dev/null || true)"
  [ -n "$norm_prefix" ] || return 1

  local bin_parent="${BIN_DIR%/*}"
  [ -n "$bin_parent" ] || bin_parent="/"
  local home_local=""
  home_local="$(normalize_path "${HOME%/}/.local" 2>/dev/null || true)"
  local npm_bin_dir="${norm_prefix%/}/bin"

  if paths_refer_to_same_file "$norm_prefix" "$bin_parent" \
    || { [ -n "$home_local" ] && paths_refer_to_same_file "$norm_prefix" "$home_local"; } \
    || paths_refer_to_same_file "$npm_bin_dir" "$BIN_DIR"; then
    NPM_PREFIX_BIN_COLLISION=1
  fi

  local xdg_data_dir=""
  xdg_data_dir="$(resolve_linux_xdg_data_dir)"
  NPM_PREFIX_MAN_PATH="${xdg_data_dir%/}/man/man1/hm.1"
  if paths_refer_to_same_dir_entry "$NPM_PREFIX_MAN_PATH" "${norm_prefix%/}/share/man/man1/hm.1" \
    || paths_refer_to_same_file "${xdg_data_dir%/}" "${norm_prefix%/}/share"; then
    NPM_PREFIX_MAN_COLLISION=1
  fi

  if [ "$NPM_PREFIX_BIN_COLLISION" -eq 1 ] || [ "$NPM_PREFIX_MAN_COLLISION" -eq 1 ]; then
    NPM_COLLIDING_PREFIX="$norm_prefix"
    return 0
  fi
  return 1
}

print_npm_prefix_collision_warning() {
  if ! detect_npm_prefix_bin_collision; then
    return 0
  fi
  local rm_target=""
  if [ "$WRAPPER_PATH" = "${HOME%/}/.local/bin/hm" ]; then
    rm_target="~/.local/bin/hm"
  else
    rm_target="$(shell_single_quote "$WRAPPER_PATH")"
  fi
  # man_path is the installer's <XDG data dir>/man/man1/hm.1 destination, resolved by the detector.
  local man_path="$NPM_PREFIX_MAN_PATH" man_shares_prefix="$NPM_PREFIX_MAN_COLLISION" man_rm_target=""
  if [ "$man_shares_prefix" -eq 1 ]; then
    if [ "$man_path" = "${HOME%/}/.local/share/man/man1/hm.1" ]; then
      man_rm_target="~/.local/share/man/man1/hm.1"
    else
      man_rm_target="$(shell_single_quote "$man_path")"
    fi
  fi
  if [ "$NPM_PREFIX_BIN_COLLISION" -ne 1 ]; then
    # Man-page-only collision: the bin dirs differ, but npm would still hit EEXIST at hm.1.
    if [ -e "$man_path" ] || [ -L "$man_path" ]; then
      warn "Warning: Your global npm prefix ('${NPM_COLLIDING_PREFIX}') shares the man page path '${man_path}' with the standalone installer."
      if is_owned_hm_man_page "$man_path" "${INSTALL_DIR}/man/hm.1"; then
        warn "Switching to npm later requires removing the installer-owned man page first so 'npm install -g harness-mgr' does not fail with EEXIST:"
        warn "  rm -f ${man_rm_target} && npm install -g harness-mgr"
      else
        warn "Note: '${man_path}' is not verified as installer-owned — inspect it before moving or removing it if npm reports EEXIST there."
      fi
    fi
    return 0
  fi
  warn "Warning: Your global npm prefix ('${NPM_COLLIDING_PREFIX}') shares '${BIN_DIR}' with the standalone hm launcher ('${WRAPPER_PATH}')."
  if [ "$man_shares_prefix" -eq 1 ] && { [ -e "$man_path" ] || [ -L "$man_path" ]; }; then
    if is_owned_hm_man_page "$man_path" "${INSTALL_DIR}/man/hm.1"; then
      warn "Switching to npm later requires removing '${WRAPPER_PATH}' and the installer-owned man page '${man_path}' first so 'npm install -g harness-mgr' does not fail with EEXIST:"
      warn "  rm -f ${rm_target} ${man_rm_target} && npm install -g harness-mgr"
    else
      warn "Switching to npm later requires removing '${WRAPPER_PATH}' first so 'npm install -g harness-mgr' does not fail with EEXIST:"
      warn "  rm -f ${rm_target} && npm install -g harness-mgr"
      warn "Note: '${man_path}' also exists under the same npm prefix and is not verified as installer-owned — inspect it before moving or removing it if npm reports EEXIST there."
    fi
  elif [ "$man_shares_prefix" -eq 1 ]; then
    warn "Switching to npm later requires removing '${WRAPPER_PATH}' first so 'npm install -g harness-mgr' does not fail with EEXIST:"
    warn "  rm -f ${rm_target} && npm install -g harness-mgr"
    warn "Note: If '${man_path}' is also present under this prefix, verify it is installer-owned before removing it."
  else
    warn "Switching to npm later requires removing '${WRAPPER_PATH}' first so 'npm install -g harness-mgr' does not fail with EEXIST:"
    warn "  rm -f ${rm_target} && npm install -g harness-mgr"
  fi
}

PATH_NOTICE=""

rc_has_local_bin_path() {
  local rc_file="$1"
  [ -f "$rc_file" ] && [ -r "$rc_file" ] || return 1
  if grep -Fq "$RC_BLOCK_START" "$rc_file" 2>/dev/null && grep -Fq "$RC_BLOCK_END" "$rc_file" 2>/dev/null; then
    return 0
  fi
  if grep -Fq "$LEGACY_RC_BLOCK_START" "$rc_file" 2>/dev/null && grep -Fq "$LEGACY_RC_BLOCK_END" "$rc_file" 2>/dev/null; then
    return 0
  fi
  grep -Eq '^[[:space:]]*export[[:space:]]+([^#]*[[:space:]])?PATH=[^#]*\.local/bin' "$rc_file" 2>/dev/null
}

configure_path_advice() {
  if is_in_path "$BIN_DIR"; then
    PATH_NOTICE="already on PATH"
    return 0
  fi

  local export_line='export PATH="$HOME/.local/bin:$PATH"'
  local shell_name rc_file=""
  shell_name="$(basename "${SHELL:-}")"

  case "$shell_name" in
    zsh)  rc_file="${HOME%/}/.zshrc" ;;
    bash) rc_file="${HOME%/}/.bashrc" ;;
  esac

  if [ -n "$rc_file" ]; then
    if rc_has_local_bin_path "$rc_file"; then
      PATH_NOTICE="configured in ${rc_file} (open a new shell or run: ${export_line})"
    elif ( [ -f "$rc_file" ] && [ -r "$rc_file" ] && [ -w "$rc_file" ] ) || ( [ ! -e "$rc_file" ] && [ -w "$HOME" ] ); then
      {
        printf '\n%s\n' "$RC_BLOCK_START"
        printf '%s\n' "$export_line"
        printf '%s\n' "$RC_BLOCK_END"
      } >>"$rc_file"
      PATH_NOTICE="added to ${rc_file} (for this shell run: ${export_line})"
    else
      PATH_NOTICE="not on PATH — add '${export_line}' to ~/.bashrc or ~/.zshrc"
    fi
  else
    PATH_NOTICE="not on PATH — add '${export_line}' to ~/.bashrc or ~/.zshrc"
  fi
}

NERD_FONT_DETECTED=0
NERD_FONT_HAS_JETBRAINS=0
NERD_FONT_FIRST_FAMILY=""
NERD_FONT_WT_FACE=""
NERD_FONT_WT_HAS_NERD=0
NERD_FONT_REASON="No Nerd Font detected"
NERD_FONT_STATUS_NOTE=""

format_nerd_font_family() {
  local filename="$1"
  if [ "${NODE_WSL_INTEROP:-0}" -ne 1 ] && command -v node >/dev/null 2>&1; then
    local formatted=""
    formatted="$(node -e '
      const name = process.argv[1] || "";
      const family = name
        .replace(/\.(ttf|otf|ttc)$/i, "")
        .replace(/[-_](?:Regular|Bold|Italic|Light|Medium|SemiBold|ExtraBold|ExtraLight|Thin|Black|Heavy).*$/i, "")
        .replace(/(?:Mono|Propo)$/i, "");
      process.stdout.write(family || name);
    ' -- "$filename" 2>/dev/null || true)"
    if [ -n "$formatted" ]; then
      printf '%s' "$formatted"
      return 0
    fi
  fi
  printf '%s' "$filename" | sed -E 's/\.[TtOo][Tt][FfCc]$//'
}

resolve_linux_xdg_data_dir() {
  if [ -n "${XDG_DATA_HOME:-}" ] && [[ "$XDG_DATA_HOME" == /* ]] && ! has_control_chars "$XDG_DATA_HOME"; then
    local norm_xdg=""
    if norm_xdg="$(normalize_path "$XDG_DATA_HOME")" && [ -n "$norm_xdg" ] && [ "$norm_xdg" != "/" ]; then
      printf '%s' "$norm_xdg"
      return 0
    fi
  fi
  printf '%s' "${HOME%/}/.local/share"
}

inspect_wsl_windows_terminal_font() {
  NERD_FONT_WT_FACE=""
  NERD_FONT_WT_HAS_NERD=0
  if [ "$IS_WSL_ENV" -ne 1 ] || [ "${NODE_WSL_INTEROP:-0}" -eq 1 ] || ! command -v node >/dev/null 2>&1; then
    return 0
  fi
  if ! command -v wslpath >/dev/null 2>&1 || ! command -v cmd.exe >/dev/null 2>&1; then
    return 0
  fi

  local win_localappdata=""
  win_localappdata="$((cd /mnt/c 2>/dev/null || true; cmd.exe /c 'echo %LOCALAPPDATA%') 2>/dev/null | tr -d '\r\n' || true)"
  if [ -z "$win_localappdata" ] || [ "$win_localappdata" = "%LOCALAPPDATA%" ]; then
    return 0
  fi

  local wsl_localappdata=""
  wsl_localappdata="$(wslpath -u "$win_localappdata" 2>/dev/null || true)"
  if [ -z "$wsl_localappdata" ] || [ ! -d "$wsl_localappdata" ]; then
    return 0
  fi

  local wt_out=""
  wt_out="$(node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const localDir = process.argv[1];
    const NERD_RE = /(?:nerd\s*font|\bNF[MP]?\b|Caskaydia|MesloLG[SM]?|Hack\s*NF|FiraCode\s*NF|JetBrainsMono\s*NF)/i;
    const stripJsonc = (src) => {
      const s = src.replace(/^\uFEFF/, "");
      let out = "", inStr = false, esc = false;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i], next = s[i + 1];
        if (inStr) {
          out += ch;
          if (esc) { esc = false; }
          else if (ch === "\\") { esc = true; }
          else if (ch === "\"") { inStr = false; }
        } else if (ch === "\"") {
          inStr = true; out += ch;
        } else if (ch === "/" && next === "/") {
          i += 2;
          while (i < s.length && s[i] !== "\n" && s[i] !== "\r") i++;
          if (i < s.length) out += s[i];
        } else if (ch === "/" && next === "*") {
          i += 2;
          while (i + 1 < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++;
          i++;
        } else {
          out += ch;
        }
      }
      let res = "";
      inStr = false; esc = false;
      for (let i = 0; i < out.length; i++) {
        const ch = out[i];
        if (inStr) {
          res += ch;
          if (esc) { esc = false; }
          else if (ch === "\\") { esc = true; }
          else if (ch === "\"") { inStr = false; }
        } else if (ch === "\"") {
          inStr = true; res += ch;
        } else if (ch === ",") {
          let k = i + 1;
          while (k < out.length && /\s/.test(out[k])) k++;
          if (k < out.length && (out[k] === "}" || out[k] === "]")) continue;
          res += ch;
        } else {
          res += ch;
        }
      }
      return res;
    };
    const files = [];
    try {
      const pkgRoot = path.join(localDir, "Packages");
      if (fs.existsSync(pkgRoot)) {
        for (const entry of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
          if (entry.isDirectory() && /^Microsoft\.WindowsTerminal/i.test(entry.name)) {
            const p = path.join(pkgRoot, entry.name, "LocalState", "settings.json");
            if (fs.existsSync(p)) files.push(p);
          }
        }
      }
      const unpackaged = path.join(localDir, "Microsoft", "Windows Terminal", "settings.json");
      if (fs.existsSync(unpackaged)) files.push(unpackaged);
    } catch {}
    let fallbackFace = "";
    for (const file of files) {
      try {
        const parsed = JSON.parse(stripJsonc(fs.readFileSync(file, "utf8")));
        const defaultFace = parsed?.profiles?.defaults?.font?.face || "";
        const defaultGuid = parsed?.defaultProfile || "";
        const profiles = Array.isArray(parsed?.profiles?.list)
          ? parsed.profiles.list
          : (Array.isArray(parsed?.profiles) ? parsed.profiles : []);
        const defaultProfile = defaultGuid
          ? profiles.find((p) => String(p?.guid || "").toLowerCase() === String(defaultGuid).toLowerCase())
          : null;
        const activeFace = defaultProfile?.font?.face || defaultFace || "";
        if (activeFace && NERD_RE.test(activeFace)) {
          process.stdout.write("1\t" + activeFace.replace(/[\r\n\t]/g, " "));
          process.exit(0);
        }
        if (!fallbackFace && activeFace) {
          fallbackFace = activeFace;
        }
      } catch {}
    }
    if (fallbackFace) {
      process.stdout.write("0\t" + fallbackFace.replace(/[\r\n\t]/g, " "));
    }
  ' -- "$wsl_localappdata" 2>/dev/null || true)"
  if [ -n "$wt_out" ]; then
    local flag="${wt_out%%$'\t'*}"
    local face="${wt_out#*$'\t'}"
    if [ "$flag" = "1" ]; then
      NERD_FONT_WT_HAS_NERD=1
    fi
    NERD_FONT_WT_FACE="$face"
  fi
}

detect_nerd_font() {
  NERD_FONT_DETECTED=0
  NERD_FONT_HAS_JETBRAINS=0
  NERD_FONT_FIRST_FAMILY=""
  NERD_FONT_WT_FACE=""
  NERD_FONT_WT_HAS_NERD=0
  NERD_FONT_REASON="No Nerd Font detected"

  refresh_wsl_env

  local os_name=""
  os_name="$(uname -s 2>/dev/null || printf 'Linux')"

  local search_dirs=()
  if [ "${HM_FONT_SEARCH_DIRS+set}" = "set" ]; then
    local remaining="$HM_FONT_SEARCH_DIRS"
    local seg=""
    while [ -n "$remaining" ]; do
      case "$remaining" in
        *:*)
          seg="${remaining%%:*}"
          remaining="${remaining#*:}"
          ;;
        *)
          seg="$remaining"
          remaining=""
          ;;
      esac
      if [ -n "$seg" ]; then
        search_dirs+=("$seg")
      fi
    done
  else
    case "$os_name" in
      Darwin)
        search_dirs=("${HOME%/}/Library/Fonts" "/Library/Fonts")
        ;;
      *)
        local xdg_data_dir=""
        xdg_data_dir="$(resolve_linux_xdg_data_dir)"
        local xdg_fonts_dir="${xdg_data_dir%/}/fonts"
        local home_fonts_dir="${HOME%/}/.local/share/fonts"
        search_dirs=("$xdg_fonts_dir")
        if [ "$xdg_fonts_dir" != "$home_fonts_dir" ]; then
          search_dirs+=("$home_fonts_dir")
        fi
        search_dirs+=("${HOME%/}/.fonts" "/usr/local/share/fonts" "/usr/share/fonts")
        ;;
    esac
  fi

  local first_file=""
  local dir=""
  if [ "${#search_dirs[@]}" -gt 0 ]; then
    for dir in "${search_dirs[@]}"; do
      [ -d "$dir" ] || continue
      local matched_files=""
      matched_files="$({
        find "$dir" -maxdepth 3 \( -type f -o -type l \) 2>/dev/null \
          | sed 's|^.*/||' \
          | grep -Ei '\.(ttf|otf|ttc)$' \
          | grep -Ei "$NERD_FONT_FILE_ERE" \
          | LC_ALL=C sort -u
      } || true)"
      if [ -n "$matched_files" ]; then
        if [ -z "$first_file" ]; then
          first_file="${matched_files%%$'\n'*}"
        fi
        if printf '%s\n' "$matched_files" | grep -Eiq 'JetBrainsMono'; then
          NERD_FONT_HAS_JETBRAINS=1
        fi
      fi
    done
  fi

  if [ -n "$first_file" ]; then
    NERD_FONT_FIRST_FAMILY="$(format_nerd_font_family "$first_file")"
    NERD_FONT_DETECTED=1
  fi

  if [ "${HM_FONT_SEARCH_DIRS+set}" != "set" ] && [ "$IS_WSL_ENV" -eq 1 ]; then
    inspect_wsl_windows_terminal_font
    if [ "$NERD_FONT_WT_HAS_NERD" -eq 1 ]; then
      NERD_FONT_DETECTED=1
    fi
  fi

  if [ "$NERD_FONT_WT_HAS_NERD" -eq 1 ] && [ -n "$NERD_FONT_FIRST_FAMILY" ]; then
    NERD_FONT_REASON="Windows Terminal uses \"${NERD_FONT_WT_FACE}\" (${NERD_FONT_FIRST_FAMILY} installed)"
  elif [ "$NERD_FONT_WT_HAS_NERD" -eq 1 ]; then
    NERD_FONT_REASON="Windows Terminal uses \"${NERD_FONT_WT_FACE}\""
  elif [ -n "$NERD_FONT_FIRST_FAMILY" ]; then
    if [ "$IS_WSL_ENV" -eq 1 ]; then
      NERD_FONT_REASON="${NERD_FONT_FIRST_FAMILY} installed (WSL — ensure Windows Terminal uses a Nerd Font)"
    else
      NERD_FONT_REASON="${NERD_FONT_FIRST_FAMILY} installed"
    fi
  else
    NERD_FONT_REASON="No Nerd Font detected"
  fi
}

assert_safe_font_dir_chain() {
  local base_dir="$1"
  shift
  local cur="${base_dir%/}"
  if [ -L "$cur" ]; then
    warn "Refusing to install fonts through symbolic link: ${cur}"
    return 1
  fi
  if [ -e "$cur" ] && [ ! -d "$cur" ]; then
    warn "Refusing to install fonts because '${cur}' exists and is not a directory."
    return 1
  fi
  local part=""
  for part in "$@"; do
    cur="${cur}/${part}"
    if [ -L "$cur" ]; then
      warn "Refusing to install fonts through symbolic link: ${cur}"
      return 1
    fi
    if [ -e "$cur" ] && [ ! -d "$cur" ]; then
      warn "Refusing to install fonts because '${cur}' exists and is not a directory."
      return 1
    fi
  done
  return 0
}

extract_nerd_font_zip() {
  local zip_file="$1"
  local dest_dir="$2"

  if ! command -v node >/dev/null 2>&1; then
    warn "Node.js is required to safely verify and extract font archive '${zip_file}'."
    return 1
  fi

  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const zlib = require("node:zlib");
    const crypto = require("node:crypto");

    const zipPath = process.argv[1];
    const destDir = process.argv[2];
    const MAX_ENTRIES = 2048;
    const MAX_ENTRY = 25 * 1024 * 1024;
    const MAX_TOTAL = 200 * 1024 * 1024;
    const PRIMARY_FONT_RE = /^JetBrainsMonoNerdFont-[A-Za-z0-9._ -]+\.(ttf|otf)$/i;

    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
    function crc32(data) {
      let c = 0xffffffff;
      for (let i = 0; i < data.length; i++) c = crcTable[(c ^ data[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    }

    const buf = fs.readFileSync(zipPath);
    if (buf.length < 22) throw new Error("Zip archive is truncated.");

    const minOff = Math.max(0, buf.length - 65557);
    let eocd = -1;
    for (let i = buf.length - 22; i >= minOff; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        const commentLen = buf.readUInt16LE(i + 20);
        if (i + 22 + commentLen === buf.length) {
          eocd = i;
          break;
        }
      }
    }
    if (eocd < 0) throw new Error("Invalid zip archive (missing end-of-central-directory).");

    const diskNum = buf.readUInt16LE(eocd + 4);
    const cdDisk = buf.readUInt16LE(eocd + 6);
    const cdCount = buf.readUInt16LE(eocd + 10);
    const cdSize = buf.readUInt32LE(eocd + 12);
    const cdOffset = buf.readUInt32LE(eocd + 16);
    if (diskNum !== 0 || cdDisk !== 0) throw new Error("Multi-disk zip archives are not supported.");
    if (cdCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw new Error("ZIP64 font archives are not supported.");
    }
    if (cdOffset + cdSize > eocd) throw new Error("Zip central directory is out of bounds.");
    if (cdCount > MAX_ENTRIES) {
      throw new Error("Font archive exceeds maximum entry count.");
    }

    const realDest = fs.realpathSync(destDir);
    const seen = new Set();
    const candidates = [];
    const staged = [];
    const stageRoot = fs.mkdtempSync(path.join(path.dirname(zipPath), "font-stage-"));
    const backupRoot = fs.mkdtempSync(path.join(path.dirname(zipPath), "font-backup-"));

    try {
      // Phase 1a: Validate every ZIP central directory entry and collect candidate .ttf/.otf entries.
      let pos = cdOffset;

      for (let idx = 0; idx < cdCount; idx++) {
        if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== 0x02014b50) {
          throw new Error("Corrupt zip central directory header.");
        }
        const flags = buf.readUInt16LE(pos + 8);
        const method = buf.readUInt16LE(pos + 10);
        const expectedCrc = buf.readUInt32LE(pos + 16);
        const compSize = buf.readUInt32LE(pos + 20);
        const uncompSize = buf.readUInt32LE(pos + 24);
        const nameLen = buf.readUInt16LE(pos + 28);
        const extraLen = buf.readUInt16LE(pos + 30);
        const commentLen = buf.readUInt16LE(pos + 32);
        const extAttrs = buf.readUInt32LE(pos + 38);
        const localOffset = buf.readUInt32LE(pos + 42);
        const nextPos = pos + 46 + nameLen + extraLen + commentLen;
        if (nextPos > cdOffset + cdSize) throw new Error("Truncated zip central directory entry.");

        if ((flags & 1) !== 0) throw new Error("Encrypted zip entries are not supported.");
        const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
        pos = nextPos;

        if (!rawName || /[\x00-\x1f\x7f]/.test(rawName)) {
          throw new Error("Refusing zip entry with invalid control characters.");
        }
        if (rawName.includes("\\") || rawName.includes(":") || rawName.startsWith("/") || rawName.split("/").includes("..")) {
          throw new Error("Refusing zip entry with unsafe path: " + rawName);
        }

        const unixType = (extAttrs >>> 16) & 0o170000;
        if (unixType === 0o120000) {
          throw new Error("Refusing symlink entry in font archive: " + rawName);
        }
        if (rawName.endsWith("/") || unixType === 0o040000) {
          continue;
        }

        const base = path.posix.basename(rawName);
        if (!/\.(ttf|otf)$/i.test(base)) {
          continue;
        }
        if (!/^[A-Za-z0-9._ -]+\.(ttf|otf)$/i.test(base)) {
          throw new Error("Refusing font archive entry with unsupported filename: " + base);
        }

        const key = base.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);

        candidates.push({ idx, base, method, expectedCrc, compSize, uncompSize, localOffset });
      }

      if (pos !== cdOffset + cdSize) {
        throw new Error("Zip central directory size mismatch.");
      }
      if (candidates.length === 0) {
        throw new Error("No .ttf or .otf font files were found in the downloaded archive.");
      }

      // Prefer the primary JetBrainsMono Nerd Font family (~39 MiB) when present so we do not unpack
      // all 6 bundled families (>230 MiB). Fall back to all valid font files for other archive layouts.
      const primaryCandidates = candidates.filter((c) => PRIMARY_FONT_RE.test(c.base));
      const selected = primaryCandidates.length > 0 ? primaryCandidates : candidates;

      // Phase 1b: Decompress, verify, and stage only the selected font entries before modifying destDir.
      let totalBytes = 0;

      for (const item of selected) {
        const { idx, base, method, expectedCrc, compSize, uncompSize, localOffset } = item;

        if (uncompSize <= 0 || uncompSize > MAX_ENTRY) {
          throw new Error("Font archive entry exceeds size limit: " + base);
        }
        if (totalBytes + uncompSize > MAX_TOTAL) {
          throw new Error("Font archive exceeds total uncompressed size limit.");
        }
        const remainingBudget = MAX_TOTAL - totalBytes;

        if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) {
          throw new Error("Corrupt zip local file header for: " + base);
        }
        const lfhNameLen = buf.readUInt16LE(localOffset + 26);
        const lfhExtraLen = buf.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
        if (dataStart + compSize > cdOffset) {
          throw new Error("Truncated zip entry payload for: " + base);
        }

        const comp = buf.subarray(dataStart, dataStart + compSize);
        let data;
        if (method === 0) {
          data = comp;
        } else if (method === 8) {
          data = zlib.inflateRawSync(comp, { maxOutputLength: Math.min(MAX_ENTRY, remainingBudget) });
        } else {
          throw new Error("Unsupported zip compression method " + method + " for: " + base);
        }

        if (data.length !== uncompSize) {
          throw new Error("Uncompressed size mismatch for: " + base);
        }
        totalBytes += data.length;
        if (totalBytes > MAX_TOTAL) {
          throw new Error("Font archive exceeds total uncompressed size limit.");
        }
        if (crc32(data) !== expectedCrc) {
          throw new Error("CRC32 checksum mismatch for: " + base);
        }

        const destPath = path.join(realDest, base);
        if (path.dirname(destPath) !== realDest) {
          throw new Error("Refusing font destination outside target directory: " + base);
        }
        try {
          const st = fs.lstatSync(destPath);
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error("Refusing to overwrite symlink or non-regular file: " + destPath);
          }
        } catch (err) {
          if (!err || err.code !== "ENOENT") throw err;
        }

        const stagePath = path.join(stageRoot, idx + "-" + base);
        fs.writeFileSync(stagePath, data, { mode: 0o644 });
        staged.push({ base, destPath, stagePath, backupPath: path.join(backupRoot, idx + "-" + base) });
      }

      if (staged.length === 0) {
        throw new Error("No .ttf or .otf font files were found in the downloaded archive.");
      }

      // Phase 2: Publish all validated font files into realDest with rollback on failure.
      const published = [];
      try {
        for (const item of staged) {
          let existed = false;
          try {
            const st = fs.lstatSync(item.destPath);
            if (st.isSymbolicLink() || !st.isFile()) {
              throw new Error("Refusing to overwrite symlink or non-regular file: " + item.destPath);
            }
            existed = true;
          } catch (err) {
            if (!err || err.code !== "ENOENT") throw err;
          }

          if (existed) {
            fs.copyFileSync(item.destPath, item.backupPath);
          }

          const tmpPath = path.join(realDest, ".hm-font-tmp-" + crypto.randomBytes(6).toString("hex"));
          let fd = null;
          try {
            const payload = fs.readFileSync(item.stagePath);
            fd = fs.openSync(tmpPath, "wx", 0o644);
            fs.writeFileSync(fd, payload);
            fs.closeSync(fd);
            fd = null;
            fs.renameSync(tmpPath, item.destPath);
          } catch (err) {
            if (fd !== null) { try { fs.closeSync(fd); } catch {} }
            try { fs.unlinkSync(tmpPath); } catch {}
            throw err;
          }

          published.push({ destPath: item.destPath, backupPath: existed ? item.backupPath : null });
        }
      } catch (pubErr) {
        for (let r = published.length - 1; r >= 0; r--) {
          const rec = published[r];
          try {
            if (rec.backupPath) {
              fs.copyFileSync(rec.backupPath, rec.destPath);
            } else {
              fs.unlinkSync(rec.destPath);
            }
          } catch {}
        }
        throw pubErr;
      }

      process.stdout.write(String(staged.length));
    } finally {
      try { fs.rmSync(stageRoot, { recursive: true, force: true }); } catch {}
      try { fs.rmSync(backupRoot, { recursive: true, force: true }); } catch {}
    }
  ' -- "$zip_file" "$dest_dir"
}

install_nerd_font() {
  local os_name=""
  os_name="$(uname -s 2>/dev/null || printf 'Linux')"

  if [ "$os_name" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
    info "Installing JetBrainsMono Nerd Font via Homebrew..."
    if NONINTERACTIVE=1 brew install --cask font-jetbrains-mono-nerd-font; then
      ok "Installed JetBrainsMono Nerd Font via Homebrew."
      NERD_FONT_STATUS_NOTE="installed via Homebrew (select 'JetBrainsMono Nerd Font' in your terminal preferences)"
      return 0
    fi
    warn "Homebrew cask install failed; falling back to official GitHub release archive..."
  fi

  if [ -z "$DOWNLOADER" ]; then
    if command -v curl >/dev/null 2>&1; then
      DOWNLOADER="curl"
    elif command -v wget >/dev/null 2>&1; then
      DOWNLOADER="wget"
    else
      warn "Cannot download JetBrainsMono Nerd Font: neither curl nor wget is available."
      return 1
    fi
  fi

  local font_dir=""
  if [ "$os_name" = "Darwin" ]; then
    assert_safe_font_dir_chain "$HOME" "Library" "Fonts" || return 1
    font_dir="${HOME%/}/Library/Fonts"
  else
    local xdg_data_dir=""
    xdg_data_dir="$(resolve_linux_xdg_data_dir)"
    if [ "$xdg_data_dir" = "${HOME%/}/.local/share" ]; then
      assert_safe_font_dir_chain "$HOME" ".local" "share" "fonts" "JetBrainsMonoNerdFont" || return 1
    else
      assert_safe_font_dir_chain "$xdg_data_dir" "fonts" "JetBrainsMonoNerdFont" || return 1
    fi
    font_dir="${xdg_data_dir%/}/fonts/JetBrainsMonoNerdFont"
  fi

  if ! mkdir -p "$font_dir" 2>/dev/null; then
    warn "Failed to create font directory '${font_dir}'."
    return 1
  fi

  if ! FONT_STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/harness-mgr-font.XXXXXX" 2>/dev/null)" || [ -z "$FONT_STAGING_DIR" ]; then
    FONT_STAGING_DIR=""
    warn "Failed to create temporary staging directory for Nerd Font download."
    return 1
  fi
  local zip_file="${FONT_STAGING_DIR}/JetBrainsMono.zip"

  info "Downloading JetBrainsMono Nerd Font (${NERD_FONT_ARCHIVE_URL})..."
  if ! fetch_url "$NERD_FONT_ARCHIVE_URL" "$zip_file" || [ ! -s "$zip_file" ]; then
    warn "Failed to download JetBrainsMono Nerd Font archive from ${NERD_FONT_ARCHIVE_URL}."
    rm -rf "$FONT_STAGING_DIR"
    FONT_STAGING_DIR=""
    return 1
  fi

  info "Extracting JetBrainsMono Nerd Font into ${font_dir}..."
  local extracted_count=""
  if ! extracted_count="$(extract_nerd_font_zip "$zip_file" "$font_dir")"; then
    warn "Failed to safely extract JetBrainsMono Nerd Font archive."
    rm -rf "$FONT_STAGING_DIR"
    FONT_STAGING_DIR=""
    return 1
  fi

  rm -rf "$FONT_STAGING_DIR"
  FONT_STAGING_DIR=""

  if [ "$os_name" != "Darwin" ] && command -v fc-cache >/dev/null 2>&1; then
    info "Refreshing font cache (fc-cache -f)..."
    fc-cache -f "$font_dir" >/dev/null 2>&1 || fc-cache -f >/dev/null 2>&1 || true
  fi

  if [ "$IS_WSL_ENV" -eq 1 ]; then
    ok "Installed JetBrainsMono Nerd Font (${extracted_count} font files) into ${font_dir} (WSL Linux environment)."
    warn "WSL note: Windows Terminal renders fonts installed on the Windows host, not inside WSL."
    warn "For icons in Windows Terminal, install JetBrainsMono Nerd Font on Windows (e.g. run scripts/install.ps1 -InstallFont on Windows, or download from https://github.com/ryanoasis/nerd-fonts/releases) and select 'JetBrainsMono Nerd Font' in Windows Terminal settings."
    NERD_FONT_STATUS_NOTE="installed in ${font_dir} (WSL Linux only; install on Windows host for Windows Terminal)"
  else
    ok "Installed JetBrainsMono Nerd Font (${extracted_count} font files) into ${font_dir}."
    NERD_FONT_STATUS_NOTE="installed in ${font_dir} (select 'JetBrainsMono Nerd Font' in your terminal preferences)"
  fi
  return 0
}

handle_optional_nerd_font() {
  detect_nerd_font
  if [ "$INSTALL_FONT" -eq 1 ]; then
    if [ "$NERD_FONT_HAS_JETBRAINS" -eq 1 ]; then
      ok "JetBrainsMono Nerd Font is already installed (${NERD_FONT_REASON})."
      NERD_FONT_STATUS_NOTE="already installed (${NERD_FONT_REASON})"
      return 0
    fi
    if ! install_nerd_font; then
      warn "Optional JetBrainsMono Nerd Font installation failed; Harness Manager is installed and will fall back to Unicode/ASCII icons."
      warn "You can install a Nerd Font manually from: https://github.com/ryanoasis/nerd-fonts/releases"
      NERD_FONT_STATUS_NOTE="install failed (optional; hm falls back to Unicode/ASCII)"
    fi
    return 0
  fi

  if [ "$NERD_FONT_DETECTED" -eq 1 ]; then
    NERD_FONT_STATUS_NOTE="detected (${NERD_FONT_REASON})"
    return 0
  fi

  if [ "$IS_WSL_ENV" -eq 1 ]; then
    info "WSL note: Windows Terminal renders Windows host fonts, not WSL fonts — install a Nerd Font on Windows (e.g. scripts/install.ps1 -InstallFont) or pass --install-font to install inside WSL."
    NERD_FONT_STATUS_NOTE="not detected (WSL — install a Nerd Font on Windows host for Windows Terminal, or pass --install-font)"
    return 0
  fi

  if [ "$YES_MODE" -eq 0 ] && [ -t 0 ]; then
    local reply=""
    printf '\nNo Nerd Font detected. Install JetBrainsMono Nerd Font for rich icons? [y/N] '
    IFS= read -r reply || true
    case "$reply" in
      [Yy]|[Yy][Ee][Ss])
        if ! install_nerd_font; then
          warn "Optional JetBrainsMono Nerd Font installation failed; Harness Manager is installed and will fall back to Unicode/ASCII icons."
          warn "You can install a Nerd Font manually from: https://github.com/ryanoasis/nerd-fonts/releases"
          NERD_FONT_STATUS_NOTE="install failed (optional; hm falls back to Unicode/ASCII)"
        fi
        return 0
        ;;
      *)
        NERD_FONT_STATUS_NOTE="not installed (optional; hm falls back to Unicode/ASCII — re-run with --install-font)"
        return 0
        ;;
    esac
  fi

  NERD_FONT_STATUS_NOTE="not detected (optional; hm falls back to Unicode/ASCII — re-run with --install-font)"
}

is_verified_legacy_release_dir() {
  local dir="$1"
  [ -n "$dir" ] || return 1
  [ "$dir" != "$INSTALL_DIR" ] || return 1
  if [ "$dir" -ef "$INSTALL_DIR" ] 2>/dev/null; then
    return 1
  fi
  if paths_refer_to_same_file "$dir" "$INSTALL_DIR"; then
    return 1
  fi
  [ ! -L "$dir" ] && [ -d "$dir" ] || return 1
  local parent_dir
  parent_dir="$(dirname "$dir")"
  [ ! -L "$parent_dir" ] && [ -d "$parent_dir" ] || return 1
  local dir_real="" inst_real=""
  dir_real="$(resolve_existing_canonical_path "$dir" || true)"
  inst_real="$(resolve_existing_canonical_path "$INSTALL_DIR" || true)"
  if [ -z "$dir_real" ] || [ -z "$inst_real" ]; then
    return 1
  fi
  if paths_overlap "$dir_real" "$inst_real"; then
    return 1
  fi
  # Detect Linux bind mounts in both directions by walking ancestors via -ef.
  if is_same_or_ancestor_existing "$dir" "$INSTALL_DIR"; then
    return 1
  fi
  if is_same_or_ancestor_existing "$INSTALL_DIR" "$dir"; then
    return 1
  fi
  [ ! -e "${dir}/.git" ] && [ ! -L "${dir}/.git" ] || return 1
  if has_bin_dir_conflict "$dir"; then
    return 1
  fi
  is_managed_release_dir "$dir"
}

acquire_legacy_install_lock() {
  if [ "${USING_DEFAULT_DIR:-0}" -ne 1 ] || [ -z "${LEGACY_INSTALL_DIR:-}" ]; then
    return 0
  fi
  if ! is_verified_legacy_release_dir "$LEGACY_INSTALL_DIR"; then
    return 0
  fi
  local legacy_lock="${LEGACY_INSTALL_DIR}.lock"
  if ! mkdir "$legacy_lock" 2>/dev/null; then
    err "Another legacy installation appears to be in progress (lock exists: ${legacy_lock})."
    err "Wait for it to finish, or remove '${legacy_lock}' if a previous run crashed."
    exit 1
  fi
  LEGACY_LOCK_DIR="$legacy_lock"
}

legacy_tree_has_mount_point() {
  local dir="$1"
  local dir_real=""
  dir_real="$(resolve_existing_canonical_path "$dir" || true)"
  if [ -z "$dir_real" ]; then
    return 0
  fi
  if [ "${NODE_OK:-0}" -ne 1 ]; then
    return 0
  fi
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const cp = require("node:child_process");

    const rawDir = process.argv[1];
    const realDir = process.argv[2];
    const norm = (p) => (p.length > 1 ? p.replace(/\/+$/, "") : p);
    const prefixes = [...new Set([norm(rawDir), norm(realDir)].filter(Boolean))];
    const isUnder = (mp) => {
      const m = norm(mp);
      return prefixes.some((pref) => m === pref || m.startsWith(pref + "/"));
    };
    const unescapeOctal = (s) =>
      s.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));

    try {
      // 1. Linux mountinfo / mounts catches both bind mounts (same st_dev) and cross-device mounts.
      if (fs.existsSync("/proc/self/mountinfo")) {
        const text = fs.readFileSync("/proc/self/mountinfo", "utf8");
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          const parts = line.split(" ");
          if (parts.length >= 5) {
            const mp = unescapeOctal(parts[4]);
            if (isUnder(mp)) process.exit(0);
          }
        }
      } else if (fs.existsSync("/proc/mounts")) {
        const text = fs.readFileSync("/proc/mounts", "utf8");
        for (const line of text.split("\n")) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 2) {
            const mp = unescapeOctal(parts[1]);
            if (isUnder(mp)) process.exit(0);
          }
        }
      } else if (process.platform === "darwin") {
        // macOS: parse `mount` output for any mount target inside the legacy tree.
        const out = cp.execFileSync("/sbin/mount", [], { encoding: "utf8", timeout: 5000 });
        for (const line of out.split("\n")) {
          const m = line.match(/ on (.+) \([^)]*\)$/);
          if (m && isUnder(m[1])) process.exit(0);
        }
      }

      // 2. Walk the legacy tree without following symlinks and verify uniform st_dev (catches any nested mount).
      const rootStat = fs.lstatSync(rawDir);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) process.exit(0);
      const rootDev = rootStat.dev;
      const stack = [rawDir];
      let visited = 0;
      while (stack.length > 0) {
        const cur = stack.pop();
        const entries = fs.readdirSync(cur);
        for (const name of entries) {
          visited += 1;
          if (visited > 50000) process.exit(0); // fail closed on huge unexpected trees
          const child = path.join(cur, name);
          const st = fs.lstatSync(child);
          if (st.dev !== rootDev) process.exit(0);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            stack.push(child);
          }
        }
      }
      process.exit(1); // clean: no mount points found
    } catch {
      process.exit(0); // fail closed if mount verification fails
    }
  ' "$dir" "$dir_real" 2>/dev/null
}

cleanup_verified_legacy_install() {
  if [ "${USING_DEFAULT_DIR:-0}" -ne 1 ] || [ -z "${LEGACY_INSTALL_DIR:-}" ]; then
    return 0
  fi
  # Never delete LEGACY_INSTALL_DIR unless this process actually acquired and owns LEGACY_LOCK_DIR.
  if [ -z "${LEGACY_LOCK_DIR:-}" ] || [ ! -d "$LEGACY_LOCK_DIR" ]; then
    return 0
  fi
  if ! is_verified_legacy_release_dir "$LEGACY_INSTALL_DIR"; then
    return 0
  fi
  if legacy_tree_has_mount_point "$LEGACY_INSTALL_DIR"; then
    warn "Skipping automatic cleanup of legacy directory '${LEGACY_INSTALL_DIR}' because a mount point was detected (or could not be ruled out); remove it manually if desired."
    rmdir "$LEGACY_LOCK_DIR" 2>/dev/null || rm -rf "$LEGACY_LOCK_DIR" 2>/dev/null || true
    LEGACY_LOCK_DIR=""
    return 0
  fi
  info "Migrated from legacy installer-managed directory '${LEGACY_INSTALL_DIR}' -> '${INSTALL_DIR}'; cleaning up legacy app directory..."
  if rm -rf -- "$LEGACY_INSTALL_DIR" 2>/dev/null; then
    if [ -n "${LEGACY_LOCK_DIR:-}" ] && [ -d "$LEGACY_LOCK_DIR" ]; then
      rmdir "$LEGACY_LOCK_DIR" 2>/dev/null || rm -rf "$LEGACY_LOCK_DIR" 2>/dev/null || true
      LEGACY_LOCK_DIR=""
    fi
    local legacy_parent
    legacy_parent="$(dirname "$LEGACY_INSTALL_DIR")"
    if [ ! -L "$legacy_parent" ] && [ -d "$legacy_parent" ]; then
      rmdir -- "$legacy_parent" 2>/dev/null || true
    fi
  else
    warn "Warning: Could not remove legacy directory '${LEGACY_INSTALL_DIR}'; you can remove it manually."
  fi
}

MAN_PAGE_NOTICE=""

is_owned_hm_man_page() {
  local target="$1"
  local expected_src="$2"
  if [ -L "$target" ]; then
    local link_target=""
    link_target="$(readlink "$target" 2>/dev/null || true)"
    [ -n "$link_target" ] || return 1
    if [ "$link_target" = "$expected_src" ]; then
      return 0
    fi
    if [ -n "${LEGACY_INSTALL_DIR:-}" ] && [ "$link_target" = "${LEGACY_INSTALL_DIR}/man/hm.1" ]; then
      return 0
    fi
    # Anchor relative symlink targets to the containing directory before canonicalizing.
    local resolved_target="$link_target"
    if [[ "$resolved_target" != /* ]]; then
      local target_dir=""
      target_dir="$(dirname "$target")"
      resolved_target="${target_dir%/}/${resolved_target}"
    fi
    local norm_link="" norm_src=""
    norm_link="$(resolve_existing_canonical_path "$resolved_target" 2>/dev/null || true)"
    norm_src="$(resolve_existing_canonical_path "$expected_src" 2>/dev/null || true)"
    if [ -n "$norm_link" ] && [ -n "$norm_src" ] && [ "$norm_link" = "$norm_src" ]; then
      return 0
    fi
    return 1
  fi
  if [ ! -f "$target" ] || [ ! -r "$target" ]; then
    return 1
  fi
  local head_text=""
  head_text="$(head -n 5 -- "$target" 2>/dev/null || true)"
  case "$head_text" in
    *'.TH HM 1 "harness-mgr '*|*'.\" Generated deterministically by scripts/generate-man.mjs'*)
      return 0
      ;;
  esac
  return 1
}

install_man_page() {
  MAN_PAGE_NOTICE=""
  local src_man_dir="${INSTALL_DIR}/man"
  local src_man="${src_man_dir}/hm.1"

  # Skip quietly when bundled man page is absent; refuse symlinks to prevent symlink-escape reads.
  if [ ! -e "$src_man" ] && [ ! -L "$src_man" ]; then
    return 0
  fi
  if [ -L "$INSTALL_DIR" ] || [ -L "$src_man_dir" ] || [ ! -d "$src_man_dir" ]; then
    warn "Skipping man page install: '${src_man_dir}' is not a regular directory."
    return 0
  fi
  if [ -L "$src_man" ] || [ ! -f "$src_man" ] || [ ! -r "$src_man" ]; then
    warn "Skipping man page install: '${src_man}' is not a readable regular file."
    return 0
  fi

  local inst_real="" src_dir_real=""
  inst_real="$(resolve_existing_canonical_path "$INSTALL_DIR" 2>/dev/null || true)"
  src_dir_real="$(resolve_existing_canonical_path "$src_man_dir" 2>/dev/null || true)"
  if [ -z "$inst_real" ] || [ -z "$src_dir_real" ] || [[ "$src_dir_real" != "${inst_real%/}/"* ]]; then
    warn "Skipping man page install: source path escaped install directory."
    return 0
  fi

  local xdg_data_dir=""
  xdg_data_dir="$(resolve_linux_xdg_data_dir)"
  local man_root="${xdg_data_dir%/}/man"
  local man1_dir="${man_root}/man1"
  local dst_man="${man1_dir}/hm.1"

  local check_dir=""
  for check_dir in "$xdg_data_dir" "$man_root" "$man1_dir"; do
    if [ -L "$check_dir" ]; then
      warn "Skipping man page install: refusing symbolic link directory '${check_dir}'."
      return 0
    fi
    if [ -e "$check_dir" ] && [ ! -d "$check_dir" ]; then
      warn "Skipping man page install: '${check_dir}' exists and is not a directory."
      return 0
    fi
  done

  # Preserve any pre-existing man page not managed by harness-mgr.
  local dst_existed=0
  if [ -L "$dst_man" ] || [ -e "$dst_man" ]; then
    dst_existed=1
    if ! is_owned_hm_man_page "$dst_man" "$src_man"; then
      warn "Skipping man page install: '${dst_man}' exists and is not managed by harness-mgr (leaving existing file intact)."
      return 0
    fi
  fi

  if ! mkdir -p "$man1_dir" 2>/dev/null; then
    warn "Skipping man page install: could not create '${man1_dir}' (non-fatal)."
    return 0
  fi

  # For --git installs, prefer an installer-owned symlink so `hm update` (git pull) keeps `man hm` current.
  if [ "${USE_GIT:-0}" -eq 1 ]; then
    if [ "$dst_existed" -eq 0 ]; then
      # Atomic exact-path create-if-absent symlink (fails with EEXIST even if dst_man became a directory).
      if [ "${NODE_WSL_INTEROP:-0}" -ne 1 ] && command -v node >/dev/null 2>&1; then
        if node -e '
          const fs = require("node:fs");
          fs.symlinkSync(process.argv[1], process.argv[2]);
        ' -- "$src_man" "$dst_man" 2>/dev/null && [ -L "$dst_man" ]; then
          MAN_PAGE_NOTICE="${dst_man} -> ${src_man}"
          return 0
        fi
      elif [ ! -d "$dst_man" ] && ln -s -- "$src_man" "$dst_man" 2>/dev/null && [ -L "$dst_man" ]; then
        MAN_PAGE_NOTICE="${dst_man} -> ${src_man}"
        return 0
      fi
      if [ -L "$dst_man" ] || [ -e "$dst_man" ]; then
        warn "Skipping man page install: destination '${dst_man}' appeared concurrently (leaving intact)."
        return 0
      fi
    elif command -v mktemp >/dev/null 2>&1; then
      local link_stage=""
      link_stage="$(mktemp -d "${man1_dir}/.hm.1.link.XXXXXX" 2>/dev/null || true)"
      if [ -n "$link_stage" ]; then
        TMP_MAN="$link_stage"
        local staged_link="${link_stage}/hm.1"
        if ln -s -- "$src_man" "$staged_link" 2>/dev/null && [ -L "$staged_link" ]; then
          if [ -L "$dst_man" ] || [ -e "$dst_man" ]; then
            if ! is_owned_hm_man_page "$dst_man" "$src_man"; then
              rm -rf -- "$link_stage" 2>/dev/null || true
              TMP_MAN=""
              warn "Skipping man page install: destination '${dst_man}' changed unexpectedly."
              return 0
            fi
          fi
          if rename_exact "$staged_link" "$dst_man" 2>/dev/null; then
            rmdir -- "$link_stage" 2>/dev/null || rm -rf -- "$link_stage" 2>/dev/null || true
            TMP_MAN=""
            MAN_PAGE_NOTICE="${dst_man} -> ${src_man}"
            return 0
          fi
        fi
        rm -rf -- "$link_stage" 2>/dev/null || true
        TMP_MAN=""
      fi
    fi
  fi

  # First-time copy publication: atomic create-if-absent (no-clobber) so a concurrent foreign file or dir is never overwritten.
  if [ "$dst_existed" -eq 0 ]; then
    local tmp_man=""
    if command -v mktemp >/dev/null 2>&1; then
      tmp_man="$(mktemp "${man1_dir}/.hm.1.tmp.XXXXXX" 2>/dev/null || true)"
    fi
    if [ -n "$tmp_man" ]; then
      TMP_MAN="$tmp_man"
      if ! cat -- "$src_man" >"$tmp_man" 2>/dev/null || ! chmod 0644 "$tmp_man" 2>/dev/null; then
        rm -f -- "$tmp_man" 2>/dev/null || true
        TMP_MAN=""
        warn "Skipping man page install: could not write '${dst_man}' (non-fatal)."
        return 0
      fi
      local linked_ok=0
      if [ "${NODE_WSL_INTEROP:-0}" -ne 1 ] && command -v node >/dev/null 2>&1; then
        local node_tmp="$tmp_man" node_dst_link="$dst_man"
        case "$(uname -s 2>/dev/null || true)" in
          CYGWIN*|MINGW*|MSYS*)
            if command -v cygpath >/dev/null 2>&1; then
              node_tmp="$(cygpath -w "$tmp_man")"
              node_dst_link="$(cygpath -w "$dst_man")"
            fi
            ;;
        esac
        if node -e 'require("node:fs").linkSync(process.argv[1], process.argv[2]);' -- "$node_tmp" "$node_dst_link" 2>/dev/null; then
          linked_ok=1
        fi
      elif [ ! -d "$dst_man" ] && ln -- "$tmp_man" "$dst_man" 2>/dev/null; then
        linked_ok=1
      fi
      rm -f -- "$tmp_man" 2>/dev/null || true
      TMP_MAN=""
      if [ "$linked_ok" -eq 1 ]; then
        MAN_PAGE_NOTICE="$dst_man"
        return 0
      fi
      if [ -L "$dst_man" ] || [ -e "$dst_man" ]; then
        warn "Skipping man page install: destination '${dst_man}' appeared concurrently (leaving intact)."
        return 0
      fi
    fi
    # Filesystem fallback (e.g. FAT/exFAT without hard links): O_CREAT|O_EXCL via node wx flag with cleanup on partial write.
    if [ "${NODE_WSL_INTEROP:-0}" -ne 1 ] && command -v node >/dev/null 2>&1; then
      local node_src="$src_man" node_dst="$dst_man"
      case "$(uname -s 2>/dev/null || true)" in
        CYGWIN*|MINGW*|MSYS*)
          if command -v cygpath >/dev/null 2>&1; then
            node_src="$(cygpath -w "$src_man")"
            node_dst="$(cygpath -w "$dst_man")"
          fi
          ;;
      esac
      if node -e '
        const fs = require("node:fs");
        const data = fs.readFileSync(process.argv[1]);
        const dst = process.argv[2];
        const fd = fs.openSync(dst, "wx", 0o644);
        let ok = false;
        let createdStat = null;
        try {
          createdStat = fs.fstatSync(fd);
          fs.writeFileSync(fd, data);
          fs.fchmodSync(fd, 0o644);
          ok = true;
        } finally {
          fs.closeSync(fd);
          if (!ok && createdStat) {
            try {
              const cur = fs.lstatSync(dst);
              if (cur.dev === createdStat.dev && cur.ino === createdStat.ino) fs.unlinkSync(dst);
            } catch {}
          }
        }
      ' -- "$node_src" "$node_dst" 2>/dev/null; then
        MAN_PAGE_NOTICE="$dst_man"
        return 0
      fi
    fi
    warn "Skipping man page install: could not safely create '${dst_man}' without clobbering (non-fatal)."
    return 0
  fi

  local tmp_man=""
  if command -v mktemp >/dev/null 2>&1; then
    tmp_man="$(mktemp "${man1_dir}/.hm.1.tmp.XXXXXX" 2>/dev/null || true)"
  fi
  if [ -z "$tmp_man" ]; then
    warn "Skipping man page install: '${man1_dir}' is not writable (non-fatal)."
    return 0
  fi
  TMP_MAN="$tmp_man"

  if ! cat -- "$src_man" >"$tmp_man" 2>/dev/null || ! chmod 0644 "$tmp_man" 2>/dev/null; then
    rm -f -- "$tmp_man" 2>/dev/null || true
    TMP_MAN=""
    warn "Skipping man page install: could not write '${dst_man}' (non-fatal)."
    return 0
  fi

  if [ -L "$dst_man" ] || [ -e "$dst_man" ]; then
    if ! is_owned_hm_man_page "$dst_man" "$src_man"; then
      rm -f -- "$tmp_man" 2>/dev/null || true
      TMP_MAN=""
      warn "Skipping man page install: destination '${dst_man}' changed unexpectedly."
      return 0
    fi
  fi

  if ! rename_exact "$tmp_man" "$dst_man" 2>/dev/null; then
    rm -f -- "$tmp_man" 2>/dev/null || true
    TMP_MAN=""
    warn "Skipping man page install: could not install '${dst_man}' (non-fatal)."
    return 0
  fi
  TMP_MAN=""
  MAN_PAGE_NOTICE="$dst_man"
  return 0
}

main() {
  if [ "$CHECK_ONLY" -eq 1 ]; then
    run_check_only
  fi

  if has_bin_dir_conflict "$INSTALL_DIR"; then
    err "Install path '${INSTALL_DIR}' conflicts with wrapper bin directory '${BIN_DIR}'."
    err "Refusing to use a target equal to, ancestral to, or inside '${BIN_DIR}'. Pass --dir <path> to choose another directory."
    exit 1
  fi
  assert_safe_wrapper_path

  if [ "$USE_GIT" -eq 0 ] && [ -z "$REQUESTED_VERSION" ]; then
    resolve_latest_archive
    set_release_node_minimum "$REQUESTED_VERSION"
  fi
  check_prerequisites
  if ! prerequisites_satisfied; then
    install_prerequisites
  elif [ "$USE_GIT" -eq 1 ]; then
    ok "Prerequisites OK: ${GIT_VERSION}, node ${NODE_VERSION}."
  else
    ok "Prerequisites OK: node ${NODE_VERSION}, tar, ${DOWNLOADER}."
  fi

  if [ "$USE_GIT" -eq 1 ]; then
    sync_repo
  else
    install_from_release
  fi

  acquire_legacy_install_lock
  write_wrapper
  configure_path_advice
  install_man_page || true

  local installed_ver
  if ! installed_ver="$("$WRAPPER_PATH" --version)"; then
    err "Verification failed: '${WRAPPER_PATH} --version' exited with an error."
    exit 1
  fi

  cleanup_verified_legacy_install

  handle_optional_nerd_font

  printf '\n%s%sHarness Manager installed successfully!%s\n' "$C_BOLD" "$C_GREEN" "$C_RESET"
  printf '  Version:     %s\n' "$installed_ver"
  printf '  Mode:        %s\n' "$([ "$USE_GIT" -eq 1 ] && printf 'git' || printf 'release archive')"
  printf '  Install dir: %s\n' "$INSTALL_DIR"
  printf '  Executable:  %s\n' "$WRAPPER_PATH"
  if [ -n "$MAN_PAGE_NOTICE" ]; then
    printf '  Man page:    %s\n' "$MAN_PAGE_NOTICE"
  fi
  printf '  PATH:        %s\n' "$PATH_NOTICE"
  printf '  Nerd Font:   %s\n' "$NERD_FONT_STATUS_NOTE"
  print_shadowing_hm_warnings
  print_npm_prefix_collision_warning
  if ! is_in_path "$BIN_DIR"; then
    printf '\n  To use hm immediately in this shell:\n'
    printf '    export PATH="$HOME/.local/bin:$PATH"\n'
  fi
  printf '\n  Run `hm` to launch the TUI, or `hm status` / `hm doctor` for CLI checks.\n'
}

main
