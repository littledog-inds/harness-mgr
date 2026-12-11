# Harness Manager (`hm`)

Diagnose, update, deduplicate, and inspect your AI coding CLIs from one terminal UI and CLI. `hm` checks Claude Code, OpenAI Codex, OpenCode, Cursor, Gemini CLI, Hermes, and 12 more tools on Windows, macOS, WSL, and Linux, along with their MCP servers, skills, hooks, rules, and LSPs.

Run `hm doctor` to catch broken Windows MCP quoting, duplicate or off-`PATH` binaries, `x64`/`arm64` architecture mismatches, shadowed instruction files (`CLAUDE.md` vs `AGENTS.md`), and plaintext secrets in config files. Fix safe issues with `hm doctor --fix`, probe live MCP servers and auth health with `hm doctor --live`, or gate pull requests with `hm doctor --project --ci`.

![Harness Manager TUI: Installed view](./docs/images/screenshot-installed.png)

<details>
<summary>More screenshots (Simple View popup, Discover catalog, Theme Selector)</summary>

![Harness Manager TUI: Simple View Detail Popup](./docs/images/screenshot-simple-popup.png)

![Harness Manager TUI: 3-Pane Discover view](./docs/images/screenshot-discover.png)

![Harness Manager TUI: Live Theme Selector](./docs/images/screenshot-themes.png)

</details>

## Quick start

Try diagnostics without a global install (migrates any legacy `harness-manager` state directory on first run):

```bash
npx harness-mgr doctor  # Check config syntax, MCP quoting, duplicates, arch mismatches, and secrets
```

Or install globally with `npm` and run `hm`:

```bash
npm install -g harness-mgr
hm doctor               # Run diagnostics across your installed AI coding CLIs
hm doctor --fix -n      # Preview safe-auto and confirm-with-diff fixes
hm status               # Table of installed AI coding CLIs, versions, and notes
hm                      # Open the interactive TUI (Simple View by default; press V for Full View)
hm doctor --project --ci # Fast repo-only audit for scripts and CI
hm launch claude        # Health-check Claude Code, then open it (in a rex, tmux, or herdr pane when one is active)
```

Example `hm status` output on Windows 11 ARM64:

```text
  ID         HARNESS            INSTALLED    LATEST       STATUS     SOURCE                    NOTES
  ----------------------------------------------------------------------------------------------------------
  claude     Claude Code        2.1.337      2.1.337      ok         native (~/.local/bin)
  codex      OpenAI Codex CLI   0.174.0      0.174.0      ok         native installer
  opencode   OpenCode           2.4.5        2.4.5        ok         local npm (@opencode/cli) app:2.4.5.0
  agy        Antigravity CLI    1.5.25       via app      auto       native (LocalAppData)     app:2.38.0.0
  cursor     Cursor CLI         3.33.23      via app      auto       native installer          app:3.33.23
  herdr      Herdr TUI          0.9.5        0.9.5        ok         binary on PATH            x64!=arm64
```

## Requirements

- Windows 10/11 (x64 or ARM64), macOS (Apple Silicon or Intel), WSL, or Linux (x64 or ARM64)
- Node.js 20 or newer (zero runtime npm dependencies)
- Any ANSI terminal (Nerd Fonts auto-detect with fallbacks to Unicode, plain ASCII, and `NO_COLOR`)

## Quick install

### `npm` (recommended)

```bash
npm install -g harness-mgr
hm --version
```

> [!NOTE]
> The `harness-manager` package on npmjs.com belongs to an unrelated project. Always install `harness-mgr` (never `harness-manager`). Tagged releases ship immutable GitHub Release tarballs with `SHA256SUMS.txt` and build-provenance attestations via [`.github/workflows/release.yml`](./.github/workflows/release.yml), and publish to npm with `--provenance` when npm publishing is enabled on the release workflow. You can also install any tag directly via `npm install -g https://github.com/littledog-inds/harness-mgr/archive/refs/tags/v2.12.0.tar.gz`. Starting with `v2.10.0`, each release also attaches Windows portable ZIPs (`harness-mgr-v<version>-win-x64.zip` and `-win-arm64.zip`) with a native `hm.exe` launcher. Local packaging files live in [`packaging/homebrew/harness-mgr.rb`](./packaging/homebrew/harness-mgr.rb) and [`packaging/winget/`](./packaging/winget/README.md).

### Homebrew (macOS and Linux)

```bash
brew install littledog-inds/tap/harness-mgr
hm --version
```

Upgrade later with `brew upgrade harness-mgr`.

### Windows (PowerShell)

Downloads the latest GitHub Release without `git`, installs Node.js `>= 20` if missing, and adds `hm` to your user `PATH`:

```powershell
$s = Join-Path ([System.IO.Path]::GetTempPath()) ("hm-install-" + [guid]::NewGuid().ToString("N") + ".ps1")
try {
  Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/littledog-inds/harness-mgr/main/scripts/install.ps1' -OutFile $s
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s
} finally {
  if (Test-Path -LiteralPath $s -PathType Leaf) { [System.IO.File]::Delete($s) }
}
```

<details>
<summary>Windows installer flags (<code>-Yes</code>, <code>-CheckOnly</code>, <code>-InstallFont</code>, <code>-Version</code>, <code>-Git</code>)</summary>

Pass flags to `powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s <flags>` inside the `try` block above: `-Yes` (non-interactive), `-CheckOnly` (audit prerequisites only), `-InstallFont` (JetBrainsMono Nerd Font), `-Version v2.12.0` (pin a tag), or `-Git` (contributor git checkout).

</details>

### Linux, macOS, and WSL

```bash
(s="$(mktemp)" && trap 'rm -f "$s"' EXIT && curl -fsSL https://raw.githubusercontent.com/littledog-inds/harness-mgr/main/scripts/install.sh -o "$s" && bash "$s")
```

WSL requires a native Linux Node.js `>= 20` binary (Windows `node` binaries under `/mnt/*` are rejected). Install via `sudo apt-get update && sudo apt-get install -y nodejs` or rootless `fnm`.

<details>
<summary>Unix installer flags (<code>--yes</code>, <code>--check-only</code>, <code>--install-font</code>, <code>--version</code>, <code>--git</code>)</summary>

Append flags after `bash "$s"`: `--yes` (non-interactive), `--check-only` (audit prerequisites only), `--install-font` (JetBrainsMono Nerd Font), `--version v2.12.0` (pin a tag), or `--git` (contributor git checkout).

</details>

### From source

```bash
git clone https://github.com/littledog-inds/harness-mgr.git && cd harness-mgr && node ./bin/hm.js
```

### Migrating from a release installer or git checkout to `npm`

Your saved config (`config.json`), custom themes, and local backups stay intact when switching install methods:

1. Verify the target release is live on npm (`npm view harness-mgr version`, or use the tagged GitHub Release tarball URL above if npm publishing was skipped for a tag).
2. Remove the old installer-owned launcher in `~/.local/bin` so it does not shadow `npm` on `PATH` or trigger `npm error code EEXIST` (both release-installer and `-Git` / `--git` installs place a launcher there; leaving a git checkout directory intact preserves local changes):
   - **Windows:** run the marked-shim uninstall block below (including checking any legacy marker-verified `%USERPROFILE%\.local\bin\hm.ps1` launcher).
   - **Linux, macOS, and WSL:** if your global npm prefix is `~/.local` (`npm prefix -g`), `npm install -g harness-mgr` fails with `EEXIST` at `~/.local/bin/hm` (and at `${XDG_DATA_HOME:-$HOME/.local/share}/man/man1/hm.1` if the standalone installer installed the man page under the same prefix) until you remove the standalone files. Whether you use the quick one-liner below or the full marked-wrapper uninstall block, first confirm `~/.local/bin/hm` carries `# harness-mgr-shim` (`head -n 5 ~/.local/bin/hm`) and verify `~/.local/share/man/man1/hm.1` (if present) starts with `.TH HM 1 "harness-mgr ..."` (`head -n 3 ~/.local/share/man/man1/hm.1`) before removing it:

```bash
rm -f ~/.local/bin/hm && npm install -g harness-mgr
```

   If npm then reports `EEXIST` for a man page, do not remove it blindly. Use the destination npm printed (`npm error dest …/share/man/man1/hm.1` or `File exists: …/share/man/man1/hm.1`), not `npm error path`: in a two-path symlink error that line is the source inside the package. Check that the destination is the `share/man/man1/hm.1` entry under your global npm prefix (`npm prefix -g`), confirm you own it (`ls -l` on that path), and confirm its first lines read `.TH HM 1 "harness-mgr ..."` (`head -n 3` on that path). Only after both checks pass, remove that verified file and re-run the install (substitute the reported path if it differs from the default below):

```bash
rm -f ~/.local/share/man/man1/hm.1 && npm install -g harness-mgr
```

3. Install from npm (if you did not already run the one-liner above) and verify which binary wins on `PATH`:

```bash
npm install -g harness-mgr
hm --version
# PowerShell: Get-Command hm -All   |   macOS / Linux / WSL: which -a hm
```

### Uninstall

```bash
npm uninstall -g harness-mgr
# Or, if installed via Homebrew:
brew uninstall harness-mgr
```

<details>
<summary>Windows and Unix release installer uninstall commands (plus optional config/backup cleanup)</summary>

Windows (`install.ps1`) removes only verified release installs and installer-owned shims (leaves `.git` checkouts, configs, and backups intact):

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

Linux, macOS, and WSL (`install.sh`): inspect `~/.local/bin/hm` first so custom `--dir` paths or changed `XDG_DATA_HOME` values resolve accurately, remove the wrapper only if it still carries the installer marker, and **do not run `rm -rf` if another filesystem is mounted beneath `app_dir`**:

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

Optional config and backup cleanup (run before uninstalling `hm`):

```bash
hm config purge --yes
hm backup list --json
hm backup delete <snapshot-id> --yes
```

</details>

## Update `hm`
```sh
hm update            # update hm itself
hm update --check    # only check for a newer version
hm update claude     # update one tool
hm update --all      # update every outdated tool
```
`hm self-update` still works through v2.x, but it is deprecated.

## What it does

`hm doctor` validates JSON, JSONC, TOML, and YAML configs, flags shadowed or oversized instruction files (`CLAUDE.md`, `AGENTS.md`, `.cursor/rules/*.mdc`, `SKILL.md` frontmatter, broken `@import` targets), and detects Windows MCP `npx`/`cmd` quoting issues, Codex TOML escaping bugs, CRLF hook shebangs, shadowed `hm` binaries on `PATH` (also flagged at startup and after `hm update`; fix with `hm doctor --fix-path`), cloud-synced git checkouts, `.gitignore` leaks, multi-GB cache bloat, plaintext secrets (without printing values), and loose POSIX credential permissions. Use `hm doctor --fix` (`--safe-only`, `-n`/`--dry-run`) to apply tiered auto-fixes and confirm-with-diff repairs (with pre-mutation content backups for edited configs, skills, and backup-eligible `state-bloat` files, plus prune manifests for excluded files and Codex turn-diff refs), `hm doctor --live` for opt-in MCP JSON-RPC handshakes and Tier-1 auth health probes, and `hm doctor --project --ci` (`--format github`) for fast repo-only CI checks.

Discovery and deduplication cover 18 coding CLIs and 24 companion desktop apps across known install paths, `PATH`, and npm. `hm` reads Windows PE, Linux ELF (`binfmt_misc`), and macOS Mach-O/Rosetta 2 headers to catch `x64` binaries running on `arm64` hosts, and `hm dedupe` removes duplicate copies safely. On Windows, WSL2 inspection reads `wsl.exe --list --verbose` without waking stopped distros until you run `hm wsl --scan` or press `w`.

Ecosystem commands inspect MCP servers (with a cross-tool sync matrix), installed agent skills (version drift, side-by-side diffs, and `hm skills sync` to link or copy the newest copy over stale ones), hooks, plugins, Language Servers (LSPs), rules files, portable secret-safe dotfiles (`hm dotfiles`), recent local sessions with offline token and cost totals (`hm usage` / `hm sessions --usage`), and a persistent secret-redacted activity log (`hm log`). Diagnostic, status, ecosystem, config, refresh (`hm refresh`), and backup commands support `--json`, list commands support `--plain` (tab-separated, one record per line), every command accepts `-q`/`--quiet`, and CLI workflows support `--no-input`, `-n`/`--dry-run` (where applicable), `--yes`/`-y` confirmation guards, `--timeout`/`HM_TIMEOUT`, `HTTP(S)_PROXY`/`NO_PROXY`, `COLUMNS`-aware tables, per-stream `NO_COLOR`/`HM_NO_COLOR`, TTY paging (`PAGER`/`--no-pager`), shell completions (`pwsh`, `bash`, `zsh`, `fish`), and `man hm`.

The interactive TUI opens in Simple View (`Installed` and `Discover`, plus a clickable Doctor chip when findings exist), hydrates its first frame from a local inventory cache while live scans stream in, switches to Full View (`V`) for `Doctor`, `Ecosystem`, and live telemetry, and organizes its offline-first 116-entry Discover catalog by sub-categories filtered to your active platform/WSL environment. Automatic change-detected and pre-mutation local content-addressable backups (excluding known credential files; exported non-credential configs can still contain embedded secrets) run before destructive edits with manual-only restore. Pass `--offline` (or set `HM_OFFLINE=1` / `hm config offline on`) to block all outbound network calls, and pass `--trace-net` to log every outbound URL to `stderr` (see [`PRIVACY.md`](./PRIVACY.md)). Press `?` then `a` (or use the Command Palette) for the About modal, open the 3-tab What's New dialog (`Overview`, `This Release`, and `Full Changelog` with a GitHub link), or open Bug Report (`!` / `Ctrl+B` in the TUI, or `hm bug-report`) to inspect, save, or submit secret-redacted diagnostics with a transparent, opt-outable Environment GUID and OS/Node snapshot (submitting via `--open` or `--gh` requires a GitHub account — there is no anonymous/relay submission; item-specific TUI reports default to `focused`, while general `hm bug-report` CLI runs default to `full` unless `--scope focused` or `--no-diagnostics` is passed). Remote control (`hm --remote-control`, `hm --remote-lan`, `hm remote spawn`, and `hm remote`) was originally built for automated cross-platform testing across Windows, macOS, WSL, and Linux, and remains in `hm` for anyone managing a fleet of development machines. Because remote control expands the local and network attack surface, it is off by default, blocks host-mutating TUI actions unless `--remote-allow-mutations` is explicitly passed, and locks down transport with 256-bit bearer authentication, required TLS on LAN binds, browser-request and `Host` header blocking, rate and connection limits, `--remote-readonly`, secret redaction, and transparent JSDoc boundary annotations audited in [`docs/trust-index.md`](./docs/trust-index.md) (see [`SECURITY.md`](./SECURITY.md) for its full threat model). To disable it entirely, run `hm config remote-control off` (or switch it off in Preferences, `P`), or set `HM_NO_REMOTE=1`, which no config or flag can override.

`hm launch <agent>` checks that an installed CLI resolves on `PATH`, then opens it in the active `rex`, `tmux`, or `herdr` session (`--split`, `--window`, or `--session`), or directly when no multiplexer is running. `hm ps` and the TUI's `M` modal list the live agent panes, where you can jump to a pane or peek at its redacted output.

`hm workspace up` opens a whole pane layout in the same multiplexers, from a built-in preset or a repo `.hm-workspace.json` (confirmed before it runs). See [Workspace layouts](./docs/cli-reference.md#workspace-layouts).

To keep several CLIs on the same instructions and MCP servers, run `hm rules sync` and `hm mcp sync`. The first writes a canonical `AGENTS.md` into `GEMINI.md`, `.github/copilot-instructions.md`, and `.cursor/rules/agents.mdc`, and points `CLAUDE.md` at it with an `@AGENTS.md` import. The second copies MCP server definitions between `.mcp.json`, the Gemini, OpenCode, and Cursor JSON configs, and Codex `config.toml`, and refuses to copy plaintext secrets. Both back up a file before they change it, and both ask (or follow `--on-drift`) before they touch a target you edited by hand. Commit an optional [`hm.json`](./docs/configuration.md#project-manifest-hmjson) to declare the CLIs, MCP servers, and instruction files a repository expects, and `hm doctor` reports what is missing.

Agents and scripts can read the same data. `hm mcp-server` starts a secret-redacted stdio MCP server with 12 read-only tools by default and 2 opt-in `--allow-write` tools (`hm_backup_create` and `hm_doctor_fix` for Tier 1 fixes and skill drift; see the [MCP server guide](./docs/mcp-server.md)), and Node.js code can import the scans from `harness-mgr` (see the [API reference](./docs/api.md)).

## Support tiers

Every harness in the built-in catalog carries an explicit support tier (`tier: 1` or `tier: 2`, exposed in `hm status --json`):

| Tier | Harnesses | What `hm` guarantees |
|---|---|---|
| **Tier 1** (deep support) | Claude Code (`claude`), OpenAI Codex CLI (`codex`), Cursor (`cursor`), OpenCode (`opencode`), Gemini CLI (`gemini`) | Config syntax checks (JSON, JSONC, and lightweight TOML), MCP discovery and cross-tool sync matrix, instruction and rules hygiene (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursor/rules`), auth presence checks, package-manager-aware update routing, and automated contract tests |
| **Tier 2** (best-effort detection) | Antigravity (`agy`), Hermes (`hermes`), Pi (`pi`), GitHub Copilot (`copilot`), Aider (`aider`), Goose (`goose`), Grok (`grok`), Amp (`amp`), Cline (`cline`), Crush (`crush`), Kilo Code (`kilocode`), Factory Droid (`droid`), Herdr (`herdr`) | Binary, version, `PATH`, and architecture discovery, package-manager-aware update routing, and native doctor handoff where the tool provides one |

## Documentation

Offline CLI help is always available via `hm help [subcommand]` and `man hm`. Full guides live in the repository under `docs/`:

| Guide | Contents |
|---|---|
| [CLI Reference](./docs/cli-reference.md) | All subcommands, global flags, `hm launch`, rules and MCP sync, `hm mcp-server`, exit codes, proxy/timeout options, paging, and `man hm` |
| [MCP Server](./docs/mcp-server.md) | Client setup for Claude Code, Codex, OpenCode, and Cursor, the `hm mcp-server` tool reference, `--allow-write`, and the security model |
| [Programmatic API & JSON Contracts](./docs/api.md) | ESM imports (`harness-mgr`, `harness-mgr/contracts`), `AbortSignal`/`timeoutMs`, versioned `--json` schemas, and semver stability |
| [TUI Guide](./docs/tui-guide.md) | Simple vs Full view, tabs, modals, themes, and all keyboard and mouse shortcuts |
| [Configuration](./docs/configuration.md) | `config.json` keys, the `hm.json` project manifest, environment variables, custom themes, local backups, and security model |
| [Changelog](./CHANGELOG.md) | Release history and version comparison links |
| [Roadmap](./ROADMAP.md) | Upcoming milestones and planned work |
| [CI and Releases](./docs/ci.md) | CI matrix, required checks, workflows, release pipeline, and troubleshooting |
| [Contributing](./CONTRIBUTING.md) | Local development, lint, typecheck, tests, and PR workflow |
| [Security](./SECURITY.md) | Vulnerability reporting and security scope |
| [Privacy](./PRIVACY.md) | Zero-telemetry guarantees, outbound hosts, `--offline` / `--trace-net`, local files read/written, and wipe controls |
| [Trust & Code Index](./docs/trust-index.md) | CI-verified map of security-boundary entrypoints across `bin/` and `src/` |

## Development

```bash
npm run lint          # Syntax, ESM imports, Oxlint, package.json, registry schema, and Gitleaks
npm run typecheck     # Static JSDoc checkJs verification via tsc
npm run man:check     # Verify man/hm.1 matches CLI metadata
npm run trust:check   # Verify docs/trust-index.md matches JSDoc boundary annotations
npm run test:coverage # Full node --test suite with built-in coverage enforcement
npm run test:cli:matrix # Run every documented command and flag against its help and docs
npm run release:check # Pre-release version, changelog, link, and pack audit
```

Released under the [MIT License](./LICENSE).

*Last reviewed: 2026-12-10*
