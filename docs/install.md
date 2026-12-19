# Install, update, and uninstall

[README](../README.md) › Install

Every way to install `hm`, move between install methods, keep it current, and remove it. **Audience:** anyone setting up `hm` on Windows, macOS, WSL, or Linux.

## Requirements

- Windows 10/11 (x64 or ARM64), macOS (Apple Silicon or Intel), WSL, or Linux (x64 or ARM64)
- Node.js 22 or newer (`>= 22.0.0`) for `hm` starting with `v2.17.1`. `hm` has no runtime npm dependencies.
- Any ANSI terminal. `hm` detects Nerd Fonts and falls back to Unicode, plain ASCII, or `NO_COLOR`.

Only `v2.16.2` and earlier support Node.js 20, which reached end of life on 2026-04-30. Upgrade Node.js before you update `hm`. Version `v3.0.0` will require Node.js `>= 24.0.0` before Node.js 22 reaches end of life on 2027-04-30.

## Pick a method

| Method | Platforms | Command |
| --- | --- | --- |
| [npm](#npm-recommended) | All | `npm install -g harness-mgr` |
| [Homebrew](#homebrew) | macOS, Linux | `brew install littledog-inds/tap/harness-mgr` |
| [Windows installer](#windows-powershell-installer) | Windows | `scripts/install.ps1` |
| [Unix installer](#linux-macos-and-wsl-installer) | Linux, macOS, WSL | `scripts/install.sh` |
| [Windows portable ZIP](#windows-portable-zip) | Windows | GitHub Release asset |
| [From source](#from-source) | All | `git clone` |

To try `hm` without installing it, run `npx harness-mgr doctor`. On first run it migrates any legacy `harness-manager` state directory.

## npm (recommended)

```bash
npm install -g harness-mgr
hm --version
```

> [!NOTE]
> The `harness-manager` package on npmjs.com belongs to an unrelated project. Install `harness-mgr`.

Tagged releases publish to npm with `--provenance` when npm publishing is enabled in [`.github/workflows/release.yml`](../.github/workflows/release.yml). Each GitHub Release also ships an immutable tarball with `SHA256SUMS.txt` and build-provenance attestations. To install a tag straight from GitHub:

```bash
npm install -g https://github.com/littledog-inds/harness-mgr/archive/refs/tags/v2.17.2.tar.gz
```

## Homebrew

For a non-interactive install on Homebrew 7 (for example, in CI), run these commands before `brew install`:

```bash
brew tap littledog-inds/tap
brew trust littledog-inds/tap
```

```bash
brew install littledog-inds/tap/harness-mgr
hm --version
```

Upgrade with `brew upgrade harness-mgr`. The formula source lives in [`packaging/homebrew/harness-mgr.rb`](../packaging/homebrew/harness-mgr.rb).

## Windows PowerShell installer

The script downloads the latest GitHub Release (no `git` needed), installs Node.js `>= 22.0.0` if it is missing, and adds `hm` to your user `PATH`:

```powershell
$s = Join-Path ([System.IO.Path]::GetTempPath()) ("hm-install-" + [guid]::NewGuid().ToString("N") + ".ps1")
try {
  Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/littledog-inds/harness-mgr/main/scripts/install.ps1' -OutFile $s
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s
} finally {
  if (Test-Path -LiteralPath $s -PathType Leaf) { [System.IO.File]::Delete($s) }
}
```

Add flags after `-File $s`:

| Flag | Effect |
| --- | --- |
| `-Yes` | Run without prompts |
| `-CheckOnly` | Check prerequisites only |
| `-InstallFont` | Install the JetBrainsMono Nerd Font |
| `-Version v2.17.2` | Pin a release tag |
| `-Git` | Install a contributor git checkout |

## Linux, macOS, and WSL installer

```bash
(s="$(mktemp)" && trap 'rm -f "$s"' EXIT && curl -fsSL https://raw.githubusercontent.com/littledog-inds/harness-mgr/main/scripts/install.sh -o "$s" && bash "$s")
```

WSL needs a native Linux Node.js `>= 22.0.0`. The installer rejects Windows `node` binaries under `/mnt/*`. Install one with `sudo apt-get update && sudo apt-get install -y nodejs` or with rootless `fnm`.

Add flags after `bash "$s"`:

| Flag | Effect |
| --- | --- |
| `--yes` | Run without prompts |
| `--check-only` | Check prerequisites only |
| `--install-font` | Install the JetBrainsMono Nerd Font |
| `--version v2.17.2` | Pin a release tag |
| `--git` | Install a contributor git checkout |

## Windows portable ZIP

Since `v2.10.0`, each GitHub Release attaches `harness-mgr-v<version>-win-x64.zip` and `harness-mgr-v<version>-win-arm64.zip`. Each ZIP includes a native `hm.exe` launcher. Starting with `v2.17.1`, put Node.js `>= 22.0.0` on `PATH`. macOS and Linux (x64 and ARM64) use the architecture-independent npm tarball (`.tgz`) or Homebrew formula instead, so per-architecture ZIPs are Windows-only. The WinGet manifests and launcher source live in [`packaging/winget/`](../packaging/winget/README.md).

Starting with `v2.15.0`, WinGet uses `harness-mgr-v<version>-winget-x64.zip` or `harness-mgr-v<version>-winget-arm64.zip`. Each matches the portable ZIP for its architecture. GitHub counts downloads for each filename separately. These counts include automated install checks. Harness Manager sends no telemetry.

## From source

```bash
git clone https://github.com/littledog-inds/harness-mgr.git && cd harness-mgr && node ./bin/hm.js
```

## Update

```bash
hm update            # update hm itself
hm update --check    # only check for a newer version
hm update claude     # update one tool
hm update --all      # update every outdated tool
```

`hm update` picks the right channel for how `hm` was installed (npm, Homebrew, release installer, or git checkout).
`hm self-update` still works through v2.x, but it is deprecated.

### Migrating from a release installer or git checkout to npm

Switching methods keeps your `config.json`, custom themes, and local backups.

1. Check that the release is on npm with `npm view harness-mgr version`. If npm publishing was skipped for a tag, use the tagged tarball URL from [npm (recommended)](#npm-recommended).
2. Remove the old launcher in `~/.local/bin`. Release-installer and `-Git` / `--git` installs both put one there. Left in place, it shadows the npm copy on `PATH` or makes npm fail with `npm error code EEXIST`. A git checkout directory is left alone, so local changes survive.
   - **Windows:** run the [Windows uninstall block](#windows-release-installer) below. It also checks for a legacy marker-verified `%USERPROFILE%\.local\bin\hm.ps1` launcher.
   - **Linux, macOS, and WSL:** if your global npm prefix is `~/.local` (`npm prefix -g`), `npm install -g harness-mgr` fails with `EEXIST` at `~/.local/bin/hm`, and at `${XDG_DATA_HOME:-$HOME/.local/share}/man/man1/hm.1` if the installer put the man page under the same prefix. Before you remove either file, check that `~/.local/bin/hm` carries `# harness-mgr-shim` (`head -n 5 ~/.local/bin/hm`) and that `~/.local/share/man/man1/hm.1`, if present, starts with `.TH HM 1 "harness-mgr ..."` (`head -n 3 ~/.local/share/man/man1/hm.1`). Then run:

```bash
rm -f ~/.local/bin/hm && npm install -g harness-mgr
```

   If npm then reports `EEXIST` for a man page, do not delete it blindly. Read the destination npm printed (`npm error dest …/share/man/man1/hm.1` or `File exists: …/share/man/man1/hm.1`), not `npm error path`, which in a two-path symlink error is the source inside the package. Check that the destination is `share/man/man1/hm.1` under `npm prefix -g`, confirm you own it (`ls -l` on that path), and confirm its first lines read `.TH HM 1 "harness-mgr ..."` (`head -n 3` on that path). Only when both checks pass, remove that file and install again (use the reported path if it differs):

```bash
rm -f ~/.local/share/man/man1/hm.1 && npm install -g harness-mgr
```

3. Install from npm (skip this if the one-liner above already ran) and check which binary wins on `PATH`:

```bash
npm install -g harness-mgr
hm --version
# PowerShell: Get-Command hm -All   |   macOS / Linux / WSL: which -a hm
```

### Uninstall

To remove your config and backups too, run these first, while `hm` is still installed:

```bash
hm config purge --yes
hm backup list --json
hm backup delete <snapshot-id> --yes
```

npm and Homebrew installs:

```bash
npm uninstall -g harness-mgr
# Or, if installed via Homebrew:
brew uninstall harness-mgr
```

#### Windows release installer

Removes only verified release installs and installer-owned shims. It leaves `.git` checkouts, configs, and backups alone:

```powershell
$binDir = Join-Path $env:USERPROFILE '.local\bin'
$shimJson = Join-Path $binDir 'hm-shim.json'
$appDir = Join-Path $env:LOCALAPPDATA 'harness-mgr\app'
if (Test-Path -LiteralPath $shimJson -PathType Leaf) {
  $meta = Get-Content -LiteralPath $shimJson -Encoding UTF8 -Raw | ConvertFrom-Json
  if ($meta.entry) { $appDir = Split-Path (Split-Path $meta.entry -Parent) -Parent }
}
$markerPath = Join-Path $appDir '.hm-installer-release.json'
if ((Test-Path -LiteralPath $markerPath -PathType Leaf) -and -not (Test-Path -LiteralPath (Join-Path $appDir '.git'))) {
  $marker = Get-Content -LiteralPath $markerPath -Encoding UTF8 -Raw | ConvertFrom-Json
  if ($marker.mode -eq 'release' -and $marker.managedBy -in @('harness-mgr-installer', 'harness-manager-installer')) {
    Remove-Item -Recurse -Force -LiteralPath $appDir
  }
}
if (Test-Path -LiteralPath $shimJson -PathType Leaf) {
  $meta = Get-Content -LiteralPath $shimJson -Encoding UTF8 -Raw | ConvertFrom-Json
  if ($meta.managedBy -in @('harness-mgr-shim', 'harness-manager-shim')) { Remove-Item -Force -LiteralPath $shimJson }
}
foreach ($name in 'hm.cmd', 'hm.ps1', 'hm-shim.mjs', 'hm-shim.ps1') {
  $p = Join-Path $binDir $name
  if ((Test-Path -LiteralPath $p -PathType Leaf) -and (Select-String -LiteralPath $p -Pattern '^\s*(::|REM|#|//)\s*harness-(mgr|manager)-shim\b' -Quiet)) {
    Remove-Item -Force -LiteralPath $p
  }
}
```

#### Unix release installer

Inspect `~/.local/bin/hm` first, so a custom `--dir` or a changed `XDG_DATA_HOME` resolves correctly. Remove the wrapper only if it still carries the installer marker.

**Do not run `rm -rf` if another filesystem is mounted under `app_dir`.**

```bash
wrapper="$HOME/.local/bin/hm"
if [ -f "$wrapper" ] && grep -Eq '^# harness-(mgr-shim|manager-(shim|wrapper))$' "$wrapper"; then
  cat "$wrapper"   # confirm the target bin/hm.js path before deleting
  rm -f -- "$wrapper"
fi
# Set app_dir to the install root printed above (default: ${XDG_DATA_HOME:-$HOME/.local/share}/harness-mgr/app)
app_dir="${XDG_DATA_HOME:-$HOME/.local/share}/harness-mgr/app"
# Verify no nested filesystems are mounted under app_dir before deleting
if [ -f "$app_dir/.hm-installer-release.json" ] && [ ! -e "$app_dir/.git" ] \
  && grep -Eq '"managedBy"[[:space:]]*:[[:space:]]*"harness-(mgr|manager)-installer"' "$app_dir/.hm-installer-release.json" \
  && grep -Eq '"mode"[[:space:]]*:[[:space:]]*"release"' "$app_dir/.hm-installer-release.json"; then
  rm -rf -- "$app_dir"
fi
```
