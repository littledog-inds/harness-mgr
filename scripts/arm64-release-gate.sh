#!/bin/bash
# Run as root inside a fresh Docker container or a disposable WSL distribution.
set -euo pipefail
umask 077
fail() { echo "ARM64 release gate: $1" >&2; exit 1; }

[[ $# == 1 && ( $1 == --container || $1 == --wsl ) ]] || fail 'choose --container or --wsl'
[[ $(/usr/bin/uname -sm) == 'Linux aarch64' ]] || fail 'requires native ARM64 Linux'
[[ $EUID == 0 ]] || fail 'requires root inside the disposable guest'
if [[ $1 == --wsl ]]; then
  if [[ -e /.dockerenv ]] || ! /usr/bin/grep -qi microsoft /proc/sys/kernel/osrelease; then
    fail 'requires a WSL distribution'
  fi
else
  [[ -e /.dockerenv ]] || fail 'requires a Docker container'
fi
# shellcheck source=/dev/null
source /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 26.04 ]] || fail 'requires Ubuntu 26.04'
for tool in brew go gh; do
  command -v "$tool" >/dev/null && fail "requires a fresh guest without $tool"
done
[[ ! -x /home/linuxbrew/.linuxbrew/bin/brew && ! -x /usr/local/go/bin/go ]] || fail 'found Linuxbrew or Go outside PATH'

export PATH=/usr/sbin:/usr/bin:/sbin:/bin
repo=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
work=$(mktemp -d /tmp/hm-arm64-XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
export DEBIAN_FRONTEND=noninteractive
apt-get -qq update
apt-get -qq install -y --no-install-recommends ca-certificates curl xz-utils libatomic1

# Use the upstream ARM64 tarball, independent of the runner's tool cache.
dist=node-v24.24.0-linux-arm64
curl --fail --silent --show-error --location --proto '=https' --max-time 120 \
  "https://nodejs.org/dist/v24.24.0/$dist.tar.xz" --output node.tar.xz
echo '1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31  node.tar.xz' | sha256sum --check --status || fail 'Node archive checksum mismatch'
mkdir -p home/.local/share
tar -xJf node.tar.xz -C home/.local/share
bin="$work/home/.local/share/$dist/bin"
guest=(env -i "HOME=$work/home" "PATH=$bin:$PATH" LANG=C.UTF-8 DEBIAN_FRONTEND=noninteractive)
hm=(node "$repo/bin/hm.js")
check=(node "$repo/scripts/lib/arm64-release-checks.mjs")

# Discard CLI stderr: diagnostics may name the host. Each check reports its own stage.
run_hm() {
  local stage=$1
  shift
  "${guest[@]}" timeout -k 5s 180s "${hm[@]}" "$@" --json 2>/dev/null | "${guest[@]}" "${check[@]}" "$stage" || fail "$stage failed"
}
"${guest[@]}" "${check[@]}" "$1"
run_hm status status --offline
run_hm doctor doctor --offline
run_hm install install util-gh --yes
/usr/bin/gh --version | grep -E '^gh version [0-9]' || fail 'gh version check failed'
[[ $(dpkg-query -S /usr/bin/gh) == 'gh: /usr/bin/gh' ]] || fail 'gh does not belong to the native package'
command -v go >/dev/null && fail 'the install added Go'

# Positive control before enabling the host-discovery guard.
run_hm installed status --offline
mkdir isolated
guest+=("HM_SANDBOX_ROOT=$work/isolated" HM_DISABLE_HOST_DISCOVERY=1)
run_hm isolated status --offline
echo 'ARM64 release gate passed.'
