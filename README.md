# Harness Manager (`hm`)

A zero-dependency Node.js terminal UI and CLI for Windows, WSL, and Linux that tracks installed AI coding harnesses (`claude`, `codex`, `opencode`, `agy`, `hermes`, `pi`, `grok`, `cursor`, `herdr`, `gemini`, `copilot`, `aider`, `goose`, `cline`, `amp`, `crush`, `kilocode`, `droid`), checks versions, resolves duplicate or off-`PATH` installs, detects architecture mismatches, and keeps WSL2 stopped until you ask to scan it.

![Harness Manager TUI — Unified Installed view](./docs/screenshot-installed.png)

<details>
<summary>3-Pane App-Store Discover view (CLIs, Apps, Utilities, MCP, Skills, LSP)</summary>

![Harness Manager TUI — 3-Pane Discover view](./docs/screenshot-discover.png)

</details>

<details>
<summary>Live 17-theme selector (<code>[t]</code> — Catppuccin Mocha preview)</summary>

![Harness Manager TUI — Live Theme Selector](./docs/screenshot-themes.png)

</details>

## Requirements

- Windows 10/11 (x64 or ARM64), WSL, or Linux / Linux VM (x64 or ARM64)
- Node.js 20 or newer
- Windows Terminal or any ANSI truecolor terminal (Nerd Fonts auto-detected, with fallback to Unicode and `NO_COLOR`)

## Quick Install

Install straight from the latest **GitHub Release** — **no `git` required** (the installer checks for Node.js `>= 20`, installs it automatically if missing, extracts the release archive, and wires `hm` onto your `PATH`).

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
# Self-contained dry prerequisite audit (or replace -CheckOnly with -Yes, -Version v2.3.0, or -Git):
$s = Join-Path ([System.IO.Path]::GetTempPath()) ("hm-install-" + [guid]::NewGuid().ToString("N") + ".ps1")
try {
  Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/ookla-ariel-ride/harness-manager/main/scripts/install.ps1' -OutFile $s
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s -CheckOnly
} finally {
  Remove-Item -LiteralPath $s -Force -ErrorAction SilentlyContinue
}
# Available flags:
#   -Yes              Non-interactive (ideal for AI agents / CI)
#   -Version v2.3.0   Pin a specific GitHub Release tag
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
#   --version v2.3.0   Pin a specific GitHub Release tag
#   --check-only       Dry prerequisite audit only
#   --git              Contributor git checkout mode
```

</details>

### Direct `npm` from GitHub Release (if Node.js >= 20 is already installed)

```bash
npm install -g https://github.com/ookla-ariel-ride/harness-manager/archive/refs/tags/v2.3.0.tar.gz
hm --version
```

### For AI Coding Agents

If you are an AI agent asked to install `harness-manager` from this repo:
1. **Windows:** Download `scripts/install.ps1` to a unique temp file (`Join-Path ([System.IO.Path]::GetTempPath()) ("hm-install-" + [guid]::NewGuid().ToString("N") + ".ps1")`), run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s -Yes` (or `pwsh` if available) inside `try { ... } finally { Remove-Item -LiteralPath $s -Force -ErrorAction SilentlyContinue }`, then verify with `hm --version` (or `& "$env:USERPROFILE\.local\bin\hm.cmd" --version`).
2. **Linux / macOS / WSL:** Run `(s="$(mktemp)" && trap 'rm -f "$s"' EXIT && curl -fsSL https://raw.githubusercontent.com/ookla-ariel-ride/harness-manager/main/scripts/install.sh -o "$s" && bash "$s" --yes)` (preserves exact exit status without clobbering the caller's shell trap), then verify with `"$HOME/.local/bin/hm" --version`.
3. Use `-CheckOnly` / `--check-only` first if you only want to audit prerequisites without modifying the host, or pass `-Git` / `--git` when you want a live git checkout that supports `hm self-update`.

### Manual / From Source

```powershell
git clone https://github.com/ookla-ariel-ride/harness-manager.git
cd harness-manager
node .\bin\hm.js
```

## Quick start

Run `hm` with no arguments to open the interactive 5-tab TUI (`Installed`, `Discover`, `Doctor`, `WSL`, `Ecosystem` — 4 tabs on Linux/WSL), where `Installed` unifies CLIs, Agent TUIs, and Companion Desktop Apps with explicit `CLI` / `TUI` / `APP` badges and every tab includes clickable filter pills and sort controls, or use CLI subcommands for scripts and quick checks:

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

Version checks query npm, PyPI, and GitHub Releases concurrently and cache results for 10 minutes. Harnesses that self-update through a desktop app (`agy`, `cursor`) display `via app` in the `LATEST` column. Updates, repairs (`hermes pm repair`), and native doctor runs (`claude doctor`, `codex doctor`, `hermes doctor`, `herdr status`) stream live output in a scrollable modal that supports cancellation with `x` or `Ctrl+C`.

Companion desktop app detection (Claude Desktop, OpenAI Codex, ChatGPT Desktop, OpenCode Desktop, Antigravity, Cursor, Windsurf, VS Code, Zed Editor, LM Studio, Hermes Desktop, Goose Desktop, Warp, and Herdr Desktop) detects installed GUI apps, links them back to their CLIs when a harness mapping exists, and can be toggled on or off anytime.

WSL inspection reads `wsl.exe --list --verbose` without waking stopped distros, so `vmmemWSL` stays off and RAM stays free. Live scans run only for distros already running or when you request one with `w` or `hm wsl --scan`, and results are cached locally so stopped distros still show their last-known harnesses and Language Servers (LSPs, including OpenCode LSP configs). You can stop a running distro or shut down WSL2 from the WSL tab (`S`) or CLI (`hm wsl --stop`).

Nerd Font support checks Windows Terminal's `settings.json` and Windows font folders (`C:\Windows\Fonts` and `%LOCALAPPDATA%\Microsoft\Windows\Fonts`). In `auto` mode, Nerd Font glyphs turn on when Windows Terminal uses a Nerd Font (such as `JetBrainsMono NF`) and fall back to standard Unicode otherwise.

## CLI commands

```powershell
hm                                  # Launch interactive TUI
hm --version                        # Show installed hm version
hm self-update [--check|--apply]    # Check GitHub Releases & safely fast-forward update hm (`--json` stays read-only unless `--apply`)
hm status [--fresh]                 # Installed harnesses & updates (--desktop / --no-desktop)
hm check                            # Force online version check
hm update <id|--all>                # Update one harness or all outdated harnesses
hm doctor [id|--fix]                # Run diagnostics, a native doctor (e.g. `hm doctor codex`), or `--fix`
hm repair [id|--all]                # Repair broken environments (e.g. `hm repair hermes`) and verify
hm dedupe [id] [--dry-run]          # Pick which duplicate copy to keep and remove extras
hm clean [--all|--purge]            # Clean leftover .old backups (keeps 1 newest unless --purge/--all)
hm discover [kind] [--limit N]      # Browse `new`, `cli`, `apps`, `utils`, `mcp`, `skills`, `lsp` (10+ per category, auto-updated)
hm install <id>                     # Install a CLI, utility (e.g. `tokenade`), MCP server, skill pack, or LSP
hm desktop                          # List companion AI desktop apps, versions, architectures, and linked CLIs
hm ps                               # Show live running AI processes, companion apps, and WSL2 RAM usage
hm mcp                              # List MCP servers configured across Claude, Codex, OpenCode, Cursor, Hermes
hm skills                           # List installed agent skills across ~/.agents, ~/.claude, Antigravity, Hermes
hm lsp                              # List installed & configured Language Servers (LSPs) across PATH and tool bins
hm sessions [id]                    # List recent local coding sessions with resume commands
hm changelog <id>                   # Preview latest release notes / changelog for a harness
hm wsl [--scan|--stop|--shutdown]   # View WSL distros, harnesses & LSPs (or cached), wake & scan, or stop WSL to free RAM
hm config                           # Show config file path, active theme, themes dir, settings, and detected Nerd Fonts
hm config theme [list|<id>]         # List all 17 built-in + custom JSON themes or apply one (e.g. `catppuccin-mocha`, `tokyo-night`)
hm config discover-limit <N|all>    # Configure how many items per category Discover shows (default: 10)
hm config registry <https|default>  # Override or reset the remote Discover registry URL
hm config desktop <on|off>          # Toggle companion desktop app detection
hm config icons <auto|nerd|unicode> # Configure icon set (or override per run with --nerd / --no-nerd)
hm config mouse <on|off>            # Toggle TUI mouse clicks & scroll wheel (or pass --no-mouse)
hm config keep-backup <on|off>      # Toggle smart retention of 1 newest .old backup binary
hm config pin <id> <ver|off>        # Pin a harness version (skips it in `hm update --all`)
hm --theme <id>                     # Launch TUI with a specific theme for this run (or set `HM_THEME=<id>`)
hm --json status                    # Machine-readable JSON output (also works with `desktop`, `wsl`, `lsp`, `config theme list`)
```

## TUI shortcuts

| Key | Action |
|---|---|
| `←` / `→`, `1`..`5`, `Tab` | Switch tabs (`Installed`, `Discover`, `Doctor`, `WSL`, `Ecosystem`) |
| `↑` / `↓`, `j` / `k`, `PgUp` / `PgDn`, `Home` / `End` | Move selection or scroll logs |
| `g` / `s` / `/` | Cycle category filter pills / cycle sort order / live text search (all tabs) |
| `[` / `]` | Scroll the Inspector pane up / down (or hover mouse wheel over Inspector) |
| `v` | Preview release notes / changelog (`Installed`/`Discover`) or `SKILL.md`/redacted config (`Ecosystem`) |
| `Enter` | Open contextual Action Palette for the selected item |
| `Esc` | Dismiss active error/notice banner, clear search filter, or close modal |
| `u` / `U` | Update (or repair) selected CLI/TUI / update all outdated (`Installed`) |
| `l` / `a` | Launch selected desktop app / toggle companion desktop app detection (`Installed`) |
| `x` | Open Dedupe Picker for the selected harness |
| `p` | Add an off-`PATH` harness directory to Windows User `PATH` |
| `d` | Run native harness doctor in `Installed`, or remove selected duplicate in `Doctor` |
| `D` | Remove all duplicates of the selected harness (`Doctor`) |
| `i` / `o` / `H` / `L` | Install item / Open homepage / Hide installed / Cycle per-category cap `10→20→All` (`Discover`) |
| `t` | Open live-preview Theme Selector (17 themes: Catppuccin, Tokyo Night, Gruvbox, Nord, Dracula, Rosé Pine, Kanagawa, Everforest, One Dark, Ayu, Solarized, Monokai, System) |
| `P` | Open Live Processes & RAM modal (also clickable via the `AI X/16G` top-bar chip) |
| `Mouse` | Click top-bar chips (self-update, updates, doctor, WSL, AI RAM), tabs, filter/sort pills, or rows; double-click row for Action Palette; wheel to scroll (`Shift`+drag copies text) |
| `f` / `F` | Repair broken install or fix architecture mismatch / repair all broken (`Doctor`) |
| `o` | Run native harness doctor for selected item (`Doctor`) |
| `c` / `C` | Clean `.old` backup binaries (keeps newest) / purge all including `.broken-*` dirs (`Doctor`) |
| `w` / `S` | Wake and scan WSL distro / stop running distro or shut down WSL2 (`WSL`) |
| `n` / `m` | Toggle Nerd Font and Unicode icons / toggle mouse clicks and scroll wheel live |
| `r` | Force refresh local scan and online versions |
| `?` / `q` | Toggle help / quit (`x` or `Ctrl+C` cancels a running command modal) |

## Configuration and local caches

State is stored under `%LOCALAPPDATA%\harness-manager\` on Windows, or `${XDG_CONFIG_HOME:-~/.config}/harness-manager/` and `${XDG_CACHE_HOME:-~/.cache}/harness-manager/` on Linux and WSL:

- `config.json`: persistent preferences (`detectDesktopApps`, `icons`, `mouse`, `keepLatestOldBackup`, `pinnedVersions`, `ignoredHarnesses`, `updateOverrides`, `customHarnesses`)
- `themes/*.json`: user-defined custom JSON color themes (see [Custom Themes](#custom-themes))
- `version-cache.json`: online version cache (10-minute TTL; GitHub stars cached 6 hours)
- `wsl-cache.json`: last-known WSL harness & LSP inventory per distro for offline viewing

Environment variables:

- `NO_COLOR=1`: disables ANSI colors
- `HM_ICONS=auto|nerd|unicode`: overrides icon mode for a single run
- `HM_THEME=<id>`: overrides the active theme (built-in or custom) for a single run
- `HM_CONFIG_DIR=<path>`: overrides the config directory (including `config.json` and `themes/`)

### Custom Themes

Drop custom JSON theme files into `<configDir>/themes/*.json`:

- **Windows:** `%LOCALAPPDATA%\harness-manager\themes\*.json`
- **Linux / macOS / WSL:** `${XDG_CONFIG_HOME:-~/.config}/harness-manager/themes/*.json`

Each color slot in `palette` accepts either a `#RRGGBB` hex string (e.g. `"#e5a93c"`) or an `[r, g, b]` integer tuple with values `0`–`255` (e.g. `[229, 169, 60]`). Supported palette slots are `accent`, `accent2`, `ok`, `warn`, `err`, `info`, `text`, `subtle`, `muted`, `border`, `borderFocus`, `selBg`, `tabBg`, and `chipBg`.

**Validation and fallback behavior:**
- `name` (1–60 visible characters) and `palette` (object) are required; `id` is optional (`^[a-z0-9][a-z0-9-]{0,39}$`, derived from the filename if omitted) and cannot collide with built-in theme IDs.
- Missing or invalid `palette` slots fall back safely to the default `copper-slate` palette (invalid slots emit a non-fatal warning).
- Malformed JSON, symlinks, files over 64 KiB, or duplicate/colliding IDs are skipped safely with warnings shown in `hm config theme list` (up to 64 custom themes).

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
- `src/discover.js`: unified Discover catalog for CLIs, TUIs, Desktop Apps, Utilities (Tokenade, ccusage, ccstatusline, rtk, repomix), MCP servers, Skills packs, and Language Servers (LSP)
- `src/registry.js` & `catalog/registry.json`: offline-first, schema-validated auto-updating Discover registry with strict installer allowlist, `addedAt` freshness, and `NEW` badges
- `src/self-update.js`: dynamic version display, GitHub Release check, and dirty-tree-safe fast-forward `hm self-update`
- `src/tui.js`, `src/tui/input.js`, `src/tui/modals.js`: split-pane & 3-pane platform-adaptive TUI, SGR mouse/key demuxer, Action Palette, and modal overlays
- `src/config.js`: persistent user settings reader/writer
- `src/processes.js`: dynamic live running process & RAM monitor derived automatically from all catalog harnesses, desktop apps, and `customHarnesses`
- `src/ecosystem.js`: cross-harness Config/Auth, MCP server (JSON/TOML/YAML), Skills, and Language Server (LSP) inventory scanner
- `src/sessions.js`: per-harness data/cache disk footprint, safe cache pruning, and recent sessions browser
- `scripts/capture-screenshot.mjs`: reproduces the README screenshots directly from `renderFrame()`
- `AGENTS.md` & `memory-bank/`: agent working contract, architectural invariants, and active milestone/issue tracker
- `test/hm.test.js` & `.github/workflows/ci.yml`: zero-dependency `node --test` unit test suite (`npm test`) and cross-platform CI matrix (Ubuntu, Windows, macOS × Node 20/22)

Run tests or an adversarial code review with the local Codex CLI before committing:

```powershell
npm test                            # Run built-in Node unit test suite
npm run review                      # Review uncommitted changes (or HEAD commit)
npm run review -- --base main       # Review branch diff against main
npm run setup:hooks                 # Enable .githooks/pre-commit in this repo
```

Bypass the pre-commit review for a single commit with `SKIP_CODEX_REVIEW=1` or `git commit --no-verify`.

## Roadmap and license

See [CHANGELOG.md](./CHANGELOG.md), [ROADMAP.md](./ROADMAP.md), [memory-bank/activeContext.md](./memory-bank/activeContext.md), and the [open GitHub issues](https://github.com/ookla-ariel-ride/harness-manager/issues) (`#1`–`#14`) for release history and planned `v2.4.0` enhancements. Released under the MIT license.

*Last reviewed: 2026-12-05*
