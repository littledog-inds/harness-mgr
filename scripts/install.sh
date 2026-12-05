#!/usr/bin/env bash
set -euo pipefail

# Harness Manager (hm) installer for Linux, macOS, and WSL.
# Default mode installs from GitHub Release archives (no git required).
# Pass --git to install/update via git clone / git pull --ff-only.

readonly REPO_SLUG="ookla-ariel-ride/harness-manager"
readonly REPO_URL="https://github.com/${REPO_SLUG}.git"
readonly LATEST_RELEASE_API="https://api.github.com/repos/${REPO_SLUG}/releases/latest"
readonly ARCHIVE_BASE_URL="https://github.com/${REPO_SLUG}/archive/refs/tags"
readonly MIN_NODE_MAJOR=20
readonly VERSION_TAG_REGEX='^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
readonly RELEASE_MARKER_FILE=".hm-installer-release.json"
readonly WRAPPER_MARKER="# harness-manager-wrapper"
readonly RC_BLOCK_START="# >>> harness-manager >>>"
readonly RC_BLOCK_END="# <<< harness-manager <<<"

CHECK_ONLY=0
YES_MODE=0
USE_GIT=0
REQUESTED_VERSION=""
CUSTOM_DIR=""

TMP_WRAPPER=""
STAGING_DIR=""
NEXT_DIR=""
LOCK_DIR=""

cleanup() {
  if [ -n "${TMP_WRAPPER:-}" ] && [ -e "$TMP_WRAPPER" ]; then
    rm -f "$TMP_WRAPPER"
  fi
  if [ -n "${STAGING_DIR:-}" ] && [ -d "$STAGING_DIR" ]; then
    rm -rf "$STAGING_DIR"
  fi
  if [ -n "${NEXT_DIR:-}" ] && [ -d "$NEXT_DIR" ]; then
    rm -rf "$NEXT_DIR"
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
By default, downloads the latest GitHub Release archive (requires node >= ${MIN_NODE_MAJOR},
tar, and curl or wget — no git required).

Options:
  --version <tag>   Install a specific release tag (e.g. v2.3.0; release mode only).
  --git             Install/update using git clone / git pull --ff-only instead of a release archive.
  --check-only      Verify prerequisites and current install state without modifying anything.
                    Exits 0 if prerequisites are satisfied and the target has no conflicts.
  --yes, -y         Non-interactive mode for coding agents and CI.
  --dir <path>      Custom install directory
                    (default: \${XDG_DATA_HOME:-\$HOME/.local/share}/harness-manager/app).
  --help, -h        Show this help message and exit.

Examples:
  ./scripts/install.sh
  ./scripts/install.sh --version v2.3.0
  ./scripts/install.sh --git --yes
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

if [ -z "${HOME:-}" ]; then
  err "HOME environment variable is not set."
  exit 1
fi

if [ -n "$CUSTOM_DIR" ]; then
  case "$CUSTOM_DIR" in
    "~")   INSTALL_DIR="$HOME" ;;
    "~/"*) INSTALL_DIR="${HOME%/}/${CUSTOM_DIR#"~/"}" ;;
    /*)    INSTALL_DIR="$CUSTOM_DIR" ;;
    *)     INSTALL_DIR="${PWD%/}/${CUSTOM_DIR#./}" ;;
  esac
else
  INSTALL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/harness-manager/app"
fi

while [ "$INSTALL_DIR" != "/" ] && [[ "$INSTALL_DIR" == */ ]]; do
  INSTALL_DIR="${INSTALL_DIR%/}"
done

if [ -z "$INSTALL_DIR" ] || [ "$INSTALL_DIR" = "/" ]; then
  err "Refusing to use '${INSTALL_DIR:-<empty>}' as the install directory."
  exit 2
fi

BIN_DIR="${HOME%/}/.local/bin"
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

canonicalize_dir() {
  (cd -P -- "$1" 2>/dev/null && pwd -P)
}

is_canonical_origin_url() {
  local url="$1"
  case "$url" in
    "https://github.com/${REPO_SLUG}"|\
    "https://github.com/${REPO_SLUG}.git"|\
    "git@github.com:${REPO_SLUG}"|\
    "git@github.com:${REPO_SLUG}.git"|\
    "ssh://git@github.com/${REPO_SLUG}"|\
    "ssh://git@github.com/${REPO_SLUG}.git")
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

GIT_OK=0
GIT_VERSION=""
NODE_OK=0
NODE_VERSION=""
NODE_MAJOR=0
TAR_OK=0
DOWNLOADER=""

check_prerequisites() {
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
  NODE_MAJOR=0
  if command -v node >/dev/null 2>&1; then
    local raw_ver clean_ver major_part
    raw_ver="$(node -v 2>/dev/null || true)"
    clean_ver="${raw_ver#v}"
    major_part="${clean_ver%%.*}"
    NODE_VERSION="$raw_ver"
    if [[ "$major_part" =~ ^[0-9]+$ ]]; then
      NODE_MAJOR="$major_part"
      if (( NODE_MAJOR >= MIN_NODE_MAJOR )); then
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
        process.exit(pkg && pkg.name === "harness-manager" ? 0 : 1);
      } catch {
        process.exit(1);
      }
    ' "${dir}/package.json" 2>/dev/null
    return $?
  fi
  grep -Eq '"name"[[:space:]]*:[[:space:]]*"harness-manager"' "${dir}/package.json" 2>/dev/null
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
        process.exit(data && data.managedBy === "harness-manager-installer" ? 0 : 1);
      } catch {
        process.exit(1);
      }
    ' "$marker" 2>/dev/null
    return $?
  fi
  grep -Eq '"managedBy"[[:space:]]*:[[:space:]]*"harness-manager-installer"' "$marker" 2>/dev/null
}

is_managed_release_dir() {
  local dir="$1"
  is_harness_manager_package "$dir" && has_release_ownership_marker "$dir"
}

write_release_ownership_marker() {
  local dir="$1"
  local tag="$2"
  local marker="${dir}/${RELEASE_MARKER_FILE}"
  if ! node -e '
    const fs = require("node:fs");
    const payload = {
      managedBy: "harness-manager-installer",
      mode: "release",
      version: process.argv[2],
    };
    fs.writeFileSync(process.argv[1], JSON.stringify(payload) + "\n", "utf8");
  ' "$marker" "$tag"; then
    err "Failed to write release ownership marker '${marker}'."
    exit 1
  fi
}

is_safe_release_target() {
  local dir="$1"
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
  if grep -Fq "$WRAPPER_MARKER" "$path" 2>/dev/null; then
    return 0
  fi
  if grep -Fq 'bin/hm.js' "$path" 2>/dev/null && grep -Fq 'harness-manager' "$path" 2>/dev/null; then
    return 0
  fi
  return 1
}

assert_safe_wrapper_path() {
  if [ -e "$BIN_DIR" ] && [ ! -d "$BIN_DIR" ]; then
    err "Cannot create wrapper directory '${BIN_DIR}': path exists and is not a directory."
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
    cat >&2 <<EOF
  Install Node.js >= ${MIN_NODE_MAJOR} (no root required with fnm or nvm):
    fnm: curl -fsSL https://fnm.vercel.app/install | bash && fnm install 22 && fnm use 22
    nvm: curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash && nvm install 22 && nvm use 22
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

resolve_sudo() {
  SUDO_CMD=""
  if [ "$(id -u)" -eq 0 ]; then
    return 0
  fi
  if ! command -v sudo >/dev/null 2>&1; then
    warn "Not running as root and 'sudo' is not available."
    return 1
  fi
  if [ "$YES_MODE" -eq 1 ] || [ ! -t 0 ]; then
    if sudo -n true 2>/dev/null; then
      SUDO_CMD="sudo"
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
    "$SUDO_CMD" "$@"
  else
    "$@"
  fi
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
    missing_desc="${missing_desc:+${missing_desc}, }node >= ${MIN_NODE_MAJOR}"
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
      elif ! run_privileged env DEBIAN_FRONTEND=noninteractive apt-get install -y "${apt_pkgs[@]}"; then
        install_failed=1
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

    if [ "$still_node" -eq 1 ] && [ -n "$NODE_VERSION" ]; then
      err "Node.js ${NODE_VERSION} is installed, but Harness Manager requires Node.js >= ${MIN_NODE_MAJOR}."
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
  else
    printf '  mode:        release archive (default; no git required)\n'
  fi

  if [ "$NODE_OK" -eq 1 ]; then
    printf '  node:        %sOK%s (%s >= %s)\n' "$C_GREEN" "$C_RESET" "$NODE_VERSION" "$MIN_NODE_MAJOR"
  elif [ -n "$NODE_VERSION" ]; then
    printf '  node:        %sOUTDATED%s (%s, requires >= %s)\n' "$C_RED" "$C_RESET" "$NODE_VERSION" "$MIN_NODE_MAJOR"
  else
    printf '  node:        %sMISSING%s (requires >= %s)\n' "$C_RED" "$C_RESET" "$MIN_NODE_MAJOR"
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
  if [ "$USE_GIT" -eq 1 ]; then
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
          if status_out="$(run_git -C "$INSTALL_DIR" status --porcelain 2>/dev/null)"; then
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
        printf '  install dir: %sCONFLICT%s (%s is non-empty and not an installer-managed harness-manager release)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR"
        target_conflict=1
      fi
    elif [ -e "$INSTALL_DIR" ]; then
      printf '  install dir: %sCONFLICT%s (%s exists and is not a directory)\n' "$C_RED" "$C_RESET" "$INSTALL_DIR"
      target_conflict=1
    else
      printf '  install dir: %snot installed%s (%s)\n' "$C_DIM" "$C_RESET" "$INSTALL_DIR"
    fi
  fi

  if [ -e "$BIN_DIR" ] && [ ! -d "$BIN_DIR" ]; then
    printf '  wrapper:     %sCONFLICT%s (%s exists and is not a directory)\n' "$C_RED" "$C_RESET" "$BIN_DIR"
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

  if is_in_path "$BIN_DIR"; then
    printf '  PATH:        %sOK%s (%s is on PATH)\n' "$C_GREEN" "$C_RESET" "$BIN_DIR"
  else
    printf '  PATH:        %sMISSING%s (%s is not on PATH)\n' "$C_YELLOW" "$C_RESET" "$BIN_DIR"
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

  if [ "$DOWNLOADER" = "curl" ]; then
    curl -fsSL --proto '=https' --tlsv1.2 \
      -H 'Accept: application/vnd.github+json' \
      -H 'User-Agent: harness-manager-installer' \
      -o "$dest" "$url"
  elif [ "$DOWNLOADER" = "wget" ]; then
    wget -q --https-only --secure-protocol=TLSv1_2 \
      --header='Accept: application/vnd.github+json' \
      --header='User-Agent: harness-manager-installer' \
      -O "$dest" "$url"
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

install_from_release() {
  # Fail fast before downloading if $INSTALL_DIR is clearly unsafe to overwrite.
  assert_safe_release_target "$INSTALL_DIR"

  STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/harness-manager-install.XXXXXX")"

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
  NEXT_DIR="$(mktemp -d "${parent_dir}/.harness-manager-next.XXXXXX")"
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
      if ! mv "$NEXT_DIR" "$INSTALL_DIR"; then
        err "Failed to move staged release into '${INSTALL_DIR}'."
        exit 1
      fi
      NEXT_DIR=""
    else
      local backup_parent backup_dir
      backup_parent="$(mktemp -d "${parent_dir}/.harness-manager-backup.XXXXXX")"
      backup_dir="${backup_parent}/prev"
      if ! mv "$INSTALL_DIR" "$backup_dir"; then
        rmdir "$backup_parent" 2>/dev/null || true
        err "Failed to back up existing install at '${INSTALL_DIR}'."
        exit 1
      fi
      if mv "$NEXT_DIR" "$INSTALL_DIR"; then
        NEXT_DIR=""
        rm -rf "$backup_parent"
      else
        if mv "$backup_dir" "$INSTALL_DIR"; then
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
    if ! mv "$NEXT_DIR" "$INSTALL_DIR"; then
      err "Failed to move staged release into '${INSTALL_DIR}'."
      exit 1
    fi
    NEXT_DIR=""
  fi
}

sync_repo() {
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

write_wrapper() {
  assert_safe_wrapper_path
  mkdir -p "$BIN_DIR"

  local entry_quoted
  entry_quoted="$(shell_single_quote "${INSTALL_DIR}/bin/hm.js")"

  if command -v mktemp >/dev/null 2>&1; then
    TMP_WRAPPER="$(mktemp "${BIN_DIR}/.hm.tmp.XXXXXX")"
  else
    TMP_WRAPPER="${BIN_DIR}/.hm.tmp.$$"
  fi

  cat >"$TMP_WRAPPER" <<EOF
#!/usr/bin/env sh
${WRAPPER_MARKER}
set -eu
exec node ${entry_quoted} "\$@"
EOF

  chmod 0755 "$TMP_WRAPPER"
  assert_safe_wrapper_path
  mv -f "$TMP_WRAPPER" "$WRAPPER_PATH"
  TMP_WRAPPER=""
}

PATH_NOTICE=""

rc_has_local_bin_path() {
  local rc_file="$1"
  [ -f "$rc_file" ] && [ -r "$rc_file" ] || return 1
  if grep -Fq "$RC_BLOCK_START" "$rc_file" 2>/dev/null && grep -Fq "$RC_BLOCK_END" "$rc_file" 2>/dev/null; then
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

main() {
  if [ "$CHECK_ONLY" -eq 1 ]; then
    run_check_only
  fi

  assert_safe_wrapper_path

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

  write_wrapper
  configure_path_advice

  local installed_ver
  if ! installed_ver="$("$WRAPPER_PATH" --version)"; then
    err "Verification failed: '${WRAPPER_PATH} --version' exited with an error."
    exit 1
  fi

  printf '\n%s%sHarness Manager installed successfully!%s\n' "$C_BOLD" "$C_GREEN" "$C_RESET"
  printf '  Version:     %s\n' "$installed_ver"
  printf '  Mode:        %s\n' "$([ "$USE_GIT" -eq 1 ] && printf 'git' || printf 'release archive')"
  printf '  Install dir: %s\n' "$INSTALL_DIR"
  printf '  Executable:  %s\n' "$WRAPPER_PATH"
  printf '  PATH:        %s\n' "$PATH_NOTICE"
  if ! is_in_path "$BIN_DIR"; then
    printf '\n  To use hm immediately in this shell:\n'
    printf '    export PATH="$HOME/.local/bin:$PATH"\n'
  fi
  printf '\n  Run `hm` to launch the TUI, or `hm status` / `hm doctor` for CLI checks.\n'
}

main
