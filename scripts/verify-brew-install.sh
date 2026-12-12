#!/usr/bin/env bash
# Real Homebrew install check for harness-mgr (#764), used by
# .github/workflows/verify-distribution.yml and release.yml.
#
# Usage: scripts/verify-brew-install.sh <tap/name/formula> [expected-version]
#
# Installs the formula, runs `brew test`, checks `hm --version` and
# `hm doctor --json` in a throwaway HOME through the public $(brew --prefix)/bin/hm
# link, then runs `brew uninstall` and checks that the link (even a dangling one)
# and the keg are gone. When expected-version is omitted, the formula's
# stable version from `brew info --json=v2` is the expected version.
set -euo pipefail

formula="${1:?usage: verify-brew-install.sh <tap/name/formula> [expected-version]}"
expected="${2:-}"
case "$formula" in
  */*/*) ;;
  *) echo "::error::Formula must be fully qualified (owner/tap/name), got '${formula}'." >&2; exit 2 ;;
esac
short_name="${formula##*/}"
check="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/verify-distribution.mjs"

export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_ENV_HINTS=1 HOMEBREW_NO_ANALYTICS=1

if brew list --formula "$short_name" >/dev/null 2>&1; then
  echo "::error::${short_name} is already installed; uninstall it before this check." >&2
  exit 1
fi

work="$(mktemp -d)"
installed=0
cleanup() {
  if [ "$installed" = 1 ]; then
    brew uninstall --formula --force "$short_name" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT

if [ -z "$expected" ]; then
  brew info --json=v2 "$formula" > "${work}/info.json"
  expected="$(node "$check" brew-version --file "${work}/info.json")"
fi
echo "Installing ${formula} (expect v${expected})"

installed=1
brew install --formula "$formula"
brew test "$formula"

# Check the public link users run, not the keg path.
hm_bin="$(brew --prefix)/bin/hm"
if [ ! -x "$hm_bin" ]; then
  echo "::error::brew install ${formula} did not link ${hm_bin}." >&2
  exit 1
fi
version_out="$("$hm_bin" --version)"
node "$check" check-version --expected "$expected" --actual "$version_out"

mkdir -p "${work}/home" "${work}/config" "${work}/cache" "${work}/data"
HOME="${work}/home" XDG_CONFIG_HOME="${work}/config" XDG_CACHE_HOME="${work}/cache" XDG_DATA_HOME="${work}/data" \
  NO_COLOR=1 "$hm_bin" doctor --json > "${work}/doctor.json"
node "$check" check-json --kind doctor --file "${work}/doctor.json"

brew uninstall --formula "$short_name"
installed=0
if [ -e "$hm_bin" ] || [ -L "$hm_bin" ] || brew list --formula "$short_name" >/dev/null 2>&1; then
  echo "::error::brew uninstall ${short_name} left ${hm_bin} or the keg behind." >&2
  exit 1
fi
echo "Homebrew install verified: ${formula} v${expected}"
