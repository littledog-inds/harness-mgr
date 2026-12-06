# Harness Manager (`hm`)

A zero-dependency Node.js terminal UI and CLI for Windows, macOS, WSL, and Linux. It tracks installed AI coding harnesses (`claude`, `codex`, `opencode`, `agy`, `hermes`, `pi`, `grok`, `cursor`, `herdr`, `gemini`, `copilot`, `aider`, `goose`, `cline`, `amp`, `crush`, `kilocode`, `droid`), checks versions, resolves duplicate or off-`PATH` installs, detects Windows/Linux PE and ELF architecture mismatches, and keeps WSL2 stopped until you ask to scan it.

![Harness Manager TUI: Unified Installed view](./docs/screenshot-installed.png)

<details>
<summary>3-pane Discover view (CLIs, Apps, Utilities, MCP, Skills, LSP)</summary>

![Harness Manager TUI: 3-Pane Discover view](./docs/screenshot-discover.png)

</details>

<details>
<summary>Live 17-theme selector (<code>[t]</code>, Catppuccin Mocha preview)</summary>

![Harness Manager TUI: Live Theme Selector](./docs/screenshot-themes.png)

</details>

## Requirements

- Windows 10/11 (x64 or ARM64), macOS (Apple Silicon or Intel), WSL, or Linux (x64 or ARM64)
- Node.js 20 or newer
- Windows Terminal, Ghostty, WezTerm, or any ANSI truecolor terminal (Nerd Fonts auto-detected, with fallbacks to Unicode, 7-bit ASCII, and `NO_COLOR`; OSC 9;4 taskbar progress and OSC 0 tab titles on compatible terminals)

## Quick install

Install straight from the latest GitHub Release without `git`. The installer checks for Node.js `>= 20`, installs it if missing, extracts the release archive, and wires `hm` onto your `PATH`.

### Windows (PowerShell)

```powershell
# Download and run the prerequisite-checking release installer (works on built-in Windows PowerShell 5.1 and PowerShell 7+; no git required)
$s = Join-Path ([System.IO.Path]::GetTempPath()) ("hm-install-" + [guid]::NewGuid().ToString("N") + ".ps1")
try {
  Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/ookla-ariel-ride/harness-manager/main/scripts/install.ps1' -OutFile $s
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s
} finally {
  Remove-Item -LiteralPath $s -Force -ErrorAction SilentlyContinue
}
```

<details>
<summary>Windows installer flags (pass any flag to the <code>powershell.exe -File $s ...</code> line inside <code>try</code> above, or run <code>pwsh</code>)</summary>

```powershell
# Self-contained dry prerequisite audit (or replace -CheckOnly with -Yes, -Version v2.5.0, or -Git):
$s = Join-Path ([System.IO.Path]::GetTempPath()) ("hm-install-" + [guid]::NewGuid().ToString("N") + ".ps1")
try {
  Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/ookla-ariel-ride/harness-manager/main/scripts/install.ps1' -OutFile $s
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s -CheckOnly
} finally {
  Remove-Item -LiteralPath $s -Force -ErrorAction SilentlyContinue
}
# Available flags:
#   -Yes              Non-interactive (ideal for AI agents / CI)
#   -Version v2.5.0   Pin a specific GitHub Release tag
#   -CheckOnly        Dry prerequisite audit only
#   -Git              Contributor git checkout mode
```

</details>

### Linux / macOS / WSL

```bash
# Download to a private temp file inside a subshell and run only if the download succeeds (no git required)
(s="$(mktemp)" && trap 'rm -f "$s"' EXIT && curl -fsSL https://raw.githubusercontent.com/ookla-ariel-ride/harness-manager/main/scripts/install.sh -o "$s" && bash "$s")
```

<details>
<summary>Unix installer flags</summary>

```bash
(s="$(mktemp)" && trap 'rm -f "$s"' EXIT && curl -fsSL https://raw.githubusercontent.com/ookla-ariel-ride/harness-manager/main/scripts/install.sh -o "$s" && bash "$s" --yes)
# Other flags:
#   --version v2.5.0   Pin a specific GitHub Release tag
#   --check-only       Dry prerequisite audit only
#   --git              Contributor git checkout mode
```

</details>

### Direct `npm` or WinGet

```bash
# Direct npm from GitHub Release (if Node.js >= 20 is already installed)
npm install -g https://github.com/ookla-ariel-ride/harness-manager/archive/refs/tags/v2.5.0.tar.gz
hm --version
```

> Package managers: Releases publish to `npm` with Sigstore provenance and GitHub build-provenance attestations via [`.github/workflows/release.yml`](./.github/workflows/release.yml) (plus `SHA256SUMS.txt` on GitHub Releases), and Windows WinGet 1.6 manifests live in [`packaging/winget/`](./packaging/winget/README.md).

### For AI coding agents

If an AI agent is asked to install `harness-manager` from this repo:
1. Windows: Download `scripts/install.ps1` to a unique temp file (`Join-Path ([System.IO.Path]::GetTempPath()) ("hm-install-" + [guid]::NewGuid().ToString("N") + ".ps1")`), run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s -Yes` (or `pwsh` if available) inside `try { ... } finally { Remove-Item -LiteralPath $s -Force -ErrorAction SilentlyContinue }`, then verify with `hm --version` (or `& "$env:USERPROFILE\.local\bin\hm.cmd" --version`).
2. Linux, macOS, and WSL: Run `(s="$(mktemp)" && trap 'rm -f "$s"' EXIT && curl -fsSL https://raw.githubusercontent.com/ookla-ariel-ride/harness-manager/main/scripts/install.sh -o "$s" && bash "$s" --yes)` (preserves exact exit status without clobbering the caller's shell trap), then verify with `"$HOME/.local/bin/hm" --version`.
3. Use `-CheckOnly` / `--check-only` first to audit prerequisites without modifying the host, or pass `-Git` / `--git` for a live git checkout that supports `hm self-update`.

### Manual / from source

```powershell
git clone https://github.com/ookla-ariel-ride/harness-manager.git
cd harness-manager
node .\bin\hm.js
```

## Quick start

Run `hm` with no arguments to open the interactive TUI. By default `hm` opens in Simple View with two tabs (`Installed` and `Discover`), a compact header, and a centered detail popup (`Space` / `I`). Press `V` anytime (or pass `--full` for a single session) to switch to Full View, which shows all four tabs (`Installed`, `Discover`, `Doctor`, `Ecosystem`), top-bar telemetry chips, and the right-hand split Inspector.

First-run and version-upgrade launches show a Welcome / What's New card (reopenable anytime via `:` / `Ctrl+P` Command Palette or `P` / `,` Preferences). Press `P` (or `,`) to open the categorized Preferences dialog (`View & Chrome`, `Tabs`, `Appearance`, `Updates & Harnesses`, `Catalog & Advanced`) to adjust layout, row density, reduced motion, themes, and icon modes (`auto`, `nerd`, `unicode`, `ascii`). Centered popups composite over a dimmed live backdrop with a subtle 1-cell drop shadow, search filters highlight matched characters, scrollable panels display embedded right-border scrollbars, and transient status notices float in an auto-dismiss bottom-right pill backed by the retrievable Activity & Notices log (`N`). You can also run CLI subcommands for scripts and quick checks:

```powershell
hm                      # Open interactive TUI
hm status               # Table view of installed harnesses, versions, and notes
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

`hm` checks known Windows install locations first alongside `PATH`, global and local `npm` packages, and managed launchers. When a binary exists on disk outside `PATH`, it flags the install and offers to add the directory to Windows User `PATH`. When multiple copies exist, `hm dedupe` and the TUI Dedupe Picker let you choose which copy to keep and remove the rest (including cleaning stale User `PATH` entries). Junctions pointing to the same real binary are deduplicated automatically.

Architecture checks read Windows PE COFF headers for `.exe` binaries, ELF headers and shebangs on Linux/WSL, native optional packages for `npm` installs, and MSIX `Architecture` metadata for Store apps. Anything running under emulation (such as an `x64` binary on an `arm64` host) is flagged in `hm status`, `hm desktop`, and `hm doctor`. When a native build exists upstream, `hm` offers a reinstall command; when a tool is `x64`-only on Windows, it notes that directly instead of offering a broken fix.

Version checks query npm, PyPI, and GitHub Releases concurrently and cache both per-harness installed versions (keyed by binary path, size, and mtime) and online latest versions in `version-cache.json`. On startup, `hm` renders cached versions on frame 1 while live probes and remote checks refresh in the background; if a slow `--version` probe times out on an unchanged binary, `hm` retains the last known version instead of flashing `unknown`. Harnesses that self-update through a desktop app (`agy`, `cursor`) show `via app` in the `LATEST` column. Single updates, repairs (`hermes pm repair`), and native doctor runs (`claude doctor`, `codex doctor`, `hermes doctor`, `herdr status`) stream live output in a scrollable modal with indeterminate OSC 9;4 taskbar activity and cancellation via `x` or `Ctrl+C`; selected batch queues (`b`/`*` or `B` to select multiple items, then `u` or `i`) add a determinate percentage progress bar synced to OSC 9;4 taskbar progress.

Companion desktop app detection covers 22 GUI apps on Windows and Linux (Claude Desktop, OpenAI Codex, ChatGPT Desktop, OpenCode Desktop, Antigravity, Cursor, Windsurf, VS Code, Zed Editor, LM Studio, Hermes Desktop, Goose Desktop, Warp, Herdr Desktop, Kiro, Void, Trae, PearAI, Ollama, Jan, AnythingLLM, and Cherry Studio; macOS `.app` bundle scanning is not yet implemented), links them back to their CLIs when a harness mapping exists, and can be toggled on or off anytime.

WSL inspection reads `wsl.exe --list --verbose` without waking stopped distros, so `vmmemWSL` stays off and RAM stays free. Live scans run only for distros already running or when you request one with `w` or `hm wsl --scan`, and results are cached locally so stopped distros still show their last-known harnesses and Language Servers (LSPs, including OpenCode LSP configs). On Windows, WSL lives inside `[1] Installed` via the `WSL` filter pill and clickable top-bar chip (`w` to scan, `S` to stop a running distro or shut down WSL2), alongside "Install into WSL" actions in `[2] Discover` and `hm wsl --stop`.

The offline-first Discover catalog (`catalog/registry.json`, auto-synced with 6-hour caching, `NEW` badges, a `New & Hot` filter pill, and `Trending` star-velocity sorting) ships 96 curated items across CLIs, Desktop Apps, Utilities (`ripgrep`, `fd`, `fzf`, `jq`, `yq`, `bat`, `git-delta`, `gh`, `uv`, `gitleaks`, `eza`, `lazygit`, `tokenade`, `ccusage`, `ccstatusline`, `rtk`, `repomix`, and more), MCP servers, Skill packs, and Language Servers (LSPs).

Nerd Font support checks Windows Terminal's `settings.json` and Windows font folders (`C:\Windows\Fonts` and `%LOCALAPPDATA%\Microsoft\Windows\Fonts`). In `auto` mode, Nerd Font glyphs turn on when Windows Terminal uses a Nerd Font (such as `JetBrainsMono NF`) and fall back to standard Unicode otherwise.

## CLI commands

```powershell
hm                                  # Launch interactive TUI (Simple View by default; press V for Full View)
hm --simple / hm --full             # Launch TUI in Simple View or Full View for this session only
hm --version                        # Show installed hm version
hm help [subcommand]                # General help or scoped help (`hm <cmd> --help`)
hm self-update [--check|--apply]    # Check GitHub Releases & safely fast-forward update hm (`--json` stays read-only unless `--apply`)
hm status [--fresh]                 # Installed harnesses & updates (--desktop / --no-desktop)
hm check                            # Force online version check
hm update <id|--all>                # Update one harness or all outdated harnesses
hm doctor [id|--fix|--report|--json]# Diagnostics, native doctor (`hm doctor codex`), `--fix`, redacted Markdown `--report`, or `--json`
hm repair [id|--all]                # Repair broken environments (e.g. `hm repair hermes`) and verify
hm dedupe [id] [--dry-run|--yes]    # Pick which duplicate copy to keep and remove extras
hm clean [--all|--purge]            # Clean leftover .old backups (keeps 1 newest unless --purge/--all)
hm discover [kind] [--new] [--trending] [--limit N] # Browse `new`, `cli`, `apps`, `utils`, `mcp`, `skills`, `lsp` (`--update` refreshes registry)
hm registry status                  # Show Discover registry URL, cache age, item counts, and sync status (`--json`)
hm registry update                  # Force-refresh remote Discover registry and show added/removed diff (`--json`)
hm install <id>                     # Install a CLI, utility (e.g. `ripgrep`, `tokenade`), MCP server, skill pack, or LSP
hm desktop                          # List companion AI desktop apps, versions, architectures, and linked CLIs
hm ps                               # Show live running AI processes, companion apps, and WSL2 RAM usage
hm ecosystem [--json]               # Unified summary of MCP servers, skills, LSPs, configs/auth, and rules
hm mcp [--grouped]                  # List MCP servers or cross-harness sync matrix (`--grouped`) across harnesses
hm skills                           # List installed agent skills across ~/.agents, ~/.claude, Antigravity, Hermes
hm lsp                              # List installed & configured Language Servers (LSPs) across PATH and tool bins
hm rules [--json]                   # List global & workspace rules/instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `SOUL.md`)
hm sessions [id]                    # List recent local coding sessions with resume commands
hm changelog <id>                   # Preview latest release notes / changelog for a harness
hm wsl [--scan|--stop|--shutdown]   # View WSL distros, harnesses & LSPs (or cached), wake & scan, or stop WSL to free RAM
hm completion <pwsh|bash|zsh>       # Generate opt-in shell completion script for PowerShell, Bash, or Zsh
hm config                           # Show config file path, active theme, view/density/motion/UI settings, and detected Nerd Fonts
hm config view <simple|full>        # Set default TUI view preset (`simple` or `full`)
hm config density <comfortable|compact> # Set TUI table row density (`comfortable` or `compact`)
hm config theme [list|<id>]         # List all 17 built-in + custom JSON themes or apply one (e.g. `catppuccin-mocha`, `tokyo-night`)
hm config discover-limit <N|all>    # Configure how many items per category Discover shows (default: 10)
hm config registry <https|default>  # Override or reset the remote Discover registry URL
hm config desktop <on|off>          # Toggle companion desktop app detection
hm config icons <auto|nerd|unicode|ascii> # Configure icon set (or override per run with --nerd / --no-nerd / --ascii)
hm config mouse <on|off>            # Toggle TUI mouse clicks & scroll wheel (or pass --no-mouse)
hm config reduced-motion <on|off>   # Disable animated spinners for this TUI installation
hm config whats-new <on|off>        # Toggle automatic What's New card after version upgrades
hm config keep-backup <on|off>      # Toggle smart retention of 1 newest .old backup binary
hm config pin <id> <ver|off>        # Pin a harness version (skips it in `hm update --all`)
hm config ignore <id> <on|off>      # Hide/ignore a harness from update prompts and bulk updates
hm config reset [--yes]             # Reset `config.json` to default settings (preserves `lastSeenVersion`)
hm config purge [--yes]             # Remove `config.json` and local caches cleanly
hm --theme <id>                     # Launch TUI with a specific theme for this run (or set `HM_THEME=<id>`)
hm --ascii <cmd>                    # Force plain ASCII icons and borders for this run
hm --no-color <cmd>                 # Disable ANSI colors (also auto-disabled on non-TTY or when `NO_COLOR` is set)
hm --debug <cmd>                    # Emit timestamped diagnostics to stderr (or set `HM_DEBUG=1`)
hm --json <cmd>                     # Machine-readable JSON output (`status`, `doctor`, `ecosystem`, `rules`, `mcp`, `discover`, `registry`, `desktop`, `wsl`, `lsp`, `config`)
```

## TUI shortcuts

| Key | Action |
|---|---|
| `←` / `→`, `1`..`4`, `Tab` | Switch tabs (`Installed`, `Discover`, `Doctor`, `Ecosystem`) |
| `↑` / `↓`, `j` / `k`, `PgUp` / `PgDn`, `Home` / `End` | Move selection or scroll logs |
| `:` / `Ctrl+P` | Open global searchable Command Palette across all tabs and actions (including hidden tabs, Welcome card, and Activity & Notices) |
| `P` / `,` | Open categorized Preferences modal (`View & Chrome`, `Tabs`, `Appearance`, `Updates & Harnesses`, `Catalog & Advanced`) |
| `V` | Toggle Simple View (2 tabs + centered detail popup) and Full View (4 tabs + header chips + split Inspector) |
| `Space` / `I` | Open centered Detail Popup for the selected item |
| `N` | Open scrollable Activity & Notices log (`c` to clear history, `Esc` / `N` to close) |
| `b` / `*` / `B` | Toggle multi-select checkbox on current row (`b`/`*`) or toggle all outdated (`Installed`) / first 10 visible installable (`Discover`) (`B`) |
| `Ctrl+U` / `R` | Trigger `hm` self-update via keyboard (`--no-mouse` friendly) / Restart `hm` now after update |
| `g` / `s` / `/` | Cycle category filter pills / cycle sort order / live text search with matched-character highlighting (all tabs) |
| `[` / `]` | Scroll the Inspector pane up / down (or hover mouse wheel over Inspector) |
| `v` | Preview release notes / changelog (`Installed`/`Discover`) or `SKILL.md`/redacted config (`Ecosystem`/`Doctor`) |
| `Enter` | Open contextual Action Palette for the selected item |
| `Esc` | Clear multi-select, dismiss toast/notice/search filter, or close modal |
| `u` / `U` | Update (or repair) selected item or batch selection (`Update Selected (N)`) / update all outdated, or offer `hm` self-update when no harness has updates (`Installed`) |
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
| `r` | Force refresh local scan and online versions |
| `?` / `q` | Toggle help / quit (`x` or `Ctrl+C` cancels a running command modal; `G` toggles log `[FOLLOW]`/`[PAUSED]`) |

## Configuration and local caches

State is stored under `%LOCALAPPDATA%\harness-manager\` on Windows, or `${XDG_CONFIG_HOME:-~/.config}/harness-manager/` and `${XDG_CACHE_HOME:-~/.cache}/harness-manager/` on Linux and WSL:

- `config.json`: persistent preferences (`viewMode`, `density`, `reducedMotion`, `showWhatsNew`, `lastSeenVersion`, `ui`, `detectDesktopApps`, `icons`, `theme`, `mouse`, `keepLatestOldBackup`, `pinnedVersions`, `ignoredHarnesses`, `updateOverrides`, `customHarnesses`)
- `themes/*.json`: user-defined custom JSON color themes (see [Custom themes](#custom-themes))
- `version-cache.json`: atomic per-harness installed version cache (keyed by binary path, size, and mtime) plus online latest versions (10-minute TTL) and GitHub stars (6-hour TTL)
- `wsl-cache.json`: last-known WSL harness and LSP inventory per distro for offline viewing

Environment variables:

- `NO_COLOR=1`: disables ANSI colors
- `HM_DEBUG=1`: emits timestamped diagnostics to `stderr`
- `HM_ICONS=auto|nerd|unicode|ascii`: overrides icon mode for a single run
- `HM_THEME=<id>`: overrides the active theme (built-in or custom) for a single run
- `HM_CONFIG_DIR=<path>`: overrides the config directory (including `config.json` and `themes/`)
- `HM_OSC_PROGRESS=0|1`: explicitly disables or enables OSC 9;4 taskbar progress sequences
- `HM_NO_WELCOME=1`: suppresses the first-run / upgrade Welcome card

### Custom themes

Drop custom JSON theme files into `<configDir>/themes/*.json`:

- Windows: `%LOCALAPPDATA%\harness-manager\themes\*.json`
- Linux, macOS, and WSL: `${XDG_CONFIG_HOME:-~/.config}/harness-manager/themes/*.json`

Each color slot in `palette` accepts either a `#RRGGBB` hex string (for example `"#e5a93c"`) or an `[r, g, b]` integer tuple with values `0` to `255` (for example `[229, 169, 60]`). Supported palette slots are `accent`, `accent2`, `ok`, `warn`, `err`, `info`, `text`, `subtle`, `muted`, `border`, `borderFocus`, `selBg`, `tabBg`, and `chipBg`.

Validation and fallback behavior:
- `name` (1 to 60 visible characters) and `palette` (object) are required; `id` is optional (`^[a-z0-9][a-z0-9-]{0,39}$`, derived from the filename if omitted) and cannot collide with built-in theme IDs.
- Missing or invalid `palette` slots fall back to the default `copper-slate` palette (invalid slots emit a non-fatal warning).
- Malformed JSON, symlinks, files over 64 KiB, or duplicate/colliding IDs are skipped with warnings shown in `hm config theme list` (up to 64 custom themes).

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

Verify loaded custom themes and any validation warnings with `hm config theme list` (custom themes are tagged `[custom]`), then apply with `hm config theme my-custom-theme` or press `[t]` inside `hm`.

## Development

The codebase uses zero runtime npm dependencies and native Node.js ESM modules:

- `bin/hm.js`: CLI entry point and subcommand router
- `src/platform.js`: OS/WSL detection, XDG/Windows paths, clipboard, and external opener helpers
- `src/catalog.js`: harness catalog, doctor/repair commands, and install commands
- `src/scanner.js`: cross-platform known-location + `PATH` scanner, duplicate detection, and leftover artifact scan
- `src/arch.js`: host arch detection, PE COFF and ELF header readers, shebang and npm/MSIX arch matching
- `src/desktop.js`: Windows MSIX/exe and Linux `.desktop`/binary companion desktop app detector and launcher
- `src/wsl.js`: RAM-safe WSL distro lister, batched Linux harness & LSP probe, cache, and stop/shutdown helpers
- `src/versions.js`: concurrent npm, PyPI, and GitHub Releases version checker
- `src/updater.js`: streaming command runner with process-tree cancellation and shell/PATH helpers
- `src/fonts.js`: Windows Terminal `settings.json` and Windows/Linux font folder Nerd Font detector
- `src/ansi.js`: truecolor palette engine, Unicode cell-width calculation, box drawing, text wrapping, and Nerd Font / Unicode icon packs
- `src/themes.js`: 17 curated dark, light, and ANSI-16 system themes plus validated custom JSON theme loader (`<configDir>/themes/*.json`)
- `src/discover.js`: unified Discover catalog for CLIs, TUIs, Desktop Apps, Utilities (`ripgrep`, `fd`, `fzf`, `jq`, `yq`, `bat`, `git-delta`, `gh`, `uv`, `gitleaks`, `eza`, `lazygit`, `tokenade`, `ccusage`, `ccstatusline`, `rtk`, `repomix`), MCP servers, Skills packs, and Language Servers (LSP)
- `src/registry.js` & `catalog/registry.json`: offline-first, schema-validated auto-updating Discover registry (96 curated items) with strict installer allowlist, `addedAt` freshness, `NEW` / `HOT` velocity badges, and automated weekly radar (`scripts/discover-radar.mjs` + `.github/workflows/refresh-registry.yml`)
- `src/self-update.js`: dynamic version display, GitHub Release check, and dirty-tree-safe fast-forward `hm self-update`
- `src/doctor.js`: pure diagnostic engine covering config syntax validation (JSON/JSONC/TOML/YAML), broken MCP/LSP & off-`PATH` LSP checks, cache bloat (`> 250 MB`), stale lockfiles, `PATH` hygiene, core toolchains, zero-leak auth presence, and redacted Markdown/JSON reporting
- `src/tui.js`, `src/tui/input.js`, `src/tui/modals.js`, `src/tui/ecosystem.js`, `src/tui/doctor.js`, `src/tui/settings.js`, `src/tui/palette.js`, `src/tui/welcome.js`: Simple/Full view TUI, SGR mouse/key/bracketed-paste demuxer, 3-pane Ecosystem explorer, Doctor views, categorized `P` / `,` Preferences modal, `:` / `Ctrl+P` Command Palette, centered detail popup, and Welcome / What's New card
- `src/config.js`: persistent user settings reader/writer with atomic saves and `ignore`/`reset`/`purge` helpers
- `src/processes.js`: dynamic live running process & RAM monitor derived automatically from all catalog harnesses, desktop apps, and `customHarnesses`
- `src/ecosystem.js`: cross-harness Config/Auth, MCP server (JSON/TOML/YAML + grouped sync matrix), Skills, Language Server (LSP), and Rules/Instructions (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `SOUL.md`) scanner
- `src/sessions.js`: per-harness data/cache disk footprint, safe cache pruning, and recent sessions browser
- `scripts/lint.mjs`, `scripts/check-coverage.mjs`, `scripts/discover-radar.mjs`, `scripts/install.ps1`, `scripts/install.sh`, `scripts/capture-screenshot.mjs`: zero-dep linter (`npm run lint`), zero-dep Node coverage gate (`npm run test:coverage`), weekly GitHub/MCP catalog radar, prerequisite-checking Windows/Unix release installers, and automated screenshot generator
- `packaging/winget/` & `.github/workflows/release.yml`: WinGet 1.6 manifest templates and tag-triggered `npm` provenance, GitHub build-provenance attestations, and GitHub Release (`SHA256SUMS.txt`) workflow
- `SECURITY.md`: vulnerability reporting and security disclosure policy
- `test/hm.test.js`, `test/unit-coverage.test.js`, `test/integration.test.js`, `test/smoke.test.js` & `.github/workflows/ci.yml`: zero-dependency `node --test` suites (99 isolated unit, integration, CLI smoke, and Linux/macOS POSIX PTY tests) with built-in coverage enforcement across Ubuntu, Windows, and macOS (Node 20 and 22)

Run lint, tests, coverage, or an adversarial code review with the local Codex CLI before committing:

```powershell
npm run lint                        # Syntax, relative ESM imports, package.json, registry schema & Gitleaks checks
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

See [CHANGELOG.md](./CHANGELOG.md), [ROADMAP.md](./ROADMAP.md), [SECURITY.md](./SECURITY.md), and [GitHub Issues](https://github.com/ookla-ariel-ride/harness-manager/issues) for release history and upcoming milestones. Released under the MIT license.

*Last reviewed: 2026-12-06*
