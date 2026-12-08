# Harness Manager (`hm`)

A zero-dependency Node.js terminal UI and CLI for Windows, macOS, WSL, and Linux. It tracks installed AI coding harnesses (`claude`, `codex`, `opencode`, `agy`, `hermes`, `pi`, `grok`, `cursor`, `herdr`, `gemini`, `copilot`, `aider`, `goose`, `cline`, `amp`, `crush`, `kilocode`, `droid`), checks versions, resolves duplicate or off-`PATH` installs, detects Windows PE, Linux ELF (`binfmt_misc`), and macOS Mach-O/Rosetta 2 architecture mismatches, and keeps WSL2 stopped until you ask to scan it.

![Harness Manager TUI: Full View Installed](./docs/images/screenshot-installed.png)

<details>
<summary>Default Simple View with centered Detail Popup (<code>Space</code> / <code>I</code>)</summary>

![Harness Manager TUI: Simple View Detail Popup](./docs/images/screenshot-simple-popup.png)

</details>

<details>
<summary>3-pane Discover view (113-entry catalog across CLIs, Apps, Utilities, MCP, Skills, LSP)</summary>

![Harness Manager TUI: 3-Pane Discover view](./docs/images/screenshot-discover.png)

</details>

<details>
<summary>Live 17-theme selector (<code>[t]</code>, Catppuccin Mocha preview)</summary>

![Harness Manager TUI: Live Theme Selector](./docs/images/screenshot-themes.png)

</details>

## Requirements

- Windows 10/11 (x64 or ARM64), macOS (Apple Silicon or Intel), WSL, or Linux (x64 or ARM64)
- Node.js 20 or newer
- Any ANSI truecolor terminal (Windows Terminal, Ghostty, WezTerm, etc.); Nerd Fonts auto-detect with fallbacks to Unicode, 7-bit ASCII, and `NO_COLOR`, plus OSC 9;4 taskbar progress and OSC 0 tab titles where supported

## Quick install

Install from the latest GitHub Release without `git`. The installer checks for Node.js `>= 20`, installs it if missing, extracts the release archive, and adds `hm` to your `PATH`.

### Windows (PowerShell)

```powershell
# Download and run the prerequisite-checking release installer (Windows PowerShell 5.1 and PowerShell 7+; no git required)
$s = Join-Path ([System.IO.Path]::GetTempPath()) ("hm-install-" + [guid]::NewGuid().ToString("N") + ".ps1")
try {
  Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/ookla-ariel-ride/harness-mgr/main/scripts/install.ps1' -OutFile $s
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s
} finally {
  if (Test-Path -LiteralPath $s -PathType Leaf) { [System.IO.File]::Delete($s) }
}
```

<details>
<summary>Windows installer flags (pass any flag to <code>powershell.exe -File $s ...</code> inside <code>try</code> above, or run <code>pwsh</code>)</summary>

```powershell
# Dry prerequisite audit (or replace -CheckOnly with -Yes, -InstallFont, -Version v2.7.0, or -Git):
$s = Join-Path ([System.IO.Path]::GetTempPath()) ("hm-install-" + [guid]::NewGuid().ToString("N") + ".ps1")
try {
  Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/ookla-ariel-ride/harness-mgr/main/scripts/install.ps1' -OutFile $s
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s -CheckOnly
} finally {
  if (Test-Path -LiteralPath $s -PathType Leaf) { [System.IO.File]::Delete($s) }
}
# Available flags:
#   -Yes              Non-interactive (for AI agents and CI)
#   -InstallFont      Opt-in JetBrainsMono Nerd Font install for rich TUI icons
#   -Version v2.7.0   Pin a specific GitHub Release tag
#   -CheckOnly        Dry prerequisite audit only
#   -Git              Contributor git checkout mode
```

</details>

### Linux / macOS / WSL

```bash
# Download to a private temp file inside a subshell and run only if the download succeeds (no git required)
(s="$(mktemp)" && trap 'rm -f "$s"' EXIT && curl -fsSL https://raw.githubusercontent.com/ookla-ariel-ride/harness-mgr/main/scripts/install.sh -o "$s" && bash "$s")
```

> **WSL prerequisite:** WSL needs a native Linux Node.js `>= 20` binary (Windows `node` binaries resolved under `/mnt/*` via WSL interop are rejected). On Ubuntu/Debian WSL, the installer can install it via `apt-get`, or you can install it beforehand:
> - **Ubuntu / Debian (`apt`):** `sudo apt-get update && sudo apt-get install -y nodejs`
> - **Rootless (`fnm`, no `sudo`):** `curl -fsSL https://fnm.vercel.app/install | bash && fnm install 22 && fnm use 22`
>
> For Nerd Font icons in WSL, install a Nerd Font on your Windows host (e.g. `scripts/install.ps1 -InstallFont`) and select it in Windows Terminal; `install.sh` skips the interactive WSL font prompt unless `--install-font` is passed.

<details>
<summary>Unix installer flags</summary>

```bash
(s="$(mktemp)" && trap 'rm -f "$s"' EXIT && curl -fsSL https://raw.githubusercontent.com/ookla-ariel-ride/harness-mgr/main/scripts/install.sh -o "$s" && bash "$s" --yes)
# Other flags:
#   --install-font     Opt-in JetBrainsMono Nerd Font install for rich TUI icons
#   --version v2.7.0   Pin a specific GitHub Release tag
#   --check-only       Dry prerequisite audit only
#   --git              Contributor git checkout mode
```

</details>

### Direct `npm` or WinGet

```bash
# Direct npm from a GitHub Release tag (requires Node.js >= 20)
npm install -g https://github.com/ookla-ariel-ride/harness-mgr/archive/refs/tags/v2.7.0.tar.gz
hm --version
```

> [!NOTE]
> Package managers: Tag releases publish immutable GitHub Releases with `SHA256SUMS.txt` and build-provenance attestations via [`.github/workflows/release.yml`](./.github/workflows/release.yml) (npm publishing with Sigstore provenance targets `harness-mgr` when enabled). The existing `harness-manager` package on npmjs.com belongs to an unrelated project — do **not** run `npm install -g harness-manager`. Windows WinGet 1.6 manifests live in [`packaging/winget/`](./packaging/winget/README.md).

### For AI coding agents

To install `harness-mgr` non-interactively from this repo:
1. **Windows:** Download `scripts/install.ps1` to a unique temp file (`Join-Path ([System.IO.Path]::GetTempPath()) ("hm-install-" + [guid]::NewGuid().ToString("N") + ".ps1")`), run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s -Yes` inside `try { ... } finally { if (Test-Path -LiteralPath $s -PathType Leaf) { [System.IO.File]::Delete($s) } }`, then verify with `hm --version` (or `& "$env:USERPROFILE\.local\bin\hm.cmd" --version`).
2. **Linux, macOS, and WSL:** Run `(s="$(mktemp)" && trap 'rm -f "$s"' EXIT && curl -fsSL https://raw.githubusercontent.com/ookla-ariel-ride/harness-mgr/main/scripts/install.sh -o "$s" && bash "$s" --yes)`, then verify with `"$HOME/.local/bin/hm" --version`.
3. Pass `-CheckOnly` / `--check-only` to audit prerequisites without changing the host, or `-Git` / `--git` for a git checkout that supports `hm self-update`.

### From source

```powershell
git clone https://github.com/ookla-ariel-ride/harness-mgr.git
cd harness-mgr
node .\bin\hm.js
```

### Uninstall

Remove the installed app and launcher using the block matching your install method (this leaves your saved config, custom themes, and backups intact):

**Windows release installer (`install.ps1`):**

```powershell
# Resolve the installed app root from hm-shim.json (UTF-8) before removing shims
$binDir = Join-Path $env:USERPROFILE '.local\bin'
$shimJson = Join-Path $binDir 'hm-shim.json'
$appDir = Join-Path $env:LOCALAPPDATA 'harness-mgr\app'
if (Test-Path -LiteralPath $shimJson -PathType Leaf) {
  $meta = Get-Content -LiteralPath $shimJson -Encoding UTF8 -Raw | ConvertFrom-Json
  if ($meta.entry) { $appDir = Split-Path (Split-Path $meta.entry -Parent) -Parent }
}

# Remove the app directory only if it is a verified release install (never deletes .git checkouts)
$markerPath = Join-Path $appDir '.hm-installer-release.json'
if ((Test-Path -LiteralPath $markerPath -PathType Leaf) -and -not (Test-Path -LiteralPath (Join-Path $appDir '.git'))) {
  $marker = Get-Content -LiteralPath $markerPath -Encoding UTF8 -Raw | ConvertFrom-Json
  if ($marker.mode -eq 'release' -and $marker.managedBy -in @('harness-mgr-installer', 'harness-manager-installer')) {
    Remove-Item -Recurse -Force -LiteralPath $appDir
  }
}

# Remove only installer-owned shim files in %USERPROFILE%\.local\bin
if (Test-Path -LiteralPath $shimJson -PathType Leaf) {
  $meta = Get-Content -LiteralPath $shimJson -Encoding UTF8 -Raw | ConvertFrom-Json
  if ($meta.managedBy -in @('harness-mgr-shim', 'harness-manager-shim')) {
    Remove-Item -Force -LiteralPath $shimJson
  }
}
foreach ($name in 'hm.cmd', 'hm-shim.mjs', 'hm-shim.ps1') {
  $p = Join-Path $binDir $name
  if ((Test-Path -LiteralPath $p -PathType Leaf) -and (Select-String -LiteralPath $p -Pattern '^\s*(::|REM|#|//)\s*harness-(mgr|manager)-shim\b' -Quiet)) {
    Remove-Item -Force -LiteralPath $p
  }
}
```

If you installed with `-Git`, remove your git checkout manually after checking for uncommitted changes. If nothing else uses `%USERPROFILE%\.local\bin`, you can also remove it from your User `PATH` in Windows Environment Variables.

**Linux / macOS / WSL release installer (`install.sh`):**

```bash
# Inspect ~/.local/bin/hm first so custom --dir, changed XDG_DATA_HOME, and legacy paths resolve accurately
wrapper="$HOME/.local/bin/hm"
if [ -f "$wrapper" ] && grep -Eq '^# harness-(mgr-shim|manager-(shim|wrapper))$' "$wrapper"; then
  cat "$wrapper"   # confirm the target bin/hm.js path before deleting
  rm -f -- "$wrapper"
fi

# Set app_dir to the install root shown above (default: ${XDG_DATA_HOME:-$HOME/.local/share}/harness-mgr/app)
app_dir="${XDG_DATA_HOME:-$HOME/.local/share}/harness-mgr/app"
if [ -f "$app_dir/.hm-installer-release.json" ] && [ ! -e "$app_dir/.git" ] \
  && grep -Eq '"managedBy"[[:space:]]*:[[:space:]]*"harness-(mgr|manager)-installer"' "$app_dir/.hm-installer-release.json" \
  && grep -Eq '"mode"[[:space:]]*:[[:space:]]*"release"' "$app_dir/.hm-installer-release.json"; then
  rm -rf -- "$app_dir"
fi
```

If you installed with `--git`, remove your checkout manually after checking for uncommitted changes (do not run `rm -rf` if you mounted another filesystem inside `app_dir`). If `install.sh` added a `# >>> harness-mgr >>>` block to your shell profile (`~/.bashrc`, `~/.zshrc`, or `~/.profile`), remove those lines if no other tool needs `~/.local/bin` on `PATH`.

**Direct `npm` or WinGet:**

```bash
npm uninstall -g harness-mgr
```

```powershell
winget uninstall --id OoklaArielRide.HarnessManager
```

**Optional: also remove saved config, caches, and backups** (run *before* uninstalling `hm`):

`hm config purge --yes` removes owned `hm` config and cache files (creating a best-effort pre-purge snapshot and leaving `-Git` checkouts and backups untouched; create a manual `hm backup create` first if you want a verified recovery point). To delete backup snapshots too — safely respecting store locks, `HM_CONFIG_DIR`, and `HM_BACKUP_DIR` without touching unrelated files in shared directories — list and delete them via `hm backup`:

```bash
hm config purge --yes
# Optional: inspect active storeDir and delete confirmed backup snapshots safely
hm backup list --json
hm backup delete <snapshot-id> --yes
```

## Quick start

Run `hm` with no arguments to open the interactive TUI. By default `hm` starts in **Simple View** with two tabs (`Installed` and `Discover`), a compact header, and a centered Detail Popup (`Space` / `I`). Press `V` anytime (or pass `--full` for one session) to switch to **Full View**, which adds `Doctor`, `Ecosystem`, top-bar telemetry chips, and the right-hand split Inspector.

Press `P` (or `,`) to open Preferences (`View & Chrome`, `Tabs`, `Appearance`, `Updates & Harnesses`, `Catalog & Advanced`) and change layout, row density, reduced motion, themes, or icon mode (`auto`, `nerd`, `unicode`, `ascii`). Press `:` or `Ctrl+P` for the global Command Palette, `N` for the Activity & Notices log, and `r` from any tab to force a live rescan with explicit completion feedback.

For scripts and quick terminal checks, run CLI subcommands directly:

```powershell
hm                      # Open interactive TUI
hm status               # Table view of installed harnesses, versions, and notes
hm refresh              # Force-refresh local scan, online versions, Discover catalog, and hm self-update check
hm doctor               # Check repairs, duplicates, off-PATH bins, arch mismatches, and leftovers
hm desktop              # Inspect companion desktop apps and linked CLIs
```

Example `hm status` output on a Windows 11 ARM64 machine:

```text
  ID         HARNESS            INSTALLED    LATEST       STATUS     SOURCE                    NOTES
  ----------------------------------------------------------------------------------------------------------
  claude     Claude Code        2.1.337      2.1.337      ok         native (~/.local/bin)
  codex      OpenAI Codex CLI   0.174.0      0.174.0      ok         native installer
  opencode   OpenCode           2.4.5        2.4.5        ok         local npm (@opencode/cli) app:2.4.5.0
  agy        Antigravity CLI    1.5.25       via app      auto       native (LocalAppData)     app:2.38.0.0
  hermes     Hermes Agent       0.23.6       0.23.6       ok         native (LocalAppData)     app:built 2026-09-12
  pi         Pi Coding Agent    1.8.0        1.8.0        ok         managed (@earendil-works/…)
  cursor     Cursor CLI         3.33.23      via app      auto       native installer          app:3.33.23
  herdr      Herdr TUI          0.9.5        0.9.5        ok         binary on PATH            x64≠arm64
```

## What it does

**Install discovery and deduplication.** `hm` scans known install directories alongside `PATH`, global and local `npm` packages, and managed launchers. Off-`PATH` binaries show a prompt to add their directory to Windows User `PATH`. When multiple copies exist, `hm dedupe` and the TUI Dedupe Picker let you keep one copy and remove the extras (including stale User `PATH` entries). Directory junctions pointing to the same binary collapse automatically.

**Architecture mismatch checks.** `hm` reads Windows PE COFF headers for `.exe` files, Linux/WSL ELF headers (`binfmt_misc` ARM64 emulation probes) and shebang runtimes, macOS Mach-O thin/Universal headers and Rosetta 2 status, native optional packages for `npm` installs, and MSIX `Architecture` metadata for Store apps. Emulated or incompatible binaries (such as `x64` on an `arm64` host) appear in `hm status`, `hm desktop`, and `hm doctor`. When a native reinstall can be requested (such as `npm install -g --cpu=<host>`), `hm` offers it; when a tool ships `x64`-only on Windows, it says so instead of offering a broken fix.

**Fast cached version checks and streaming actions.** `hm` lazy-loads CLI subcommands, queries npm, PyPI, and GitHub Releases concurrently, offloads `scanEcosystem()` to a `node:worker_threads` worker during TUI hydration, and caches both installed binary versions (keyed by path, size, and mtime) and online latest versions in `version-cache.json`. Startup renders cached versions on frame 1 with row-diff flushes while background probes refresh; timed-out probes on unchanged binaries retain their last known version. App-managed harnesses (`agy`, `cursor`) display `via app` in `LATEST`. Updates, repairs, and native doctors stream live output in a scrollable modal with `x` / `Ctrl+C` cancellation, amber styling for `npm warn` lines, `[c]` to copy redacted output, and `[a]` to hand off a redacted troubleshooting bundle to an installed AI agent (with atomic Windows Job Object / POSIX job-control supervision and platform-aware paste hints). Batch selections (`b`/`*` or `B`, then `u` or `i`) show determinate progress synced to OSC 9;4 taskbar progress, and `U` updates only visible filtered or searched outdated harnesses.

**Companion desktop apps.** Desktop detection tracks 24 GUI apps across Windows (MSIX/exe), macOS (`.app` bundles with `Info.plist`, Mach-O/Rosetta 2 arch inspection, and `.app` Helper RAM tracking), and Linux (`.desktop` files and binaries): Claude Desktop, OpenAI Codex, ChatGPT Desktop, OpenCode Desktop, Antigravity, Cursor, Windsurf, VS Code, Zed Editor, LM Studio, Hermes Desktop, Goose Desktop, Warp, Herdr Desktop, Kiro, Void Editor, Trae IDE, PearAI, Ollama, Jan, AnythingLLM, Cherry Studio, Ghostty, and Superlogical Rex. Detected apps link to their matching CLIs when a mapping exists, and you can toggle detection anytime.

**Local CAS backups and in-app bug reports.** `hm` keeps a zero-dependency content-addressable backup store under `<configDir>/backups/` (`HM_BACKUP_DIR` override) that takes automatic pre-mutation snapshots before `hm config reset`, `hm config purge`, and TUI duplicate skill or stale lock removal. Run `hm backup` or open the TUI Backups modal to create manual checkpoints, inspect redacted diffs, export snapshots, or restore files safely with an automatic pre-restore safety snapshot. Protected auth and credential files are excluded from backups. When something breaks, the in-app Bug Report modal collects redacted environment diagnostics with a scrollable preview before opening a browser issue or submitting through `gh`.

**Harness hygiene diagnostics (`hm doctor`).** Doctor checks cross-harness instruction shadowing (`CLAUDE.md` vs `AGENTS.md`, diverged siblings, Codex 32 KiB and Claude line/char caps, `@import` targets, dangling symlinks, collapsed Markdown, and `SKILL.md` frontmatter), auth override conflicts, Windows MCP `npx`/`cmd` quoting and Codex TOML escaping, hook timeouts and CRLF shebangs, multi-GB harness state bloat, project config syntax, hardcoded plaintext secrets (without printing values), risky workspace approvals, and POSIX `0600` credential permissions.

**RAM-safe WSL2 inspection.** `hm` reads `wsl.exe --list --verbose` without waking stopped distros, keeping `vmmemWSL` off and RAM free. Live scans run only on running distros or when requested with `w` or `hm wsl --scan`, and local caching keeps last-known harnesses and Language Servers (including OpenCode LSP configs) visible while stopped. On Windows, WSL appears inside `[1] Installed` via the `WSL` filter pill and clickable top-bar chip (`w` to scan, `S` to stop or shut down WSL2), alongside "Install into WSL" actions in `[2] Discover`.

**Offline-first Discover catalog with compatibility metadata.** `catalog/registry.json` ships 113 curated items across CLIs, Desktop Apps, Utilities (`ripgrep`, `fd`, `fzf`, `jq`, `yq`, `bat`, `git-delta`, `gh`, `uv`, `gitleaks`, `eza`, `lazygit`, `tokenade`, `ccusage`, `ccstatusline`, `rtk`, `repomix`, and more), MCP servers, 8-category Skill packs, and Language Servers (LSPs), with 6-hour auto-sync, `NEW` badges, `Trending` velocity sorting, `Works with` compatibility labels, and bundled vs standalone utility awareness in both the TUI and `hm discover`.

**Automatic Nerd Font detection and opt-in install.** `hm` inspects Windows Terminal's `settings.json`, Windows font folders (`C:\Windows\Fonts`, `%LOCALAPPDATA%\Microsoft\Windows\Fonts`), macOS font directories, and Linux font paths (including `$XDG_DATA_HOME/fonts`). In `auto` mode, Nerd Font glyphs activate when a Nerd Font is available (and configured in Windows Terminal on Windows) and fall back cleanly to Unicode/ASCII otherwise. Both release installers support opt-in JetBrainsMono Nerd Font installation via `-InstallFont` / `--install-font`.

## CLI commands

```powershell
hm                                  # Launch interactive TUI (Simple View by default; press V for Full View)
hm --simple / hm --full             # Launch TUI in Simple View or Full View for this session
hm --version                        # Show installed hm version
hm help [subcommand]                # General help or scoped help (`hm <cmd> --help`)
hm self-update [--check|--apply]    # Check GitHub Releases & update hm in place (git checkout, release installer, or global npm; `--json` stays read-only unless `--apply`)
hm status [--fresh]                 # Installed harnesses & updates (--desktop / --no-desktop)
hm check                            # Force online version check
hm refresh [--json]                 # Force-refresh local scan, online versions, Discover catalog, and hm self-update (`sync` alias)
hm update <id|--all>                # Update one harness or all outdated harnesses
hm doctor [id|--fix|--report|--json]# Diagnostics, native doctor (`hm doctor codex`), `--fix`, redacted Markdown `--report`, or `--json`
hm repair [id|--all] [--json]       # Repair broken environments (e.g. `hm repair hermes`) and verify
hm dedupe [id] [--dry-run|--yes]    # Pick which duplicate copy to keep and remove extras
hm clean [--dry-run|--all|--purge]  # Preview or clean leftover .old backups (keeps 1 newest unless --purge/--all)
hm discover [kind] [--new] [--trending] [--limit N] # Browse `new`, `cli`, `apps`, `utils`, `mcp`, `skills`, `lsp` (`--update` refreshes registry)
hm registry status                  # Show Discover registry URL, cache age, item counts, and sync status (`--json`)
hm registry update                  # Force-refresh remote Discover registry and show added/removed diff (`--json`)
hm install <id>                     # Install a CLI, utility (e.g. `ripgrep`, `tokenade`), MCP server, skill pack, or LSP
hm desktop                          # List companion AI desktop apps, versions, architectures, and linked CLIs
hm ps                               # Show live running AI processes, companion apps, and WSL2 RAM usage
hm ecosystem [--json]               # Unified summary of MCP servers, skills, hooks/plugins, LSPs, configs/auth, and rules
hm mcp [--grouped]                  # List MCP servers or cross-harness sync matrix (`--grouped`)
hm hooks [--json]                   # List configured harness hooks, plugins, and broken-script diagnostics
hm skills [--diff <name>]           # List installed agent skills (with version & override status) or diff duplicate copies
hm lsp                              # List installed & configured Language Servers (LSPs) with detected versions
hm rules [--json]                   # List global & workspace rules/instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `SOUL.md`)
hm sessions [id]                    # List recent local coding sessions with resume commands
hm changelog <id>                   # Preview latest release notes / changelog for a harness
hm backup [create|list|show|diff|restore|export|delete|prune] # Manage local CAS snapshots, redacted diffs, and safe restores (`--json`, `--dry-run`, `--yes`)
hm wsl [--scan|--stop|--shutdown]   # View WSL distros, harnesses & LSPs (or cached), wake & scan, or stop WSL to free RAM
hm completion <pwsh|bash|zsh>       # Generate opt-in shell completion script for PowerShell, Bash, or Zsh
hm config                           # Show config path, active theme, view/density/motion/UI settings, and detected Nerd Fonts
hm config view <simple|full>        # Set default TUI view preset (`simple` or `full`)
hm config density <comfortable|compact> # Set TUI table row density (`comfortable` or `compact`)
hm config theme [list|<id>]         # List all 17 built-in + custom JSON themes or apply one (e.g. `catppuccin-mocha`, `tokyo-night`)
hm config discover-limit <N|all>    # Set items per category in Discover (default: 10)
hm config registry <https|default>  # Override or reset the remote Discover registry URL
hm config desktop <on|off>          # Toggle companion desktop app detection
hm config icons <auto|nerd|unicode|ascii> # Set icon mode (or override per run with --nerd / --no-nerd / --ascii)
hm config mouse <on|off>            # Toggle TUI mouse clicks & scroll wheel (or pass --no-mouse)
hm config reduced-motion <on|off>   # Disable animated spinners
hm config whats-new <on|off>        # Toggle automatic What's New card after version upgrades
hm config keep-backup <on|off>      # Toggle retention of 1 newest .old backup binary
hm config pin <id> <ver|off>        # Pin a harness version (skips it in `hm update --all`)
hm config ignore <id> <on|off>      # Ignore a harness in update prompts and bulk updates
hm config reset [--yes]             # Reset `config.json` to defaults (preserves `lastSeenVersion`)
hm config purge [--yes]             # Remove `config.json` and local caches cleanly
hm --theme <id>                     # Launch TUI with a specific theme for this run (or set `HM_THEME=<id>`)
hm --ascii <cmd>                    # Force plain ASCII icons and borders for this run
hm --no-color <cmd>                 # Disable ANSI colors (also auto-disabled on non-TTY, `NO_COLOR`, or `TERM=dumb`)
hm --debug <cmd>                    # Emit timestamped diagnostics to stderr (or set `HM_DEBUG=1`)
hm --json <cmd>                     # Machine-readable JSON output (`status`, `refresh`, `doctor`, `repair`, `backup`, `ecosystem`, `rules`, `mcp`, `hooks`, `discover`, `registry`, `desktop`, `wsl`, `lsp`, `config`)
```

## TUI shortcuts

| Key | Action |
|---|---|
| `←` / `→`, `1`..`4`, `Tab` | Switch tabs (`Installed`, `Discover`, `Doctor`, `Ecosystem`) |
| `↑` / `↓`, `j` / `k`, `PgUp` / `PgDn`, `Home` / `End` | Move selection or scroll logs |
| `:` / `Ctrl+P` | Open global searchable Command Palette across all tabs and actions (including hidden tabs, Welcome card, and Activity & Notices) |
| `P` / `,` | Open categorized Preferences modal (`View & Chrome`, `Tabs`, `Appearance`, `Updates & Harnesses`, `Catalog & Advanced`) |
| `V` | Toggle Simple View (2 tabs + centered Detail Popup) and Full View (4 tabs + header chips + split Inspector) |
| `Space` / `I` | Open centered Detail Popup for the selected item (`c` copies full redacted details) |
| `N` | Open scrollable Activity & Notices log (`c` to clear history, `Esc` / `N` to close) |
| `b` / `*` / `B` | Toggle multi-select checkbox on current row (`b`/`*`) or toggle visible outdated (`Installed`) / first 10 visible installable (`Discover`) (`B`) |
| `Ctrl+U` / `R` | Trigger `hm` self-update via keyboard (`--no-mouse` friendly) / Restart `hm` now after update |
| `g` / `s` / `/` | Cycle category filter pills / cycle sort order / live text search with matched-character highlighting (all tabs) |
| `[` / `]` | Scroll the Inspector pane up / down (or hover mouse wheel over Inspector) |
| `v` | Preview release notes / changelog (`Installed`/`Discover`) or `SKILL.md`/redacted config (`Ecosystem`/`Doctor`) |
| `c` / `a` (in output or error modal) | Copy retained redacted output to clipboard (up to 600 lines for live commands, while running or finished) / hand off redacted bundle to an installed AI agent (`a`, after completion) |
| `Enter` | Open contextual Action Palette for the selected item |
| `Esc` | Clear multi-select, dismiss toast/notice/search filter, or close modal |
| `u` / `U` | Update (or repair) selected item or batch selection (`Update Selected (N)`) / update visible outdated harnesses, or offer `hm` self-update when unfiltered and up to date (`Installed`) |
| `l` / `a` | Launch selected desktop app / toggle companion desktop app detection (`Installed`) |
| `w` / `S` | Wake and scan WSL distro / stop running distro or shut down WSL2 (`Installed` -> `WSL` pill) |
| `x` / `p` / `d` | Open Dedupe Picker / add off-`PATH` dir to User `PATH` / run native harness doctor (`Installed`) |
| `i` / `o` / `H` / `L` | Install item or batch selection (`Install Selected (N)`) / open homepage / hide installed / cycle cap `10->20->All` (`Discover`) |
| `B` / `R` / `K` | Run batch native doctors / copy redacted diagnostic report / prune bloated harness cache (`Doctor`) |
| `f` / `F` / `o` | Repair broken install, fix arch mismatch, or remove stale lockfile / repair all / open file or native doctor (`Doctor`) |
| `d` / `D` / `c` / `C` | Remove selected duplicate / all duplicates / clean `.old` backups (keeps newest) / purge all including `.broken-*` (`Doctor`) |
| `G` / `H` / `b` | Toggle grouped MCP sync matrix / hide unconfigured entries / cycle harness pivot (`Ecosystem`) |
| `o` / `p` / `i` / `d` | Open config or skill folder / add off-`PATH` LSP dir to `PATH` / jump to Discover install / remove duplicate skill (`Ecosystem`) |
| `t` | Open live-preview Theme Selector (17 built-in + custom JSON themes tagged `[custom]`) |
| `M` | Open Live Processes & Memory modal (also clickable via `AI X/16G` chip) |
| `Mouse` | Click top-bar chips (self-update, updates, doctor, WSL, AI RAM), tabs, filter/sort pills, or rows; double-click for Action Palette; wheel to scroll (`Shift`+drag copies text) |
| `n` / `m` | Cycle icon mode (`auto`/`nerd`/`unicode`/`ascii`) / toggle mouse clicks and scroll wheel live |
| `r` | Force refresh local scan, online versions, and Discover registry with completion feedback |
| `?` / `q` | Toggle help / quit (`x` or `Ctrl+C` cancels a running command modal; `G` toggles log `[FOLLOW]`/`[PAUSED]`) |

## Configuration and local caches

Harness Manager stores state under `%LOCALAPPDATA%\harness-mgr\` on Windows, or `${XDG_CONFIG_HOME:-~/.config}/harness-mgr/` and `${XDG_CACHE_HOME:-~/.cache}/harness-mgr/` on Linux, macOS, and WSL (existing `harness-manager` directories are migrated automatically on first run):

- `config.json`: persistent preferences (`viewMode`, `density`, `reducedMotion`, `showWhatsNew`, `lastSeenVersion`, `ui`, `detectDesktopApps`, `bugReportEnabled`, `icons`, `theme`, `mouse`, `keepLatestOldBackup`, `pinnedVersions`, `ignoredHarnesses`, `updateOverrides`, `customHarnesses`)
- `backups/`: local CAS backup store (`blobs/<sha256>.gz` and `manifests/<id>.json`, `0600` perms, excluding credentials/binaries)
- `themes/*.json`: user-defined custom JSON color themes (see [Custom themes](#custom-themes))
- `version-cache.json`: atomic per-harness installed version cache (keyed by binary path, size, and mtime), online latest versions (10-minute TTL), and GitHub stars (6-hour TTL)
- `wsl-cache.json`: last-known WSL harness and LSP inventory per distro for offline viewing

Environment variables:

- `NO_COLOR=1`: disables ANSI colors
- `FORCE_COLOR=1`: forces ANSI colors (overridden by `--no-color`, `NO_COLOR`, or `TERM=dumb`)
- `TERM=dumb`: disables ANSI colors and falls back from interactive TUI to plain `hm status`
- `HM_DEBUG=1`: emits timestamped diagnostics to `stderr`
- `HM_ICONS=auto|nerd|unicode|ascii`: overrides icon mode for one run
- `HM_THEME=<id>`: overrides the active theme (built-in or custom) for one run
- `HM_CONFIG_DIR=<path>`: overrides the config directory (including `config.json` and `themes/`)
- `HM_BACKUP_DIR=<path>`: overrides the local CAS backup store directory
- `HM_OSC_PROGRESS=0|1`: disables or enables OSC 9;4 taskbar progress sequences
- `HM_NO_WELCOME=1`: suppresses the first-run / upgrade Welcome card

### Custom themes

Drop custom JSON theme files into `<configDir>/themes/*.json`:

- Windows: `%LOCALAPPDATA%\harness-mgr\themes\*.json`
- Linux, macOS, and WSL: `${XDG_CONFIG_HOME:-~/.config}/harness-mgr/themes/*.json`

Each color slot in `palette` accepts a `#RRGGBB` hex string (such as `"#e5a93c"`) or an `[r, g, b]` integer tuple from `0` to `255` (such as `[229, 169, 60]`). Supported slots are `accent`, `accent2`, `ok`, `warn`, `err`, `info`, `text`, `subtle`, `muted`, `border`, `borderFocus`, `selBg`, `tabBg`, and `chipBg`.

Validation and fallback rules:
- `name` (1 to 60 visible characters) and `palette` (object) are required; `id` is optional (`^[a-z0-9][a-z0-9-]{0,39}$`, derived from the filename if omitted) and cannot collide with built-in theme IDs.
- Missing or invalid `palette` slots fall back to `copper-slate` (invalid slots emit a non-fatal warning).
- Malformed JSON, symlinks, files over 64 KiB, and duplicate or colliding IDs are skipped with warnings in `hm config theme list` (up to 64 custom themes).

Starter template (`my-custom-theme.json`):

```json
{
  "id": "my-custom-theme",
  "name": "My Custom Theme",
  "mode": "dark",
  "description": "Custom Harness Manager color theme",
  "palette": {
    "accent": "#e5a93c",
    "accent2": "#7ca7d9",
    "ok": "#7ec699",
    "warn": "#e5a93c",
    "err": "#e06c75",
    "info": "#89b4fa",
    "text": "#dee2ea",
    "subtle": "#9aa2b1",
    "muted": "#68707e",
    "border": "#464c58",
    "borderFocus": "#ba924e",
    "selBg": "#282d38",
    "tabBg": "#2e323e",
    "chipBg": "#22262e"
  }
}
```

Check loaded custom themes and validation warnings with `hm config theme list` (custom themes carry a `[custom]` tag), then apply with `hm config theme my-custom-theme` or press `[t]` inside `hm`.

## Development

The codebase uses zero runtime npm dependencies and native Node.js ESM modules:

- `bin/hm.js` & `src/cli/*` (8 modules): CLI entry point, signal/AbortSignal lifecycle, and subcommand handlers (`backup`, `completion`, `config`, `doctor`, `ecosystem`, `packages`, `shared`, `status`)
- `src/platform.js`: OS/WSL detection, XDG/Windows paths with legacy `harness-manager` auto-migration, clipboard (`clip.exe` / `wl-copy` / `xclip` / `pbcopy`), and external opener helpers
- `src/catalog.js`: harness catalog, doctor/repair commands, and install commands
- `src/scanner.js`: cross-platform known-location and `PATH` scanner, duplicate detection, and leftover artifact scan
- `src/arch.js`: host arch detection, PE COFF, ELF (`binfmt_misc`), and Mach-O/Rosetta 2 header readers, shebang and npm/MSIX arch matching
- `src/desktop.js`: Windows MSIX/exe, macOS `.app` bundle (`Info.plist`), and Linux `.desktop`/binary companion desktop app detector and launcher
- `src/wsl.js`: RAM-safe WSL distro lister, batched Linux harness & LSP probe, cache, and stop/shutdown helpers
- `src/versions.js`: concurrent npm, PyPI, and GitHub Releases version checker
- `src/updater.js`: streaming command runner with process-tree cancellation and safe shell/PATH helpers
- `src/fonts.js`: Windows Terminal `settings.json` and Windows/Linux font folder Nerd Font detector
- `src/ansi.js`: truecolor palette engine, Unicode cell-width calculation, box drawing, text wrapping, and Nerd Font / Unicode icon packs
- `src/themes.js`: 17 curated dark, light, and ANSI-16 system themes plus validated custom JSON theme loader (`<configDir>/themes/*.json`)
- `src/discover.js`: unified Discover catalog and `Works with` compatibility formatter across CLIs, TUIs, Desktop Apps, Utilities, MCP servers, Skills packs, and Language Servers (LSPs)
- `src/registry.js` & `catalog/registry.json`: offline-first, schema-validated auto-updating Discover registry (113 curated items) with strict installer allowlist, `addedAt` freshness, `NEW` / `HOT` velocity badges, and weekly radar (`scripts/discover-radar.mjs` + `.github/workflows/refresh-registry.yml`)
- `src/self-update.js`: dynamic version display, GitHub Release check with redirect fallback, and in-place `hm self-update` across git checkouts, release installers, and global npm installs
- `src/backup.js`: zero-dependency CAS backup store (`blobs/*.gz`, `manifests/*.json`, `0600` perms, exclusive locking, credential exclusion, redacted diffs, safe restore & export)
- `src/doctor.js`: diagnostic engine covering config syntax validation (JSON/JSONC/TOML/YAML), instruction shadowing & `@import` / Markdown frontmatter hygiene, auth/MCP/hook conflicts, multi-GB state bloat, plaintext secret scanning, risky approvals, POSIX `0600` credential checks, duplicate/override skills, stale lockfiles, `PATH` hygiene, core toolchains, and redacted Markdown/JSON reporting
- `src/tui.js` & `src/tui/*` (19 modules): Simple/Full view TUI with row-diff flushing, pill-bar overflow arrows, SGR mouse/key/bracketed-paste demuxer, redacted copy & AI-agent troubleshooting handoff (atomic Windows Job Object & POSIX job-control supervision), Backups & Restore modal, redacted Bug Report preview modal, 3-pane Ecosystem explorer, Doctor views, categorized `P` / `,` Preferences modal, `:` / `Ctrl+P` Command Palette, centered Detail Popup, and Welcome / What's New card
- `src/config.js`: persistent user settings reader/writer with atomic saves and `ignore`/`reset`/`purge` helpers
- `src/processes.js`: live running process and RAM monitor (including macOS `.app` Helper RAM) derived from all catalog harnesses, desktop apps, and `customHarnesses`
- `src/ecosystem.js`, `src/ecosystem/*` (7 modules), `src/ecosystem-worker.js`, `src/diff.js`: worker-offloaded cross-harness Config/Auth, MCP server (JSON/TOML/YAML + grouped sync matrix), Skills (versions, content-hash duplicate vs override detection), Hooks/Plugins, Language Server (LSP), and Rules/Instructions scanner, plus bounded single-FD redacted unified & side-by-side diff engine
- `src/sessions.js`: per-harness data/cache disk footprint, safe cache pruning, and recent sessions browser
- `src/types.js` & `jsconfig.typecheck.json`: JSDoc `@typedef` contracts and zero-dependency `tsc` static type verification (`npm run typecheck`)
- `scripts/lint.mjs`, `scripts/typecheck.mjs`, `scripts/check-coverage.mjs`, `scripts/discover-radar.mjs`, `scripts/e2e-upgrade-smoke.mjs`, `scripts/install.ps1`, `scripts/install.sh`, `scripts/capture-screenshot.mjs`: zero-dep linter with Oxlint (`npm run lint`), static typechecker (`npm run typecheck`), zero-dep Node coverage gate (`npm run test:coverage`), weekly GitHub/MCP catalog radar, pre-release real-upgrade E2E smoke runner (`.github/workflows/e2e-upgrades.yml`), prerequisite-checking Windows/Unix release installers (with opt-in Nerd Font install), and automated screenshot generator
- `packaging/winget/` & `.github/workflows/release.yml`: WinGet 1.6 manifest templates and tag-triggered GitHub Release (`SHA256SUMS.txt` + attestations) workflow
- `SECURITY.md`: vulnerability reporting, private disclosure handling, and security scope policy
- `test/*.test.js` & `.github/workflows/ci.yml`: 52 zero-dependency `node --test` suites (639 unit, HTTP-mock, fuzz-invariant, UI-invariant, golden-snapshot, performance-budget, backup, doctor, self-update, rename-migration, CLI-matrix, interactive TUI, installer, Discover compatibility, hermetic E2E upgrade, integration, and Linux/macOS POSIX PTY tests) with built-in coverage enforcement across Ubuntu, Windows, and macOS (Node 20 and 22)

Run lint, typecheck, tests, coverage, or an adversarial code review with the local Codex CLI before committing:

```powershell
npm run lint                        # Syntax, relative ESM imports, Oxlint, package.json, registry schema & Gitleaks checks
npm run typecheck                   # Static JSDoc checkJs type verification via tsc (jsconfig.typecheck.json)
npm test                            # Run all unit, integration, and smoke tests
npm run test:unit                   # Run unit suites (test/hm.test.js + test/unit-coverage.test.js)
npm run test:integration            # Run multi-module sandbox integration suite
npm run test:smoke                  # Run CLI subprocess + Linux/macOS POSIX PTY smoke suite
npm run test:coverage               # Run all suites with built-in Node coverage table & threshold check
npm run review                      # Review uncommitted changes (or HEAD commit)
npm run review -- --base main       # Review branch diff against main
npm run setup:hooks                 # Enable .githooks/pre-commit in this repo
```

Bypass the pre-commit review for a single commit with `SKIP_CODEX_REVIEW=1` or `git commit --no-verify`.

## Roadmap and license

See [CHANGELOG.md](./CHANGELOG.md), [ROADMAP.md](./ROADMAP.md), [SECURITY.md](./SECURITY.md), and [GitHub Issues](https://github.com/ookla-ariel-ride/harness-mgr/issues) for release history and upcoming milestones. Released under the MIT license.

*Last reviewed: 2026-12-08*
